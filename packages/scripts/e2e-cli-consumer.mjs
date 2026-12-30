#!/usr/bin/env node
/**
 * Cross-language E2E integration test: REAL compiled `aslan` Rust binary <->
 * REAL `@aslan/consumer` TypeScript server.
 *
 * Uses isolated temporary ASLAN_HOME / HOME directories and an ephemeral local
 * mock OpenAI-compatible HTTP provider so it runs cleanly on macOS and Linux CI
 * with zero pre-installed AI CLIs and never touches `~/.aslan`.
 *
 * Covers:
 *   1. Real `aslan add --yes` delayed-approval pairing (`authorization_pending`
 *      poll -> `approvePairing` -> `approved` with `expiresAt` and
 *      `proposedManifest.providers` propagated to the consumer).
 *   2. Real `aslan up` Ed25519 WSS challenge-response `auth.verify`,
 *      `bridge.providers` RPC, Lean 4 policy-kernel denial of forbidden remote
 *      actions (`policy.widen`), and end-to-end `thread.create` -> `turn.start`
 *      -> `consumer.tool.call` -> `turn.completed`.
 *   3. Short consumer TTL (`connectionTtlMs: 800`): real `aslan up` connects,
 *      gets closed with `4003` / `connection_expired`, stops retrying, and marks
 *      the grant `expired` in SQLite.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { createAslanConsumer } from "../consumer/dist/index.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

function resolveAslanBin() {
  if (process.env.ASLAN_BIN && fs.existsSync(process.env.ASLAN_BIN)) {
    return process.env.ASLAN_BIN;
  }
  const candidates = [
    path.join(REPO_ROOT, "packages", "core", "target", "debug", "aslan"),
    path.join(REPO_ROOT, "packages", "core", "target", "release", "aslan"),
  ].filter((p) => fs.existsSync(p));

  if (candidates.length === 0) {
    throw new Error(
      "Compiled `aslan` binary not found. Run `(cd packages/core && cargo build --bin aslan)` first.",
    );
  }
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

function buildIsolatedEnv(aslanHome, fakeHome, mockOpenAiUrl) {
  return {
    PATH: "/usr/bin:/bin",
    HOME: fakeHome,
    USER: process.env.USER || "aslan-e2e",
    LANG: process.env.LANG || "C.UTF-8",
    TMPDIR: os.tmpdir(),
    ASLAN_HOME: aslanHome,
    ASLAN_NO_OPEN: "1",
    ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
    ASLAN_OPENAI_URL: mockOpenAiUrl,
    ASLAN_OPENAI_KEY: "aslan-e2e-mock-key",
    ASLAN_OPENAI_MODEL: "mock-e2e-model",
  };
}

async function startMockOpenAiServer() {
  let chatRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        chatRequests += 1;
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const toolMsg = messages.find((m) => m && m.role === "tool");

        let responsePayload;
        if (!toolMsg) {
          responsePayload = {
            id: "chatcmpl_e2e_1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_e2e_echo_1",
                      type: "function",
                      function: {
                        name: "e2e_echo",
                        arguments: JSON.stringify({ text: "hello-from-rust-daemon" }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        } else {
          let parsedTool = {};
          try {
            parsedTool = JSON.parse(String(toolMsg.content || "{}"));
          } catch {
            // Keep empty object on parse error.
          }
          const echoed = parsedTool?.result?.echoed ?? parsedTool?.echoed ?? "missing";
          responsePayload = {
            id: "chatcmpl_e2e_2",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: `Tool confirmed: ${echoed}`,
                },
              },
            ],
          };
        }

        const out = JSON.stringify(responsePayload);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(out),
        });
        res.end(out);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getChatRequests: () => chatRequests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function queryGrantRow(aslanHome, connectionId) {
  const dbPath = path.join(aslanHome, "state.db");
  if (!fs.existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT connection_id, status, grant_generation, allowed_providers, origin, ws_url FROM grants WHERE connection_id = ?",
      )
      .get(connectionId);
  } finally {
    db.close();
  }
}

function seedGrantRow(aslanHome, grant) {
  const dbPath = path.join(aslanHome, "state.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO grants (
        connection_id, origin, ws_url, app_name, account_subject, bridge_name,
        status, grant_generation, max_isolation_tier, allowed_providers,
        allowed_models, allowed_threads, allow_consumer_tools, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      grant.connectionId,
      grant.origin,
      grant.wsUrl,
      grant.appName,
      grant.accountSubject,
      grant.bridgeName,
      "active",
      1,
      JSON.stringify("tools_only"),
      JSON.stringify(["openai-http"]),
      JSON.stringify(["*"]),
      JSON.stringify([]),
      1,
      Date.now(),
    );
  } finally {
    db.close();
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 3000);
  timer.unref();
  await exited;
  clearTimeout(timer);
}

function sendWsRpc(ws, id, method, params = {}, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for WS RPC response ${method} (id=${id})`));
    }, timeoutMs);
    timer.unref();

    const onMessage = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!("method" in msg) && String(msg.id) === String(id)) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(msg);
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

async function runTest1PairingAndLiveRpc(aslanBin, mockOpenAi) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aslan-e2e-t1-"));
  const aslanHome = path.join(workDir, "aslan-home");
  const fakeHome = path.join(workDir, "user-home");
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  const env = buildIsolatedEnv(aslanHome, fakeHome, mockOpenAi.url);

  let toolCallsReceived = 0;
  let pollCount = 0;
  let sawPendingPoll = false;
  let capturedUserCode = null;
  let approvedPollPayload = null;
  let activeWs = null;
  let daemonProc = null;

  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  const consumer = createAslanConsumer({
    appId: "e2e-pair-app",
    appName: "Aslan E2E Consumer",
    origin,
    connectionTtlMs: 60_000,
    tools: [
      {
        name: "e2e_echo",
        description: "Echo input text back for E2E verification",
        access: "read",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        handler: (args) => {
          toolCallsReceived += 1;
          return { echoed: String(args.text ?? ""), count: toolCallsReceived };
        },
      },
    ],
  });

  const wss = consumer.attachWebSocketServer(server);
  wss.on("connection", (ws) => {
    activeWs = ws;
  });

  server.on("request", async (req, res) => {
    const pathname = new URL(req.url || "/", origin).pathname;
    if (req.method === "POST" && pathname === "/aslan/pair/start") {
      const chunks = [];
      const origEnd = res.end.bind(res);
      res.end = (chunk, ...rest) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const bodyText = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed = JSON.parse(bodyText);
          if (typeof parsed.userCode === "string" && parsed.userCode.length > 0) {
            capturedUserCode = parsed.userCode;
          }
        } catch {
          // Ignore non-JSON bodies.
        }
        return origEnd(chunk, ...rest);
      };
    } else if (req.method === "POST" && pathname === "/aslan/pair/poll") {
      pollCount += 1;
      const chunks = [];
      const origEnd = res.end.bind(res);
      res.end = (chunk, ...rest) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const bodyText = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed = JSON.parse(bodyText);
          if (parsed.status === "authorization_pending" || parsed.status === "pending") {
            sawPendingPoll = true;
            // Delay approval until after the first pending poll so the Rust CLI
            // genuinely exercises its pending-poll loop.
            if (pollCount === 1) {
              const pending = consumer.listPendingPairings();
              assert.equal(pending.length, 1, "expected 1 pending pairing after pair/start");
              assert.ok(capturedUserCode, "expected pair/start response to return userCode");
              assert.notEqual(
                pending[0].userCode,
                capturedUserCode,
                "listPendingPairings() must NOT expose plaintext userCode",
              );
              assert.ok(
                pending[0].userCode === undefined || pending[0].userCode === "[redacted]",
                `expected listPendingPairings()[0].userCode to be omitted or '[redacted]', got: ${JSON.stringify(pending[0].userCode)}`,
              );
              const proposedIds = pending[0].proposedProviders.map((p) => p.id);
              assert.ok(
                proposedIds.includes("openai-http"),
                `expected proposedProviders to include 'openai-http' from proposedManifest.providers, got: ${JSON.stringify(proposedIds)}`,
              );
              const approval = consumer.approvePairing(capturedUserCode, "e2e-user@example.com");
              assert.equal(approval.ok, true, "approvePairing must succeed");
            }
          } else if (parsed.status === "approved") {
            approvedPollPayload = parsed;
          }
        } catch {
          // Ignore non-JSON bodies.
        }
        return origEnd(chunk, ...rest);
      };
    }

    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  try {
    // 1. Run REAL `aslan add <origin> --providers openai-http --models openai-http/mock-e2e-model --yes`
    const addLogs = [];
    const addProc = spawn(
      aslanBin,
      [
        "add",
        origin,
        "--providers",
        "openai-http",
        "--models",
        "openai-http/mock-e2e-model",
        "--yes",
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    addProc.stdout.on("data", (d) => addLogs.push(d.toString("utf8")));
    addProc.stderr.on("data", (d) => addLogs.push(d.toString("utf8")));

    const addCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        addProc.kill("SIGKILL");
        reject(new Error(`aslan add timed out. Output:\n${addLogs.join("")}`));
      }, 20_000);
      timer.unref();
      addProc.once("error", reject);
      addProc.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(
      addCode,
      0,
      `aslan add exited with code ${addCode}. Output:\n${addLogs.join("")}`,
    );
    assert.ok(sawPendingPoll, "expected at least one authorization_pending poll before approval");
    assert.ok(pollCount >= 2, `expected >= 2 pair/poll calls, got ${pollCount}`);
    assert.ok(approvedPollPayload, "expected an approved pair/poll response");
    assert.equal(typeof approvedPollPayload.connectionId, "string");
    assert.equal(
      typeof approvedPollPayload.expiresAt,
      "number",
      "expected expiresAt in approved pair/poll payload when connectionTtlMs is set",
    );

    const connectionId = approvedPollPayload.connectionId;
    const savedGrant = queryGrantRow(aslanHome, connectionId);
    assert.ok(savedGrant, `expected grant ${connectionId} in SQLite state.db`);
    assert.equal(savedGrant.status, "active");

    const keyPath = path.join(aslanHome, "keys", `${connectionId}.key`);
    assert.equal(fs.existsSync(keyPath), true, "expected Ed25519 signing key file");
    assert.equal(fs.statSync(keyPath).size, 32, "expected 32-byte raw Ed25519 private key");

    // 2. Spawn REAL `aslan up` daemon and verify Ed25519 WSS auth + RPC + tool call
    const daemonLogs = [];
    daemonProc = spawn(aslanBin, ["up"], { env, stdio: ["ignore", "pipe", "pipe"] });
    daemonProc.stdout.on("data", (d) => daemonLogs.push(d.toString("utf8")));
    daemonProc.stderr.on("data", (d) => daemonLogs.push(d.toString("utf8")));

    await waitFor(
      () => {
        const conn = consumer.listConnections().find((c) => c.connectionId === connectionId);
        return conn && conn.online && conn.providers.some((p) => p.id === "openai-http") ? conn : null;
      },
      { timeoutMs: 15_000, label: `aslan up online via Ed25519 WSS (logs: ${daemonLogs.join("")})` },
    );

    const liveWs = activeWs || [...wss.clients].find((w) => w.readyState === 1) || null;
    assert.ok(liveWs, "expected active WebSocket connection on consumer");

    // 3. Verify `bridge.providers` JSON-RPC 2.0 call directly on the live WSS session
    const provResp = await sendWsRpc(liveWs, "e2e_providers_1", "bridge.providers", {});
    assert.ok(provResp.result && Array.isArray(provResp.result.providers), `unexpected bridge.providers response: ${JSON.stringify(provResp)}`);
    assert.ok(
      provResp.result.providers.some(
        (p) => p.id === "openai-http" && p.models.some((m) => m.id === "mock-e2e-model"),
      ),
      `expected openai-http/mock-e2e-model in bridge.providers, got: ${JSON.stringify(provResp.result.providers)}`,
    );

    // 4. Verify Lean 4 policy-kernel denies forbidden remote escalation (`policy.widen`)
    const widenResp = await sendWsRpc(liveWs, "e2e_widen_1", "policy.widen", {});
    assert.equal(
      widenResp?.error?.code,
      -32002,
      `expected policy.widen to be denied with -32002, got: ${JSON.stringify(widenResp)}`,
    );

    // 5. Run real thread.create -> turn.start -> consumer.tool.call -> turn.completed
    const thread = await consumer.createThread({
      connectionId,
      providerId: "openai-http",
      model: "mock-e2e-model",
      title: "E2E Thread",
    });
    await consumer.sendTurn({
      connectionId,
      threadId: thread.threadId,
      content: "Call e2e_echo and report the result.",
    });

    const completedThread = await waitFor(
      () => {
        const cur = consumer.getThread(thread.threadId);
        const assistant = cur?.messages.find((m) => m.role === "assistant");
        return assistant && assistant.status === "completed" ? cur : null;
      },
      { timeoutMs: 15_000, label: "assistant turn completion with consumer.tool.call" },
    );

    const assistantMsg = completedThread.messages.find((m) => m.role === "assistant");
    assert.equal(toolCallsReceived, 1, "expected exactly 1 consumer.tool.call invocation");
    assert.ok(
      assistantMsg.content.includes("Tool confirmed: hello-from-rust-daemon"),
      `unexpected assistant reply: ${assistantMsg.content}`,
    );
    assert.equal(assistantMsg.toolCalls?.[0]?.tool, "e2e_echo");
    assert.equal(assistantMsg.toolCalls?.[0]?.status, "done");

    console.log("PASS [1/2]: real `aslan add` delayed pairing + `aslan up` Ed25519 WSS, bridge.providers, policy.widen deny, and consumer.tool.call");
  } finally {
    await stopChild(daemonProc);
    consumer.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function runTest2ShortTtlExpiry(aslanBin, mockOpenAi) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aslan-e2e-t2-"));
  const aslanHome = path.join(workDir, "aslan-home");
  const fakeHome = path.join(workDir, "user-home");
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  const env = buildIsolatedEnv(aslanHome, fakeHome, mockOpenAi.url);

  // Initialize SQLite state.db with the real Rust binary so schema & migrations match.
  const initRes = spawnSync(aslanBin, ["init", "--name", "E2E TTL Bridge"], {
    env,
    encoding: "utf8",
  });
  assert.equal(initRes.status, 0, `aslan init failed: ${initRes.stderr || initRes.stdout}`);

  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  const consumer = createAslanConsumer({
    appId: "e2e-ttl-app",
    appName: "Aslan E2E Short TTL",
    origin,
    connectionTtlMs: 800,
  });

  let wsUpgradeCount = 0;
  server.on("upgrade", () => {
    wsUpgradeCount += 1;
  });
  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  let daemonProc = null;
  try {
    // Generate Ed25519 keypair and pair via real consumer HTTP endpoints (with proposedManifest.providers).
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const rawPriv = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);

    const startResp = await (
      await fetch(`${origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "E2E TTL Bridge",
          platform: process.platform === "darwin" ? "macos" : "linux",
          publicKey: rawPub.toString("base64"),
          proposedManifest: {
            maxIsolationTier: "tools_only",
            providers: [
              {
                id: "openai-http",
                driver: "openai-http",
                displayName: "OpenAI-Compatible HTTP",
                isolationTier: "tools_only",
                models: [{ id: "mock-e2e-model", label: "mock-e2e-model" }],
              },
            ],
          },
        }),
      })
    ).json();
    assert.ok(startResp.deviceCode && startResp.userCode, "pair/start must return codes");

    // Verify delayed-approval pending status via HTTP poll before approving.
    const pendingPoll = await (
      await fetch(`${origin}/aslan/pair/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: startResp.deviceCode }),
      })
    ).json();
    assert.equal(pendingPoll.status, "authorization_pending");

    const approved = consumer.approvePairing(startResp.userCode, "ttl-user@example.com");
    assert.equal(approved.ok, true);
    assert.equal(
      approved.connection.providers.map((p) => p.id).includes("openai-http"),
      true,
      "expected proposedManifest.providers to be preserved on approved connection",
    );

    const approvedPoll = await (
      await fetch(`${origin}/aslan/pair/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: startResp.deviceCode }),
      })
    ).json();
    assert.equal(approvedPoll.status, "approved");
    assert.equal(typeof approvedPoll.expiresAt, "number");
    const connectionId = approvedPoll.connectionId;

    // Seed Ed25519 signing key + active grant into the isolated ASLAN_HOME.
    const keysDir = path.join(aslanHome, "keys");
    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(keysDir, `${connectionId}.key`), rawPriv, { mode: 0o600 });
    seedGrantRow(aslanHome, {
      connectionId,
      origin,
      wsUrl: `ws://127.0.0.1:${port}/aslan/ws`,
      appName: "Aslan E2E Short TTL",
      accountSubject: "ttl-user@example.com",
      bridgeName: "E2E TTL Bridge",
    });

    // Spawn REAL `aslan up` immediately so it connects well inside the 800ms TTL.
    const daemonLogs = [];
    daemonProc = spawn(aslanBin, ["up"], { env, stdio: ["ignore", "pipe", "pipe"] });
    daemonProc.stdout.on("data", (d) => daemonLogs.push(d.toString("utf8")));
    daemonProc.stderr.on("data", (d) => daemonLogs.push(d.toString("utf8")));

    await waitFor(
      () => {
        const conn = consumer.listConnections().find((c) => c.connectionId === connectionId);
        return conn && conn.online ? conn : null;
      },
      { timeoutMs: 5_000, intervalMs: 20, label: `short-TTL aslan up online (logs: ${daemonLogs.join("")})` },
    );

    // Wait for consumer TTL expiry (4003 / connection_expired).
    await waitFor(
      () => {
        const conn = consumer.listConnections().find((c) => c.connectionId === connectionId);
        return conn && conn.status === "revoked" && conn.revokedReason === "connection_expired" && !conn.online
          ? conn
          : null;
      },
      { timeoutMs: 5_000, intervalMs: 25, label: "consumer connection_expired sweep" },
    );

    // Verify the Rust daemon marks the grant `expired` in SQLite.
    await waitFor(
      () => {
        const row = queryGrantRow(aslanHome, connectionId);
        return row && row.status === "expired" ? row : null;
      },
      {
        timeoutMs: 5_000,
        intervalMs: 40,
        label: `SQLite grant status === 'expired' (logs: ${daemonLogs.join("")})`,
      },
    );

    // Verify the Rust daemon stops retrying (zero further WS upgrades over >1.2s,
    // well past the daemon's 500ms initial reconnect backoff).
    const upgradesAtExpiry = wsUpgradeCount;
    await sleep(1_200);
    assert.equal(
      wsUpgradeCount,
      upgradesAtExpiry,
      `expected Rust daemon to stop reconnecting after 4003/connection_expired (upgrades went ${upgradesAtExpiry} -> ${wsUpgradeCount})`,
    );

    console.log("PASS [2/2]: short-TTL (800ms) consumer expiry -> Rust daemon marks grant `expired` in SQLite and stops reconnecting");
  } finally {
    await stopChild(daemonProc);
    consumer.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const aslanBin = resolveAslanBin();
  console.log(`Using aslan binary: ${aslanBin}`);
  const mockOpenAi = await startMockOpenAiServer();
  try {
    await runTest1PairingAndLiveRpc(aslanBin, mockOpenAi);
    await runTest2ShortTtlExpiry(aslanBin, mockOpenAi);
    console.log("ALL CROSS-LANGUAGE E2E CHECKS PASSED.");
  } finally {
    await mockOpenAi.close();
  }
}

main().catch((err) => {
  console.error("E2E FAILURE:", err);
  process.exit(1);
});
