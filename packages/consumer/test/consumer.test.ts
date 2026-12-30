import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import WebSocket from "ws";
import { createAslanConsumer, authChallengeMessage, FileConsumerStore } from "../dist/index.js";

test("full discovery, pairing, Ed25519 WSS auth, thread/turn, tool call, and revocation", async () => {
  let appliedTheme = "slate";
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "test-app",
    appName: "Test App",
    origin,
    tools: [
      {
        name: "page_set_theme",
        description: "Set theme",
        access: "write",
        inputSchema: { type: "object", properties: { theme: { type: "string" } }, required: ["theme"] },
        handler: ({ theme }) => {
          appliedTheme = String(theme);
          return { ok: true, appliedTheme };
        },
      },
    ],
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    // 1. Discovery
    const wk = await (await fetch(`${origin}/.well-known/aslan.json`)).json() as any;
    assert.equal(wk.protocolVersion, "0.1");
    assert.equal(wk.requestedCapabilities.tools[0].name, "page_set_theme");
    assert.equal(wk.maxSessionTtlSeconds, undefined);

    // 2. Pair start + approve + single-use poll
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

    const started = await (
      await fetch(`${origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "Test Mac",
          platform: "macos",
          publicKey: rawPub,
          providers: [{ id: "codex", driver: "codex", displayName: "Codex", isolationTier: "tools_only", models: [{ id: "gpt-6.3-astra", label: "Astra 6.3" }] }],
        }),
      })
    ).json() as any;

    assert.ok(started.deviceCode);
    assert.ok(started.userCode);

    const approved = consumer.approvePairing(started.userCode, "alice@example.com");
    assert.equal(approved.ok, true);

    const polled = await (
      await fetch(`${origin}/aslan/pair/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: started.deviceCode }),
      })
    ).json() as any;
    assert.equal(polled.status, "approved");
    assert.equal(polled.expiresAt, undefined);
    const connectionId = polled.connectionId as string;

    // Replay of deviceCode must fail (single-use)
    const replay = await fetch(`${origin}/aslan/pair/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    });
    assert.equal(replay.status, 400);

    // 3. Connect fake bridge over WSS with Ed25519 challenge-response
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/aslan/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (msg.method === "auth.challenge") {
          const sig = crypto.sign(null, authChallengeMessage(origin, connectionId, msg.params.nonce), privateKey).toString("base64");
          ws.send(JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "auth.verify",
            params: {
              connectionId,
              generation: 1,
              signature: sig,
              hello: {
                bridgeName: "Test Mac",
                providers: [{ id: "codex", driver: "codex", displayName: "Codex", isolationTier: "tools_only", models: [{ id: "gpt-6.3-astra", label: "Astra 6.3" }] }],
              },
            },
          }));
        } else if (msg.id === 1) {
          assert.equal(msg.result.ok, true);
          resolve();
        } else if (msg.method === "thread.create") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_1", providerId: msg.params.providerId, model: msg.params.model } }));
        } else if (msg.method === "turn.start") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_1", status: "running" } }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "turn.event", params: { threadId: "thr_1", turnId: "turn_1", seq: 1, type: "tool.start", payload: { callId: "c1", tool: "page_set_theme", arguments: { theme: "amber" } } } }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: "tool_1", method: "consumer.tool.call", params: { callId: "c1", threadId: "thr_1", turnId: "turn_1", tool: "page_set_theme", arguments: { theme: "amber" } } }));
        } else if (msg.id === "tool_1") {
          assert.equal(msg.result.ok, true);
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "turn.event", params: { threadId: "thr_1", turnId: "turn_1", seq: 2, type: "tool.end", payload: { callId: "c1", ok: true, result: msg.result.result } } }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "turn.event", params: { threadId: "thr_1", turnId: "turn_1", seq: 3, type: "text.delta", payload: { delta: "Done!" } } }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "turn.event", params: { threadId: "thr_1", turnId: "turn_1", seq: 4, type: "turn.completed", payload: { text: "Done!" } } }));
        }
      });
    });

    assert.equal(consumer.listConnections()[0]!.online, true);

    // 4. Create thread + send turn + verify tool mutated consumer state
    const thread = await consumer.createThread({ connectionId, providerId: "codex", model: "gpt-6.3-astra" });
    await consumer.sendTurn({ connectionId, threadId: thread.threadId, content: "Make it amber" });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(appliedTheme, "amber");
    const updated = consumer.getThread(thread.threadId)!;
    assert.equal(updated.messages.length, 2);
    assert.equal(updated.messages[1]!.content, "Done!");
    assert.equal(updated.messages[1]!.toolCalls?.[0]?.tool, "page_set_theme");

    // 5. Revoke disconnects socket
    consumer.revokeConnection(connectionId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(consumer.listConnections()[0]!.online, false);
    ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

async function pairAndAuthBridge(origin: string, port: number, consumer: ReturnType<typeof createAslanConsumer>) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

  const started = (await (
    await fetch(`${origin}/aslan/pair/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bridgeName: "TTL Test Mac",
        platform: "macos",
        publicKey: rawPub,
        providers: [],
      }),
    })
  ).json()) as { deviceCode: string; userCode: string };

  const approved = consumer.approvePairing(started.userCode, "bob@example.com");
  assert.equal(approved.ok, true);

  const polled = (await (
    await fetch(`${origin}/aslan/pair/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    })
  ).json()) as { status: string; connectionId: string; expiresAt?: number };
  assert.equal(polled.status, "approved");

  const connectWs = (generation: number) =>
    new Promise<{ ws: WebSocket; authMsg: any; closePromise: Promise<{ code: number; reason: string }> }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/aslan/ws`);
      const closePromise = new Promise<{ code: number; reason: string }>((resClose) => {
        ws.once("close", (code, buf) => resClose({ code, reason: buf.toString("utf8") }));
      });
      ws.on("error", reject);
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (msg.method === "auth.challenge") {
          const sig = crypto
            .sign(null, authChallengeMessage(origin, polled.connectionId, msg.params.nonce), privateKey)
            .toString("base64");
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "auth.verify",
              params: {
                connectionId: polled.connectionId,
                generation,
                signature: sig,
                hello: { bridgeName: "TTL Test Mac", providers: [] },
              },
            }),
          );
        } else if (msg.id === 1) {
          resolve({ ws, authMsg: msg, closePromise });
        }
      });
    });

  return { connectionId: polled.connectionId, polled, connectWs };
}

test("unilateral revokeConnection closes active WS with 4003 and rejects reconnect", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "revoke-app",
    appName: "Revoke App",
    origin,
    connectionTtlMs: 3600_000,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    // 1. /.well-known/aslan.json advertises maxSessionTtlSeconds
    const wk = (await (await fetch(`${origin}/.well-known/aslan.json`)).json()) as any;
    assert.equal(wk.maxSessionTtlSeconds, 3600);

    // 2. Pair and verify expiresAt is returned in poll and connection snapshots
    const { connectionId, polled, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    assert.equal(typeof polled.expiresAt, "number");
    assert.ok(polled.expiresAt! > Date.now());
    assert.equal(consumer.listConnections()[0]!.expiresAt, polled.expiresAt);

    // 3. Connect active WS
    const { authMsg, closePromise } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);
    assert.equal(authMsg.result.expiresAt, polled.expiresAt);
    assert.equal(consumer.listConnections()[0]!.online, true);

    // 4. Unilaterally revoke connection
    assert.equal(consumer.revokeConnection(connectionId), true);
    const closed = await closePromise;
    assert.equal(closed.code, 4003);
    assert.equal(closed.reason, "connection_revoked");
    assert.equal(consumer.listConnections()[0]!.status, "revoked");
    assert.equal(consumer.listConnections()[0]!.online, false);

    // 5. Reconnect attempt must be rejected with connection_revoked + 4003
    const reconnect = await connectWs(2);
    assert.equal(reconnect.authMsg.error.code, -32001);
    assert.equal(reconnect.authMsg.error.message, "connection_revoked");
    const reconnectClose = await reconnect.closePromise;
    assert.equal(reconnectClose.code, 4003);
    assert.equal(reconnectClose.reason, "connection_revoked");
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("short connectionTtlMs automatically expires active WS and rejects reconnect with connection_expired", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "ttl-app",
    appName: "TTL App",
    origin,
    connectionTtlMs: 150,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { polled, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    assert.equal(typeof polled.expiresAt, "number");

    // Active WS connects before TTL elapses
    const { authMsg, closePromise } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);
    assert.equal(consumer.listConnections()[0]!.online, true);

    // Sweep timer automatically closes the active WS with 4003 / connection_expired
    const closed = await closePromise;
    assert.equal(closed.code, 4003);
    assert.equal(closed.reason, "connection_expired");
    assert.equal(consumer.listConnections()[0]!.status, "revoked");
    assert.equal(consumer.listConnections()[0]!.online, false);

    // Reconnect attempt after expiry is rejected with connection_expired + 4003
    const reconnect = await connectWs(2);
    assert.equal(reconnect.authMsg.error.code, -32001);
    assert.equal(reconnect.authMsg.error.message, "connection_expired");
    const reconnectClose = await reconnect.closePromise;
    assert.equal(reconnectClose.code, 4003);
    assert.equal(reconnectClose.reason, "connection_expired");
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("pair/start accepts proposedManifest.providers and prunes expired pairings on sweep", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "manifest-app",
    appName: "Manifest App",
    origin,
    pairingTtlMs: 60_000,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  try {
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const proposedProviders = [
      {
        id: "claude",
        driver: "claude",
        displayName: "Claude Code",
        isolationTier: "tools_only",
        models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
      },
    ];

    const started = (await (
      await fetch(`${origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "Rust CLI Mac",
          platform: "macos",
          publicKey: rawPub,
          proposedManifest: {
            maxIsolationTier: "tools_only",
            providers: proposedProviders,
          },
        }),
      })
    ).json()) as { deviceCode: string; userCode: string };

    const pending = consumer.listPendingPairings();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.proposedProviders.length, 1);
    assert.equal(pending[0]!.proposedProviders[0]!.id, "claude");

    const approved = consumer.approvePairing(started.userCode, "carol@example.com");
    assert.equal(approved.ok, true);
    if (approved.ok) {
      assert.equal(approved.connection.providers.length, 1);
      assert.equal(approved.connection.providers[0]!.id, "claude");
    }

    // Start a second pairing and confirm sweepExpiredConnections prunes it once expired.
    const started2 = (await (
      await fetch(`${origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "Expiring Bridge",
          platform: "linux",
          publicKey: rawPub,
          proposedManifest: { maxIsolationTier: "tools_only", providers: [] },
        }),
      })
    ).json()) as { deviceCode: string; userCode: string };

    assert.equal(consumer.listPendingPairings().length, 1);
    consumer.sweepExpiredConnections(Date.now() + 120_000);
    assert.equal(consumer.listPendingPairings().length, 0);

    const pollAfterPrune = await fetch(`${origin}/aslan/pair/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: started2.deviceCode }),
    });
    assert.equal(pollAfterPrune.status, 400);
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("stale generation returns -32006 and socket close/supersede rejects pending RPCs immediately", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "gen-app",
    appName: "Gen App",
    origin,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectionId, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);

    // Connect with generation 5
    const gen5 = await connectWs(5);
    assert.equal(gen5.authMsg.result.ok, true);

    // Attempting to connect with stale generation 4 (or equal 5) must fail with -32006 and 4009
    const stale4 = await connectWs(4);
    assert.equal(stale4.authMsg.error.code, -32006);
    assert.equal(stale4.authMsg.error.message, "stale_generation");
    const staleClose = await stale4.closePromise;
    assert.equal(staleClose.code, 4009);
    assert.equal(staleClose.reason, "stale_generation");

    // Start an RPC on gen5 that never gets answered, then supersede with gen6.
    // The pending RPC must reject immediately instead of hanging until timeout.
    const pendingCreateAssertion = assert.rejects(
      consumer.createThread({
        connectionId,
        providerId: "codex",
        model: "gpt-6.3-astra",
      }),
      /superseded|bridge_disconnected/,
    );

    const gen6 = await connectWs(6);
    assert.equal(gen6.authMsg.result.ok, true);

    await pendingCreateAssertion;
    const gen5Close = await gen5.closePromise;
    assert.equal(gen5Close.code, 4009);

    // Start another RPC on gen6 and abruptly close gen6; must reject immediately.
    const pendingOnGen6Assertion = assert.rejects(
      consumer.createThread({
        connectionId,
        providerId: "codex",
        model: "gpt-6.3-astra",
      }),
      /bridge_disconnected/,
    );
    gen6.ws.close();
    await pendingOnGen6Assertion;
    await gen6.closePromise;

    // After generation 6 disconnects, stale generation 4 (and equal generation 6) MUST still be rejected with -32006.
    const staleAfterDisconnect = await connectWs(4);
    assert.equal(staleAfterDisconnect.authMsg.error.code, -32006);
    assert.equal(staleAfterDisconnect.authMsg.error.message, "stale_generation");
    const staleAfterClose = await staleAfterDisconnect.closePromise;
    assert.equal(staleAfterClose.code, 4009);

    const equalAfterDisconnect = await connectWs(6);
    assert.equal(equalAfterDisconnect.authMsg.error.code, -32006);
    assert.equal(equalAfterDisconnect.authMsg.error.message, "stale_generation");
    await equalAfterDisconnect.closePromise;

    // A strictly newer generation (7) succeeds.
    const gen7 = await connectWs(7);
    assert.equal(gen7.authMsg.result.ok, true);
    gen7.ws.close();
    await gen7.closePromise;
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("concurrent duplicate consumer.tool.call invokes handler exactly once (in-flight dedup)", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  let invocationCount = 0;
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });

  const consumer = createAslanConsumer({
    appId: "dedup-app",
    appName: "Dedup App",
    origin,
    tools: [
      {
        name: "slow_write",
        description: "Async write tool",
        access: "write",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        handler: async ({ value }) => {
          invocationCount += 1;
          await handlerGate;
          return { saved: value, invocationCount };
        },
      },
    ],
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    const { ws, authMsg } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);

    const responses = new Map<string, any>();
    const bothDone = new Promise<void>((resolve) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (msg.id === "dup_1" || msg.id === "dup_2") {
          responses.set(msg.id, msg.result);
          if (responses.size === 2) resolve();
        }
      });
    });

    // Fire two concurrent consumer.tool.call frames with the exact same callId
    const callParams = {
      callId: "call_same_123",
      threadId: "thr_dedup",
      turnId: "turn_dedup",
      tool: "slow_write",
      arguments: { value: "once" },
    };
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "dup_1", method: "consumer.tool.call", params: callParams }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "dup_2", method: "consumer.tool.call", params: callParams }));

    // Allow both frames to be dispatched while the first invocation is still suspended
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(invocationCount, 1);

    releaseHandler();
    await bothDone;

    assert.equal(invocationCount, 1);
    assert.deepEqual(responses.get("dup_1"), { ok: true, result: { saved: "once", invocationCount: 1 } });
    assert.deepEqual(responses.get("dup_2"), { ok: true, result: { saved: "once", invocationCount: 1 } });

    ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("sequence gap triggers thread.subscribe replay and recovers missed events in order", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "gap-app",
    appName: "Gap App",
    origin,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectionId, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    const { ws, authMsg } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);

    let subscribeCalls = 0;
    let lastAfterSeq: number | undefined;
    ws.on("message", (buf) => {
      const msg = JSON.parse(buf.toString("utf8"));
      if (msg.method === "thread.create") {
        ws.send(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { threadId: "thr_gap", providerId: msg.params.providerId, model: msg.params.model },
        }));
      } else if (msg.method === "thread.subscribe") {
        subscribeCalls += 1;
        lastAfterSeq = msg.params.afterSeq;
        ws.send(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            subscribed: true,
            events: [
              { threadId: "thr_gap", turnId: "turn_1", seq: 2, type: "text.delta", ts: Date.now(), payload: { delta: "world" } },
              { threadId: "thr_gap", turnId: "turn_1", seq: 3, type: "turn.completed", ts: Date.now(), payload: {} },
            ],
          },
        }));
      }
    });

    const thread = await consumer.createThread({ connectionId, providerId: "codex", model: "gpt-6.3-astra" });

    // Deliver seq 1, skip seq 2, deliver seq 3
    ws.send(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn.event",
      params: { threadId: thread.threadId, turnId: "turn_1", seq: 1, type: "text.delta", payload: { delta: "Hello " } },
    }));
    ws.send(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn.event",
      params: { threadId: thread.threadId, turnId: "turn_1", seq: 3, type: "turn.completed", payload: {} },
    }));

    await new Promise((r) => setTimeout(r, 80));

    assert.equal(subscribeCalls, 1);
    assert.equal(lastAfterSeq, 1);
    const updated = consumer.getThread(thread.threadId)!;
    assert.equal(updated.lastSeq, 3);
    assert.deepEqual(updated.events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(updated.messages[0]!.content, "Hello world");
    assert.equal(updated.messages[0]!.status, "completed");

    ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("FileConsumerStore persists cleanly on flush() and rejects corrupt JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aslan-consumer-store-"));
  const statePath = path.join(tmpDir, "state.json");
  try {
    // 1. Missing file (ENOENT) starts fresh cleanly
    const store = new FileConsumerStore(statePath);
    assert.equal(store.listConnections().length, 0);

    // 2. Save connection + flush persists atomically to disk
    store.saveConnection({
      connectionId: "conn_persist_1",
      bridgeName: "Persisted Bridge",
      platform: "macos",
      accountSubject: "dave@example.com",
      publicKey: "AAAA",
      status: "active",
      createdAt: 1000,
      lastSeenAt: 1000,
      online: true,
      bridgeState: "online",
      activeTurns: 0,
      providers: [],
    });
    store.flush();

    // Reload into a new FileConsumerStore instance and verify state survived
    const reloaded = new FileConsumerStore(statePath);
    const conn = reloaded.getConnection("conn_persist_1");
    assert.ok(conn);
    assert.equal(conn.bridgeName, "Persisted Bridge");
    assert.equal(conn.accountSubject, "dave@example.com");

    // 3. Corrupt JSON must throw instead of silently wiping persisted state
    fs.writeFileSync(statePath, "{ not valid json !!!", "utf8");
    assert.throws(() => new FileConsumerStore(statePath), /Failed to parse Aslan consumer state file/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cross-connection createThread with identical threadId throws ownership conflict and never leaks thread", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "ownership-app",
    appName: "Ownership App",
    origin,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const bridge1 = await pairAndAuthBridge(origin, addr.port, consumer);
    const bridge2 = await pairAndAuthBridge(origin, addr.port, consumer);

    const sock1 = await bridge1.connectWs(1);
    const sock2 = await bridge2.connectWs(1);
    assert.equal(sock1.authMsg.result.ok, true);
    assert.equal(sock2.authMsg.result.ok, true);

    // Both bridges maliciously/accidentally return the exact same threadId "thr_shared"
    const attachThreadCreate = (ws: WebSocket) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (msg.method === "thread.create") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { threadId: "thr_shared", providerId: msg.params.providerId, model: msg.params.model },
            }),
          );
        }
      });
    };
    attachThreadCreate(sock1.ws);
    attachThreadCreate(sock2.ws);

    const t1 = await consumer.createThread({
      connectionId: bridge1.connectionId,
      providerId: "codex",
      model: "gpt-6.3-astra",
    });
    assert.equal(t1.threadId, "thr_shared");
    assert.equal(t1.connectionId, bridge1.connectionId);

    // Connection 2 returning the same threadId must fail with ownership error and must not leak t1
    await assert.rejects(
      consumer.createThread({
        connectionId: bridge2.connectionId,
        providerId: "codex",
        model: "gpt-6.3-astra",
      }),
      /Thread thr_shared belongs to a different connection/,
    );

    // Cross-connection sendTurn, cancelTurn, and syncThread must also reject
    await assert.rejects(
      consumer.sendTurn({ connectionId: bridge2.connectionId, threadId: "thr_shared", content: "hi" }),
      /Thread not found for connection/,
    );
    await assert.rejects(
      consumer.cancelTurn(bridge2.connectionId, "thr_shared", "turn_1"),
      /Thread not found for connection/,
    );
    await assert.rejects(
      consumer.syncThread(bridge2.connectionId, "thr_shared"),
      /Thread not found for connection/,
    );

    // Original thread remains intact under connection 1
    assert.equal(consumer.getThread("thr_shared")?.connectionId, bridge1.connectionId);

    sock1.ws.close();
    sock2.ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("listPendingPairings() and getWireLog() redact pairing userCode and deviceCode", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const broadcastEvents: unknown[] = [];
  const consumer = createAslanConsumer({
    appId: "redact-app",
    appName: "Redact App",
    origin,
    onEvent: (ev) => broadcastEvents.push(ev),
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  try {
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

    const started = (await (
      await fetch(`${origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "Secret Bridge",
          platform: "macos",
          publicKey: rawPub,
          providers: [],
        }),
      })
    ).json()) as { deviceCode: string; userCode: string };

    assert.ok(started.userCode);
    assert.ok(started.deviceCode);

    const pending = consumer.listPendingPairings();
    assert.equal(pending.length, 1);
    assert.deepEqual(Object.keys(pending[0]!).sort(), [
      "bridgeName",
      "createdAt",
      "expiresAt",
      "platform",
      "proposedProviders",
    ]);

    const pendingJson = JSON.stringify(pending);
    assert.equal(pendingJson.includes(started.userCode), false);
    assert.equal(pendingJson.includes(started.deviceCode), false);

    const wireJson = JSON.stringify(consumer.getWireLog());
    assert.equal(wireJson.includes(started.userCode), false);
    assert.equal(wireJson.includes(started.deviceCode), false);

    const eventsJson = JSON.stringify(broadcastEvents);
    assert.equal(eventsJson.includes(started.userCode), false);
    assert.equal(eventsJson.includes(started.deviceCode), false);

    // Approving with the userCode returned from POST /aslan/pair/start still succeeds
    const approved = consumer.approvePairing(started.userCode, "alice@example.com");
    assert.equal(approved.ok, true);
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("FileConsumerStore.saveConnection() and revokeConnection() persist synchronously without flush()/close()", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aslan-consumer-sync-"));
  const statePath = path.join(tmpDir, "state.json");
  try {
    const store = new FileConsumerStore(statePath);
    store.saveConnection({
      connectionId: "conn_sync_1",
      bridgeName: "Sync Bridge",
      platform: "macos",
      accountSubject: "eve@example.com",
      publicKey: "BBBB",
      status: "active",
      createdAt: 1000,
      lastSeenAt: 1000,
      online: true,
      bridgeState: "online",
      activeTurns: 0,
      providers: [],
    });

    // Immediately durable on disk without calling flush()
    const reloadedActive = new FileConsumerStore(statePath);
    assert.equal(reloadedActive.getConnection("conn_sync_1")?.status, "active");

    // Revoke connection without calling flush() or close()
    const revoked = store.revokeConnection("conn_sync_1", "user_revoked");
    assert.equal(revoked?.status, "revoked");

    // Reload directly from disk and verify "revoked" persisted synchronously
    const reloadedRevoked = new FileConsumerStore(statePath);
    const conn = reloadedRevoked.getConnection("conn_sync_1");
    assert.ok(conn);
    assert.equal(conn.status, "revoked");
    assert.equal(conn.revokedReason, "user_revoked");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("501 concurrent unresolved tool calls never evict an in-flight promise", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  let invocationCount = 0;
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });

  const consumer = createAslanConsumer({
    appId: "inflight-app",
    appName: "InFlight App",
    origin,
    tools: [
      {
        name: "barrier_tool",
        description: "Blocks until gate releases",
        access: "write",
        inputSchema: { type: "object", properties: { idx: { type: "number" } } },
        handler: async ({ idx }) => {
          invocationCount += 1;
          await gate;
          return { idx };
        },
      },
    ],
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    const { ws, authMsg } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);

    const totalUnique = 501;
    const expectedResponses = totalUnique + 1; // 501 unique + 1 duplicate of call_0
    const responses = new Map<string, any>();
    const allDone = new Promise<void>((resolve) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (typeof msg.id === "string" && msg.id.startsWith("req_")) {
          responses.set(msg.id, msg.result);
          if (responses.size === expectedResponses) resolve();
        }
      });
    });

    // Fire 501 unique unresolved tool calls (exceeding MAX_TOOL_CACHE_ENTRIES = 500)
    for (let i = 0; i < totalUnique; i++) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: `req_${i}`,
          method: "consumer.tool.call",
          params: {
            callId: `call_${i}`,
            threadId: "thr_501",
            turnId: "turn_501",
            tool: "barrier_tool",
            arguments: { idx: i },
          },
        }),
      );
    }

    // Now send a duplicate of call_0 while all 501 are still in-flight
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "req_dup_0",
        method: "consumer.tool.call",
        params: {
          callId: "call_0",
          threadId: "thr_501",
          turnId: "turn_501",
          tool: "barrier_tool",
          arguments: { idx: 0 },
        },
      }),
    );

    // Wait until all 501 unique calls have entered the handler
    const waitStart = Date.now();
    while (invocationCount < totalUnique && Date.now() - waitStart < 3_000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));

    // Must be exactly 501 (not 502): call_0 was NOT evicted while unresolved!
    assert.equal(invocationCount, 501);

    releaseAll();
    await allDone;

    assert.equal(invocationCount, 501);
    assert.deepEqual(responses.get("req_0"), { ok: true, result: { idx: 0 } });
    assert.deepEqual(responses.get("req_dup_0"), { ok: true, result: { idx: 0 } });

    ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("initial seq > 1 triggers replay with afterSeq=0 and failed replay does not advance cursor past missing seq", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "gap-fail-app",
    appName: "Gap Fail App",
    origin,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectionId, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    const { ws, authMsg } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);

    let subscribeCalls = 0;
    const afterSeqs: number[] = [];
    let failFirstSubscribe = true;

    ws.on("message", (buf) => {
      const msg = JSON.parse(buf.toString("utf8"));
      if (msg.method === "thread.create") {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { threadId: "thr_init_gap", providerId: msg.params.providerId, model: msg.params.model },
          }),
        );
      } else if (msg.method === "thread.subscribe") {
        subscribeCalls += 1;
        afterSeqs.push(msg.params.afterSeq);
        if (failFirstSubscribe) {
          failFirstSubscribe = false;
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "temporary_replay_failure" },
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                subscribed: true,
                events: [
                  { threadId: "thr_init_gap", turnId: "turn_1", seq: 1, type: "text.delta", ts: Date.now(), payload: { delta: "First " } },
                ],
              },
            }),
          );
        }
      }
    });

    const thread = await consumer.createThread({ connectionId, providerId: "codex", model: "gpt-6.3-astra" });

    // Deliver initial event with seq=2 (missing seq=1). Replay #1 fails.
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "turn.event",
        params: { threadId: thread.threadId, turnId: "turn_1", seq: 2, type: "text.delta", payload: { delta: "second!" } },
      }),
    );

    await new Promise((r) => setTimeout(r, 80));

    assert.equal(subscribeCalls, 1);
    assert.deepEqual(afterSeqs, [0]);
    // Cursor MUST NOT have advanced past the missing seq=1
    const afterFailedReplay = consumer.getThread(thread.threadId)!;
    assert.equal(afterFailedReplay.lastSeq, 0);
    assert.equal(afterFailedReplay.events.length, 0);

    // Next out-of-order event (seq=3) triggers replay #2 with afterSeq=0, which succeeds and recovers seq=1, then drains buffered seq=2 & seq=3 in order!
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "turn.event",
        params: { threadId: thread.threadId, turnId: "turn_1", seq: 3, type: "turn.completed", payload: {} },
      }),
    );

    await new Promise((r) => setTimeout(r, 80));

    assert.equal(subscribeCalls, 2);
    assert.deepEqual(afterSeqs, [0, 0]);
    const recovered = consumer.getThread(thread.threadId)!;
    assert.equal(recovered.lastSeq, 3);
    assert.deepEqual(recovered.events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(recovered.messages[0]!.content, "First second!");
    assert.equal(recovered.messages[0]!.status, "completed");

    ws.close();
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("staleHeartbeatMs closes silent bridge sockets while active sockets remain connected", async () => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const consumer = createAslanConsumer({
    appId: "hb-app",
    appName: "Heartbeat App",
    origin,
    staleHeartbeatMs: 120,
  });

  server.on("request", async (req, res) => {
    const handled = await consumer.handleHttp(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  consumer.attachWebSocketServer(server);

  try {
    const { connectionId, connectWs } = await pairAndAuthBridge(origin, addr.port, consumer);
    const { ws, authMsg, closePromise } = await connectWs(1);
    assert.equal(authMsg.result.ok, true);
    assert.equal(consumer.listConnections()[0]!.online, true);

    // Send a bridge.status keepalive after 60ms so it stays alive past the initial 120ms window
    await new Promise((r) => setTimeout(r, 60));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "bridge.status", params: { state: "online", activeTurns: 0 } }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(consumer.listConnections().find((c) => c.connectionId === connectionId)?.online, true);

    // Now stay silent and wait for sweep to close the stale socket with 4008 / heartbeat_timeout
    const closed = await closePromise;
    assert.equal(closed.code, 4008);
    assert.equal(closed.reason, "heartbeat_timeout");
    assert.equal(consumer.listConnections().find((c) => c.connectionId === connectionId)?.online, false);
  } finally {
    consumer.close();
    server.close();
    server.closeAllConnections?.();
  }
});
