// Exercise owner-managed Chrome chats against an installed Aslan CLI with no
// workspace, pnpm, dev server, or real AI provider calls.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

const isWin = process.platform === "win32";
const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
const system32 = join(systemRoot, "System32");
const realpath = realpathSync.native ?? realpathSync;

const MOCK_PROVIDER_ID = "openai-http";
const MOCK_MODEL_ID = "qa";
const EXT_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const RPC_UNAUTHORIZED = -32001;
const RPC_FORBIDDEN = -32002;
const RPC_THREAD_NOT_ALLOWED = -32004;
const RPC_THREAD_NOT_FOUND = -32005;
const RPC_INVALID_PARAMS = -32602;

let nextGeneration = Date.now();
function allocGeneration() {
  nextGeneration = Math.max(nextGeneration + 1, Date.now());
  return nextGeneration;
}

function resolveCli(arg) {
  if (!arg) {
    throw new Error(
      "Usage: node packages/scripts/test-chrome-chats.mjs <path-to-aslan-cli>",
    );
  }
  if (isWin && !existsSync(arg) && existsSync(`${arg}.exe`)) {
    return `${arg}.exe`;
  }
  return arg;
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === "function") timer.unref();
}

async function stopChild(child, signal = "SIGTERM") {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    return [child?.exitCode ?? null, child?.signalCode ?? null];
  }
  const exited = once(child, "exit");
  if (isWin) {
    try {
      execFileSync(
        join(system32, "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        { stdio: "ignore" },
      );
    } catch {
      try {
        child.kill();
      } catch {}
    }
  } else {
    child.kill(signal);
  }
  return await exited;
}

class RpcError extends Error {
  constructor(message, code, data) {
    super(message || `RPC error (${code})`);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

class ChromeRpcClient {
  constructor(baseUrl, token, timeoutMs = 15000) {
    this.wsUrl = `${baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}/aslan/ws`;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.authed = false;
    this.seq = 0;
    this.pending = new Map();
    this.notificationListeners = new Set();
    this.closeListeners = new Set();
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.authed);
  }

  onNotification(fn) {
    this.notificationListeners.add(fn);
    return () => this.notificationListeners.delete(fn);
  }

  onClose(fn) {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      this.authed = false;

      let settled = false;
      const authId = `auth_${++this.seq}`;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result);
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timed out connecting to ${this.wsUrl}`));
        try {
          ws.close(1000, "connect_timeout");
        } catch {}
      }, this.timeoutMs);
      unrefTimer(timer);

      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: authId,
            method: "auth.verify",
            params: { token: this.token, generation: allocGeneration() },
          }),
        );
      });

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        const hasId = msg.id !== undefined && msg.id !== null;
        if (hasId && typeof msg.method !== "string") {
          const idKey = String(msg.id);
          if (idKey === authId && !settled) {
            if (msg.error) {
              const err = new RpcError(
                msg.error.message,
                msg.error.code,
                msg.error.data,
              );
              try {
                ws.close(1000, "auth_failed");
              } catch {}
              finish(err);
            } else {
              this.authed = true;
              finish(null, msg.result);
            }
            return;
          }
          const entry = this.pending.get(idKey);
          if (entry) {
            this.pending.delete(idKey);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(
                new RpcError(msg.error.message, msg.error.code, msg.error.data),
              );
            } else {
              entry.resolve(msg.result);
            }
          }
          return;
        }
        if (typeof msg.method === "string") {
          const note = { method: msg.method, params: msg.params ?? {} };
          for (const fn of Array.from(this.notificationListeners)) {
            fn(note);
          }
        }
      });

      ws.addEventListener("error", () => {
        finish(new Error(`WebSocket error (${this.wsUrl})`));
      });

      ws.addEventListener("close", (ev) => {
        this.authed = false;
        const reason = ev.reason ? `: ${ev.reason}` : "";
        const err = new Error(`WebSocket closed (${ev.code}${reason})`);
        for (const [id, entry] of Array.from(this.pending.entries())) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(err);
        }
        for (const fn of Array.from(this.closeListeners)) {
          fn(err);
        }
        finish(err);
      });
    });
  }

  call(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.isOpen()) {
      return Promise.reject(new Error(`WebSocket not open for ${method}`));
    }
    const id = `rpc_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      unrefTimer(timer);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        );
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  close() {
    this.authed = false;
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error("ChromeRpcClient closed"));
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "client_closed");
      } catch {}
      this.ws = null;
    }
  }
}

function threadIdOf(row) {
  return row?.id ?? row?.threadId;
}

async function sendTurnAndWait(client, threadId, content, clientRequestId) {
  const buffered = [];
  let waitResolve = null;
  let waitReject = null;
  let targetTurnId = null;

  const isTerminal = (p) =>
    p?.threadId === threadId &&
    (!targetTurnId || p.turnId === targetTurnId) &&
    ["turn.completed", "turn.failed", "turn.cancelled"].includes(p.type);

  const unsubNote = client.onNotification(({ method, params }) => {
    if (method !== "turn.event") return;
    if (waitResolve && isTerminal(params)) {
      const resolve = waitResolve;
      waitResolve = null;
      waitReject = null;
      resolve(params);
    } else {
      buffered.push(params);
    }
  });
  const unsubClose = client.onClose((err) => {
    if (waitReject) {
      const reject = waitReject;
      waitResolve = null;
      waitReject = null;
      reject(err);
    }
  });

  try {
    const started = await client.call("turn.start", {
      threadId,
      content,
      clientRequestId,
    });
    assert.ok(
      typeof started?.turnId === "string" && started.turnId.length > 0,
      `expected turnId from turn.start, got ${JSON.stringify(started)}`,
    );
    targetTurnId = started.turnId;

    const already = buffered.find(isTerminal);
    if (already) return { turnId: started.turnId, event: already };

    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waitResolve = null;
        waitReject = null;
        reject(new Error(`Timed out waiting for turn.event on ${threadId}`));
      }, 15000);
      unrefTimer(timer);
      waitResolve = (ev) => {
        clearTimeout(timer);
        resolve(ev);
      };
      waitReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
    return { turnId: started.turnId, event };
  } finally {
    unsubNote();
    unsubClose();
  }
}

test(
  "owner-managed Chrome chats enforce deny-create, share, revoke (incl. stale WS), and re-share",
  { timeout: isWin ? 60000 : 30000 },
  async (t) => {
    const cliSource = resolveCli(process.argv[2]);
    // Keep Unix temp paths short so daemon.sock stays within sun_path limits.
    const tmpBase = realpath(!isWin && tmpdir().length > 65 ? "/tmp" : tmpdir());
    const dir = await mkdtemp(join(tmpBase, "aslan-chats-"));
    const clients = [];
    const children = [];

    // Deterministic OpenAI-compatible mock provider (no real AI calls).
    const mockRequests = [];
    const mockModel = createServer(async (req, res) => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      mockRequests.push({ model: payload.model, messages });

      const lastUser = [...messages]
        .reverse()
        .find((m) => m.role === "user")?.content;
      const reply = `mock-reply[${mockRequests.length}]: ${String(lastUser ?? "")}`;

      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: reply },
            },
          ],
        }),
      );
    });
    mockModel.listen(0, "127.0.0.1");
    await once(mockModel, "listening");

    t.after(async () => {
      for (const c of clients) c.close();
      for (const child of children) {
        await stopChild(child, "SIGKILL").catch(() => {});
      }
      mockModel.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    const cli = join(dir, isWin ? "aslan.exe" : "aslan");
    await copyFile(cliSource, cli);

    const sharedEnv = {
      HOME: dir,
      ASLAN_HOME: join(dir, "state"),
      ASLAN_NO_OPEN: "1",
      ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
      ASLAN_OPENAI_URL: `http://127.0.0.1:${mockModel.address().port}/v1`,
      ASLAN_OPENAI_MODEL: MOCK_MODEL_ID,
      ASLAN_OPENAI_KEY: "unused",
    };

    let env;
    if (isWin) {
      const tmp = join(dir, "tmp");
      const appData = join(dir, "AppData", "Roaming");
      const localAppData = join(dir, "AppData", "Local");
      await mkdir(tmp, { recursive: true });
      await mkdir(appData, { recursive: true });
      await mkdir(localAppData, { recursive: true });
      env = {
        ...sharedEnv,
        USERPROFILE: dir,
        ...(/^[A-Za-z]:/.test(dir)
          ? { HOMEDRIVE: dir.slice(0, 2), HOMEPATH: dir.slice(2) }
          : {}),
        APPDATA: appData,
        LOCALAPPDATA: localAppData,
        TEMP: tmp,
        TMP: tmp,
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        COMSPEC:
          process.env.ComSpec ||
          process.env.COMSPEC ||
          join(system32, "cmd.exe"),
        PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
        PATH: [dir, system32].join(delimiter),
      };
    } else {
      env = { ...sharedEnv, PATH: dir };
    }

    const daemon = spawn(cli, ["--web", "--web-port", "0", "--no-open"], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(daemon);
    const daemonExit = once(daemon, "exit");

    let stdoutBuf = "";
    daemon.stderr.resume();

    let controlUrl;
    for await (const chunk of daemon.stdout.iterator({ destroyOnReturn: false })) {
      stdoutBuf += chunk;
      const match = stdoutBuf.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+(?=\s)/);
      if (match) {
        controlUrl = new URL(match[0]);
        break;
      }
    }
    daemon.stdout.resume();
    assert.ok(
      controlUrl,
      "daemon did not print control URL",
    );

    const baseUrl = controlUrl.origin;
    const ownerToken = controlUrl.searchParams.get("token");
    assert.ok(ownerToken, "expected owner token in control URL");

    // 1. Exchange one-time URL token into an HttpOnly SameSite=Strict owner session cookie.
    const exchangeRes = await fetch(controlUrl, { redirect: "manual" });
    assert.equal(exchangeRes.status, 302, "expected cookie exchange redirect");
    const setCookie = exchangeRes.headers.get("set-cookie") ?? "";
    const cookieMatch = setCookie.match(/aslan_ctl=([^;]+)/);
    assert.ok(cookieMatch, "expected aslan_ctl cookie");
    assert.ok(/HttpOnly/i.test(setCookie));
    assert.ok(/SameSite=Strict/i.test(setCookie));
    const ownerCookie = `aslan_ctl=${cookieMatch[1]}`;
    const ownerHeaders = { Cookie: ownerCookie };

    const chatsUrl = `${baseUrl}/api/control/chats`;

    async function ownerGetChats() {
      const res = await fetch(chatsUrl, { headers: ownerHeaders });
      const text = await res.text();
      assert.equal(
        res.status,
        200,
        `GET /api/control/chats expected 200, got ${res.status}: ${text}`,
      );
      const body = JSON.parse(text);
      assert.equal(body.ok, true, `GET /api/control/chats ok!==true: ${text}`);
      assert.ok(Array.isArray(body.chats), `expected chats array: ${text}`);
      assert.ok(Array.isArray(body.models), `expected models array: ${text}`);
      return body;
    }

    async function ownerPostChats(payload) {
      const res = await fetch(chatsUrl, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      assert.equal(
        res.status,
        200,
        `POST /api/control/chats (${payload.action}) expected 200, got ${res.status}: ${text}`,
      );
      const body = JSON.parse(text);
      assert.equal(
        body.ok,
        true,
        `POST /api/control/chats (${payload.action}) ok!==true: ${text}`,
      );
      return body;
    }

    async function pairChrome() {
      const linkRes = await fetch(`${baseUrl}/api/control/chrome-link`, {
        method: "POST",
        headers: ownerHeaders,
      });
      assert.equal(linkRes.status, 200, "mint chrome-link failed");
      const linkBody = await linkRes.json();
      assert.equal(linkBody.ok, true);
      const pairCode = new URL(linkBody.url).searchParams.get("token");
      assert.ok(pairCode?.startsWith("pair_"), "expected pair_ token");

      const pairRes = await fetch(`${baseUrl}/api/ext/pair`, {
        method: "POST",
        headers: { "X-Aslan-Token": pairCode },
      });
      assert.equal(pairRes.status, 200, "chrome pair exchange failed");
      const cred = await pairRes.json();
      assert.equal(cred.ok, true);
      assert.ok(cred.token?.startsWith("chrome_"), "expected chrome_ token");
      return cred;
    }

    async function connectChrome(token) {
      const client = new ChromeRpcClient(baseUrl, token);
      clients.push(client);
      const auth = await client.connect();
      assert.equal(auth?.ok, true, "expected auth.verify ok:true");
      return client;
    }

    // 2. Pair Chrome credentials and verify /api/control/chats auth boundaries.
    const credPrimary = await pairChrome();
    const credStaleHistory = await pairChrome();
    const credStaleSend = await pairChrome();

    assert.equal((await fetch(chatsUrl)).status, 401);
    assert.equal(
      (
        await fetch(chatsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create",
            providerId: MOCK_PROVIDER_ID,
            model: MOCK_MODEL_ID,
            title: "Unauth",
          }),
        })
      ).status,
      401,
    );
    assert.equal(
      (await fetch(chatsUrl, { headers: { "X-Aslan-Token": credPrimary.token } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(chatsUrl, {
          method: "POST",
          headers: {
            "X-Aslan-Token": credPrimary.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "create",
            providerId: MOCK_PROVIDER_ID,
            model: MOCK_MODEL_ID,
            title: "Chrome HTTP Denied",
          }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(chatsUrl, {
          headers: { "X-Aslan-Token": ownerToken, Origin: EXT_ORIGIN },
        })
      ).status,
      403,
    );

    // 3. Verify GET /api/control/chats contract on clean state.
    const initial = await ownerGetChats();
    assert.deepEqual(initial.chats, []);
    for (const m of initial.models) {
      assert.equal(typeof m.providerId, "string");
      assert.equal(typeof m.model, "string");
      assert.equal(typeof m.supportsFolder, "boolean");
    }
    const mockEntry = initial.models.find(
      (m) => m.providerId === MOCK_PROVIDER_ID && m.model === MOCK_MODEL_ID,
    );
    assert.ok(
      mockEntry,
      `expected ${MOCK_PROVIDER_ID}/${MOCK_MODEL_ID} in GET /api/control/chats models: ${JSON.stringify(initial.models)}`,
    );
    assert.equal(mockEntry.supportsFolder, false);

    // 4. Verify Chrome thread.create is denied even with an allowed model.
    const chromeBeforeCreate = await connectChrome(credPrimary.token);
    await assert.rejects(
      chromeBeforeCreate.call("thread.create", {
        providerId: MOCK_PROVIDER_ID,
        model: MOCK_MODEL_ID,
        title: "Chrome Direct Create",
        clientRequestId: "chrome-create-denied-1",
      }),
      (err) => {
        assert.ok(
          err instanceof RpcError,
          `expected JSON-RPC error for Chrome thread.create, got: ${err}`,
        );
        assert.ok(
          typeof err.code === "number" && err.code < 0,
          `expected negative RPC error code, got ${err.code}`,
        );
        assert.notEqual(err.code, RPC_UNAUTHORIZED);
        assert.notEqual(err.code, RPC_INVALID_PARAMS);
        return true;
      },
    );
    const listBeforeCreate = await chromeBeforeCreate.call("thread.list", {});
    assert.deepEqual(listBeforeCreate.threads, []);
    assert.deepEqual((await ownerGetChats()).chats, []);
    chromeBeforeCreate.close();

    // 5. Owner creates chat (auto-shares it with Chrome).
    const chatTitle = "Owner Managed Chrome Chat";
    const createdResp = await ownerPostChats({
      action: "create",
      providerId: MOCK_PROVIDER_ID,
      model: MOCK_MODEL_ID,
      title: chatTitle,
    });
    const afterCreate = await ownerGetChats();
    const returnedId =
      createdResp.chat?.id ?? createdResp.id ?? createdResp.threadId ?? null;
    const createdChat = afterCreate.chats.find((c) =>
      returnedId
        ? c.id === returnedId
        : c.title === chatTitle &&
          c.providerId === MOCK_PROVIDER_ID &&
          c.model === MOCK_MODEL_ID,
    );
    assert.ok(
      createdChat,
      `created chat missing from GET /api/control/chats: ${JSON.stringify(afterCreate.chats)}`,
    );
    assert.equal(typeof createdChat.id, "string");
    assert.ok(createdChat.id.length > 0);
    assert.equal(createdChat.title, chatTitle);
    assert.equal(createdChat.providerId, MOCK_PROVIDER_ID);
    assert.equal(createdChat.model, MOCK_MODEL_ID);
    assert.equal(createdChat.shared, true, "newly created chat must be auto-shared");
    const chatId = createdChat.id;

    // 6. Paired Chrome lists the shared chat, reads/subscribes, and sends a message.
    const staleListClient = await connectChrome(credPrimary.token);
    const listedShared = await staleListClient.call("thread.list", {});
    const listedRow = listedShared.threads.find((row) => threadIdOf(row) === chatId);
    assert.ok(
      listedRow,
      `Chrome thread.list missing shared chat ${chatId}: ${JSON.stringify(listedShared.threads)}`,
    );
    assert.equal(listedRow.providerId, MOCK_PROVIDER_ID);
    assert.equal(listedRow.model, MOCK_MODEL_ID);
    assert.equal(listedRow.title, chatTitle);

    const subInitial = await staleListClient.call("thread.subscribe", {
      threadId: chatId,
      afterSeq: 0,
    });
    assert.equal(subInitial.subscribed, true);
    assert.ok(Array.isArray(subInitial.events));

    // A saved watcher must not keep sending to a chat after the owner unshares it.
    async function extension(path, body, expected = 200) {
      const res = await fetch(baseUrl + "/api/ext/" + path, {
        method: body ? "POST" : "GET",
        headers: { "X-Aslan-Token": credPrimary.token, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      assert.equal(res.status, expected, path);
      return res.json();
    }
    const watcher = {
      id: "watcher", matches: ["https://example.com/*"], code: "void 0",
      threadId: chatId, enabled: true, autoSend: false,
    };
    const localOnly = { ...watcher, id: "local", threadId: "", targetKind: "aslan" };
    await extension("scripts", localOnly);
    await extension("scripts/toggle", {id: "local", enabled: true});
    await extension("scripts/toggle", {id: "local", autoSend: true}, 403);
    await extension("notify", {scriptId: "local", event: "update"}, 403);
    await extension("scripts", watcher);
    const notification = { scriptId: watcher.id, event: "update", payload: { note: "Draft" } };
    const pending = (await extension("notify", notification)).eventRecord;
    assert.ok((await extension("events")).events.some(e => e.id === pending.id));

    const firstPrompt = "Ping from Chrome before revoke";
    const turn1 = await sendTurnAndWait(
      staleListClient,
      chatId,
      firstPrompt,
      "chrome-turn-1",
    );
    assert.equal(turn1.event.type, "turn.completed");
    assert.equal(turn1.event.payload?.text, `mock-reply[1]: ${firstPrompt}`);
    assert.equal(mockRequests.length, 1);

    const history1 = await staleListClient.call("thread.subscribe", {
      threadId: chatId,
      afterSeq: 0,
    });
    assert.ok(
      history1.events.some(
        (ev) =>
          ev.type === "turn.completed" &&
          ev.payload?.text === `mock-reply[1]: ${firstPrompt}`,
      ),
      `expected completed reply in thread history: ${JSON.stringify(history1.events)}`,
    );

    // Prepare additional live pre-revoke Chrome connections so list, history, and send
    // are each verified independently on already-authenticated stale sockets.
    const staleHistoryClient = await connectChrome(credStaleHistory.token);
    assert.equal(
      (
        await staleHistoryClient.call("thread.subscribe", {
          threadId: chatId,
          afterSeq: 0,
        })
      ).subscribed,
      true,
    );
    const staleSendClient = await connectChrome(credStaleSend.token);
    assert.equal(
      (
        await staleSendClient.call("thread.subscribe", {
          threadId: chatId,
          afterSeq: 0,
        })
      ).subscribed,
      true,
    );

    // 7. Owner revokes the chat; verify control state and denial on stale & fresh WS.
    await ownerPostChats({ action: "revoke", id: chatId });
    const afterRevoke = await ownerGetChats();
    const revokedChat = afterRevoke.chats.find((c) => c.id === chatId);
    assert.ok(revokedChat, "revoked chat should remain visible to owner");
    assert.equal(revokedChat.shared, false, "revoked chat must have shared: false");

    const assertStaleBlocked = (err) => {
      assert.ok(
        !/timed out/i.test(String(err?.message ?? err)),
        `stale WS call timed out instead of being rejected or closed: ${err}`,
      );
      return true;
    };

    // 7a. Stale connection (opened before revoke): list cannot expose chat; history & send blocked.
    try {
      const staleListRes = await staleListClient.call("thread.list", {});
      assert.ok(
        !staleListRes.threads.some((row) => threadIdOf(row) === chatId),
        `stale WS thread.list still returned revoked chat ${chatId}`,
      );
    } catch (err) {
      assertStaleBlocked(err);
    }
    await assert.rejects(
      staleHistoryClient.call("thread.subscribe", { threadId: chatId, afterSeq: 0 }),
      assertStaleBlocked,
    );
    await assert.rejects(
      staleSendClient.call("turn.start", {
        threadId: chatId,
        content: "Stale connection must be blocked",
        clientRequestId: "chrome-stale-blocked-1",
      }),
      assertStaleBlocked,
    );
    staleListClient.close();
    staleHistoryClient.close();
    staleSendClient.close();

    // 7b. Fresh connection (opened after revoke): list omits chat; history, send & cancel denied.
    const freshAfterRevoke = await connectChrome(credPrimary.token);
    const listAfterRevoke = await freshAfterRevoke.call("thread.list", {});
    assert.ok(
      !listAfterRevoke.threads.some((row) => threadIdOf(row) === chatId),
      `fresh WS thread.list still returned revoked chat ${chatId}`,
    );

    const assertThreadDenied = (err) => {
      assert.ok(
        err instanceof RpcError,
        `expected RpcError for revoked thread access, got: ${err}`,
      );
      assert.ok(
        [RPC_FORBIDDEN, RPC_THREAD_NOT_ALLOWED, RPC_THREAD_NOT_FOUND].includes(err.code),
        `unexpected denial error code ${err.code}: ${err.message}`,
      );
      return true;
    };

    await assert.rejects(
      freshAfterRevoke.call("thread.subscribe", { threadId: chatId, afterSeq: 0 }),
      assertThreadDenied,
    );
    await assert.rejects(
      freshAfterRevoke.call("turn.start", {
        threadId: chatId,
        content: "Fresh connection must be blocked",
        clientRequestId: "chrome-revoked-blocked-1",
      }),
      assertThreadDenied,
    );
    await assert.rejects(
      freshAfterRevoke.call("turn.cancel", {
        threadId: chatId,
        turnId: turn1.turnId,
      }),
      assertThreadDenied,
    );
    assert.equal(
      mockRequests.length,
      1,
      "revoked send attempts must never reach the model provider",
    );
    await extension("scripts", watcher, 403);
    await extension("scripts/toggle", {id: watcher.id, autoSend: true}, 403);
    await extension("notify", notification, 403);
    await extension("events/approve", {id: pending.id}, 403);
    // Changing a watcher’s destination must never reroute an older approval.
    await extension("scripts", { ...watcher, threadId: "", targetKind: "aslan" });
    await extension("events/approve", {id: pending.id}, 403);
    assert.ok(!(await extension("events")).events.some(e => e.id === pending.id));
    await extension("scripts/toggle", {id: watcher.id, enabled: false});
    freshAfterRevoke.close();

    // 8. Owner re-shares the chat; verify Chrome regains list, history, and send with context.
    await ownerPostChats({ action: "share", id: chatId });
    const afterReshare = await ownerGetChats();
    const resharedChat = afterReshare.chats.find((c) => c.id === chatId);
    assert.ok(resharedChat, "re-shared chat missing from GET /api/control/chats");
    assert.equal(resharedChat.shared, true, "re-shared chat must have shared: true");

    const afterReshareClient = await connectChrome(credPrimary.token);
    const listAfterReshare = await afterReshareClient.call("thread.list", {});
    assert.ok(
      listAfterReshare.threads.some((row) => threadIdOf(row) === chatId),
      `re-shared chat ${chatId} missing from Chrome thread.list`,
    );

    const historyAfterReshare = await afterReshareClient.call("thread.subscribe", {
      threadId: chatId,
      afterSeq: 0,
    });
    assert.equal(historyAfterReshare.subscribed, true);
    assert.ok(
      historyAfterReshare.events.some(
        (ev) =>
          ev.type === "turn.completed" &&
          ev.payload?.text === `mock-reply[1]: ${firstPrompt}`,
      ),
      "re-shared chat history should preserve prior turn events",
    );

    const secondPrompt = "Follow-up after re-share";
    const turn2 = await sendTurnAndWait(
      afterReshareClient,
      chatId,
      secondPrompt,
      "chrome-turn-2",
    );
    assert.equal(turn2.event.type, "turn.completed");
    assert.equal(turn2.event.payload?.text, `mock-reply[2]: ${secondPrompt}`);
    assert.equal(mockRequests.length, 2);
    assert.ok(
      mockRequests[1].messages.some(
        (m) => m.role === "assistant" && String(m.content).includes(`mock-reply[1]: ${firstPrompt}`),
      ),
      `expected prior history in second provider call: ${JSON.stringify(mockRequests[1].messages)}`,
    );

    // Chrome thread.create remains denied even after re-share.
    await assert.rejects(
      afterReshareClient.call("thread.create", {
        providerId: MOCK_PROVIDER_ID,
        model: MOCK_MODEL_ID,
        title: "Still Denied",
        clientRequestId: "chrome-create-denied-2",
      }),
      (err) => err instanceof RpcError && err.code < 0,
    );
    afterReshareClient.close();

    // 9. Clean daemon shutdown.
    if (isWin) {
      await stopChild(daemon);
    } else {
      daemon.kill("SIGTERM");
      await daemonExit;
    }
    await assert.rejects(fetch(baseUrl));
  },
);
