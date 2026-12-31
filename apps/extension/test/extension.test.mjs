import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { approveScript, approvedScripts, createReviewQueue } from "../lib/script-review.js";
import { AslanRpcClient, AslanRpcError, toAslanWsUrl } from "../lib/aslan-ws.js";
import {
  CHROME_TOKEN_PREFIX,
  DEFAULT_BASE_URL,
  LOCAL_PIPE_PORT_NAME,
  PAIR_TOKEN_PREFIX,
  buildMainWorldPipeBridgeCode,
  buildUserScriptCode,
  isChromeToken,
  isLoopbackHost,
  isPairToken,
  isRestrictedTabUrl,
  normalizeBaseUrl,
  parseConnectionInput,
  parseMatchPatterns,
  parseScriptDirectives,
  prepareTabScriptCode,
  redactTokenText,
  validateLoopbackWsUrl,
  validateManualPairingInput,
} from "../lib/shim.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "..");

test("manifest.json has valid MV3 structure, permissions, and existing assets", () => {
  const manifestPath = path.join(EXT_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "Aslan");
  assert.equal(manifest.version, "0.1.4");
  assert.ok(manifest.description && manifest.description.length > 10);

  for (const perm of ["nativeMessaging", "userScripts", "tabCapture", "offscreen", "storage", "alarms", "activeTab", "scripting", "notifications"]) {
    assert.ok(manifest.permissions.includes(perm), `missing permission: ${perm}`);
  }
  assert.deepEqual(manifest.optional_permissions, ["tabs"]);
  assert.ok(!manifest.permissions.includes("tabs"));
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*"]);
  assert.ok(!manifest.host_permissions.includes("https://*/*"));
  for (const host of ["http://127.0.0.1/*", "http://localhost/*"]) {
    assert.ok(manifest.host_permissions.includes(host), `missing host_permission: ${host}`);
  }

  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.background.type, "module");
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.equal(manifest.action.default_title, "Aslan");

  for (const rel of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    "offscreen.html",
    "offscreen.js",
    "pcm-worklet.js",
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ]) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, rel)), `missing manifest asset: ${rel}`);
  }
});

test("PNG icons are valid PNGs with exact expected dimensions", () => {
  const expected = [
    ["icons/icon16.png", 16],
    ["icons/icon48.png", 48],
    ["icons/icon128.png", 128],
  ];
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  for (const [rel, size] of expected) {
    const buf = fs.readFileSync(path.join(EXT_DIR, rel));
    assert.ok(buf.length > 33, `${rel} too small`);
    assert.ok(buf.subarray(0, 8).equals(pngSig), `${rel} missing PNG signature`);
    assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `${rel} missing IHDR`);
    assert.equal(buf.readUInt32BE(16), size, `${rel} width mismatch`);
    assert.equal(buf.readUInt32BE(20), size, `${rel} height mismatch`);
  }
});

test("all extension files pass `node --check`, stay generic, have zero innerHTML, and zero /api/ext/threads calls", () => {
  const jsFiles = [
    "lib/shim.js",
    "lib/aslan-ws.js",
    "lib/script-review.js",
    "review.js",
    "background.js",
    "popup.js",
    "offscreen.js",
    "pcm-worklet.js",
  ];
  for (const rel of jsFiles) {
    const full = path.join(EXT_DIR, rel);
    execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });

    const source = fs.readFileSync(full, "utf8");
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(source), false, `${rel} must not use innerHTML`);
    assert.equal(/\bconsole\.(log|info|debug|warn|error)\b/.test(source), false, `${rel} must not log tokens or debug output to console`);
    assert.equal(
      /\b(watermelon|google\s*meet|meet\.google\.com|slack\.com|t3)\b/i.test(source),
      false,
      `${rel} must stay 100% generic (no site- or host-specific mentions)`,
    );
    assert.equal(
      /\/api\/ext\/threads\b/.test(source),
      false,
      `${rel} must not reference removed /api/ext/threads* HTTP endpoints`,
    );
  }

  for (const rel of ["popup.html", "popup.css", "review.html", "review.css", "README.md", "manifest.json"]) {
    const source = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
    assert.equal(
      /\b(watermelon|google\s*meet|meet\.google\.com|slack\.com|t3)\b/i.test(source),
      false,
      `${rel} must stay 100% generic`,
    );
    assert.equal(
      /\/api\/ext\/threads\b/.test(source),
      false,
      `${rel} must not reference removed /api/ext/threads* HTTP endpoints`,
    );
  }
});

test("validateLoopbackWsUrl allows only loopback ws/wss URLs", () => {
  assert.deepEqual(validateLoopbackWsUrl("ws://127.0.0.1:8765"), {
    ok: true,
    url: "ws://127.0.0.1:8765/",
  });
  assert.deepEqual(validateLoopbackWsUrl("ws://localhost:9000/audio?rate=16000"), {
    ok: true,
    url: "ws://localhost:9000/audio?rate=16000",
  });
  assert.deepEqual(validateLoopbackWsUrl("wss://[::1]:8443/pipe"), {
    ok: true,
    url: "wss://[::1]:8443/pipe",
  });
  assert.equal(validateLoopbackWsUrl("ws://example.com:8765").ok, false);
  assert.equal(validateLoopbackWsUrl("ws://192.168.1.10:8765").ok, false);
  assert.equal(validateLoopbackWsUrl("http://127.0.0.1:8765").ok, false);
  assert.equal(validateLoopbackWsUrl("").ok, false);
});

test("parseScriptDirectives parses @runAt, @allFrames, and @openTabs in any order", () => {
  assert.deepEqual(parseScriptDirectives("console.log('hi');"), {
    runAt: "document_idle",
    allFrames: false,
    openTabs: false,
  });

  assert.deepEqual(
    parseScriptDirectives(
      "// @allFrames true\n// @runAt document_start\n// @openTabs true\n(() => {})();",
    ),
    {
      runAt: "document_start",
      allFrames: true,
      openTabs: true,
    },
  );

  assert.deepEqual(
    parseScriptDirectives("// generic comment\n// @runAt document_end\nconst x = 1;\n// @runAt document_start"),
    {
      runAt: "document_end",
      allFrames: false,
      openTabs: false,
    },
  );

  assert.deepEqual(parseScriptDirectives("// @runAt invalid_value\n"), {
    runAt: "document_idle",
    allFrames: false,
    openTabs: false,
  });
});

test("parseConnectionInput and token helpers accept ONLY loopback + pair_ tokens and reject old control tokens", () => {
  assert.equal(PAIR_TOKEN_PREFIX, "pair_");
  assert.equal(CHROME_TOKEN_PREFIX, "chrome_");
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("example.com"), false);
  assert.equal(isLoopbackHost("127.0.0.1.evil.com"), false);

  assert.equal(isPairToken("pair_abc123"), true);
  assert.equal(isPairToken("pair_"), false);
  assert.equal(isPairToken("chrome_abc123"), false);
  assert.equal(isPairToken("0123456789abcdef0123456789abcdef"), false);
  assert.equal(isPairToken("pair_bad?extra=1"), false);

  assert.equal(isChromeToken("chrome_abc123"), true);
  assert.equal(isChromeToken("chrome_"), false);
  assert.equal(isChromeToken("pair_abc123"), false);
  assert.equal(isChromeToken("0123456789abcdef0123456789abcdef"), false);

  assert.deepEqual(parseConnectionInput("http://127.0.0.1:4311/?token=pair_secret_123"), {
    ok: true,
    baseUrl: "http://127.0.0.1:4311",
    token: "pair_secret_123",
  });

  assert.deepEqual(parseConnectionInput("  https://localhost:8443/dashboard?foo=1&token=pair_abc_xyz  "), {
    ok: true,
    baseUrl: "https://localhost:8443",
    token: "pair_abc_xyz",
  });

  assert.deepEqual(parseConnectionInput("http://[::1]:4311/?token=pair_v6_tok"), {
    ok: true,
    baseUrl: "http://[::1]:4311",
    token: "pair_v6_tok",
  });

  assert.deepEqual(parseConnectionInput("127.0.0.1:4311/?token=pair_local_tok"), {
    ok: true,
    baseUrl: "http://127.0.0.1:4311",
    token: "pair_local_tok",
  });

  assert.deepEqual(parseConnectionInput("pair_bare_token_value"), {
    ok: true,
    baseUrl: DEFAULT_BASE_URL,
    token: "pair_bare_token_value",
  });

  assert.deepEqual(parseConnectionInput("token=pair_from_fragment"), {
    ok: true,
    baseUrl: DEFAULT_BASE_URL,
    token: "pair_from_fragment",
  });

  // Reject old unprefixed control panel links/tokens with actionable Copy Chrome link guidance
  const oldPanelUrl = parseConnectionInput("http://127.0.0.1:4311/?token=0123456789abcdef0123456789abcdef");
  assert.equal(oldPanelUrl.ok, false);
  assert.match(oldPanelUrl.error, /Copy Chrome link/i);
  assert.equal(oldPanelUrl.error.includes("0123456789abcdef"), false);

  const oldBareTok = parseConnectionInput("0123456789abcdef0123456789abcdef");
  assert.equal(oldBareTok.ok, false);
  assert.match(oldBareTok.error, /Copy Chrome link/i);

  // Reject already-scoped chrome_ tokens in manual Connect
  const chromeUrl = parseConnectionInput("http://127.0.0.1:4311/?token=chrome_already_scoped");
  assert.equal(chromeUrl.ok, false);
  assert.match(chromeUrl.error, /pair_/i);
  assert.equal(chromeUrl.error.includes("chrome_already_scoped"), false);

  // Reject missing token or empty pair_ prefix
  assert.equal(parseConnectionInput("http://127.0.0.1:4311/").ok, false);
  assert.equal(parseConnectionInput("http://127.0.0.1:4311/?token=pair_").ok, false);

  // Reject non-loopback hosts and embedded credentials
  assert.equal(parseConnectionInput("http://example.com:4311/?token=pair_abc123").ok, false);
  assert.equal(parseConnectionInput("https://192.168.1.5:4311/?token=pair_abc123").ok, false);
  assert.equal(parseConnectionInput("example.com:4311/?token=pair_abc123").ok, false);
  assert.equal(parseConnectionInput("http://127.0.0.1.evil.com:4311/?token=pair_abc123").ok, false);
  assert.equal(parseConnectionInput("http://user:pass@127.0.0.1:4311/?token=pair_abc123").ok, false);
  assert.equal(validateManualPairingInput("http://evil.example:4311", "pair_abc123").ok, false);
  assert.equal(validateManualPairingInput("http://127.0.0.1:4311", "old_control_token").ok, false);

  assert.equal(parseConnectionInput("").ok, false);
  assert.equal(parseConnectionInput("   ").ok, false);
  assert.equal(parseConnectionInput("javascript:alert(1)").ok, false);
  assert.equal(normalizeBaseUrl("http://127.0.0.1:4311/api/"), "http://127.0.0.1:4311");
  assert.throws(() => normalizeBaseUrl("https://example.com:4311"), /loopback/i);
  assert.throws(() => normalizeBaseUrl("http://user:pass@127.0.0.1:4311"), /credentials/i);

  assert.equal(
    redactTokenText("failed pair_secret123 and chrome_secret456 at ?token=rawtok"),
    "failed [redacted] and [redacted] at ?token=[redacted]",
  );
});

test("parseMatchPatterns splits, trims, and deduplicates patterns", () => {
  assert.deepEqual(
    parseMatchPatterns("https://a.example/*, https://b.example/*\nhttps://a.example/*\n  "),
    ["https://a.example/*", "https://b.example/*"],
  );
});

function createMockSessionStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(String(k));
    },
    _store: store,
  };
}

test("buildUserScriptCode injects generic aslan.scriptId, aslan.notify, and aslan.buffer", async () => {
  const sentMessages = [];
  const sessionStorage = createMockSessionStorage();

  const code = buildUserScriptCode({
    id: "scr_alpha",
    name: "Generic Watcher",
    code: `
      aslan.buffer.push({ n: 1 }, 3);
      aslan.buffer.push({ n: 2 }, 3);
      aslan.buffer.push({ n: 3 }, 3);
      aslan.buffer.push({ n: 4 }, 3);
      const snapshot = aslan.buffer.get(2);
      const all = aslan.buffer.get();
      aslan.notify("batch_ready", { snapshot, all, id: aslan.scriptId });
      // trailing comment must not break wrapper IIFE`,
  });

  const sandbox = {
    location: { href: "https://example.org/docs" },
    document: { title: "Example Docs" },
    sessionStorage,
    chrome: {
      runtime: {
        sendMessage(msg) {
          sentMessages.push(msg);
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;

  const script = new vm.Script(code, { filename: "user-script-alpha.js" });
  script.runInNewContext(sandbox);

  assert.equal(sentMessages.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[0])), {
    __aslan: true,
    kind: "notify",
    scriptId: "scr_alpha",
    event: "batch_ready",
    url: "https://example.org/docs",
    title: "Example Docs",
    payload: {
      snapshot: [{ n: 3 }, { n: 4 }],
      all: [{ n: 2 }, { n: 3 }, { n: 4 }],
      id: "scr_alpha",
    },
  });

  // Buffer persists per scriptId in sessionStorage and clears cleanly.
  assert.ok(sessionStorage._store.has("__aslan_buf_v1_scr_alpha"));
  sandbox.aslan.buffer.clear();
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.aslan.buffer.get())), []);
  assert.equal(sessionStorage._store.has("__aslan_buf_v1_scr_alpha"), false);
});

test("buildUserScriptCode isolates scriptId and buffer across multiple scripts on the same page", () => {
  const sentMessages = [];
  const sessionStorage = createMockSessionStorage();
  const callbacks = [];

  const sandbox = {
    location: { href: "https://example.org/app" },
    document: { title: "App" },
    sessionStorage,
    registerCallback(fn) {
      callbacks.push(fn);
    },
    chrome: {
      runtime: {
        sendMessage(msg) {
          sentMessages.push(msg);
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const codeA = buildUserScriptCode({
    id: "script-one",
    code: `
      aslan.buffer.push("from-one");
      registerCallback(() => aslan.notify("tick", { sid: aslan.scriptId, buf: aslan.buffer.get() }));
    `,
  });

  const codeB = buildUserScriptCode({
    id: "script-two",
    code: `
      aslan.buffer.push("from-two");
      registerCallback(() => aslan.notify("tick", { sid: aslan.scriptId, buf: aslan.buffer.get() }));
    `,
  });

  new vm.Script(codeA).runInContext(ctx);
  new vm.Script(codeB).runInContext(ctx);

  // Fire both deferred callbacks AFTER script-two ran and updated globalThis.aslan.
  callbacks[0]();
  callbacks[1]();

  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].scriptId, "script-one");
  assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[0].payload)), {
    sid: "script-one",
    buf: ["from-one"],
  });
  assert.equal(sentMessages[1].scriptId, "script-two");
  assert.deepEqual(JSON.parse(JSON.stringify(sentMessages[1].payload)), {
    sid: "script-two",
    buf: ["from-two"],
  });
});

test("localPipe works directly in USER_SCRIPT world via runtime port and sendMessage", async () => {
  const sentRpc = [];
  const portListeners = [];
  let connectedPortName = null;

  const code = buildUserScriptCode({
    id: "pipe-user-script",
    world: "USER_SCRIPT",
    code: `
      const received = [];
      const unsub = localPipe.onMessage((data, meta) => {
        received.push({ data, meta });
      });
      globalThis.__test = {
        received,
        unsub,
        send: (d) => localPipe.send(d),
        status: () => localPipe.status(),
      };
    `,
  });

  const sandbox = {
    location: { href: "https://example.org/call" },
    document: { title: "Call" },
    sessionStorage: createMockSessionStorage(),
    chrome: {
      runtime: {
        connect({ name }) {
          connectedPortName = name;
          return {
            onMessage: { addListener: (fn) => portListeners.push(fn) },
            onDisconnect: { addListener: () => {} },
          };
        },
        sendMessage(msg) {
          sentRpc.push(msg);
          if (msg.kind === "localPipe:status") {
            return Promise.resolve({ ok: true, active: true, wsUrl: "ws://127.0.0.1:8765/" });
          }
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  new vm.Script(code).runInNewContext(sandbox);

  assert.equal(connectedPortName, LOCAL_PIPE_PORT_NAME);
  portListeners[0]({
    kind: "localPipe:message",
    data: { type: "transcript", text: "hello world", final: true },
    meta: { encoding: "json" },
  });
  assert.equal(sandbox.__test.received.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.__test.received[0].data)), {
    type: "transcript",
    text: "hello world",
    final: true,
  });

  const sendRes = await sandbox.__test.send({ type: "speaker", name: "Alice" });
  assert.equal(sendRes.ok, true);
  const statusRes = await sandbox.__test.status();
  assert.equal(statusRes.active, true);
  assert.equal(sentRpc.length, 2);
  assert.equal(sentRpc[0].kind, "localPipe:send");
  assert.equal(sentRpc[1].kind, "localPipe:status");

  sandbox.__test.unsub();
  portListeners[0]({ kind: "localPipe:message", data: { type: "ignored" } });
  assert.equal(sandbox.__test.received.length, 1);
});

test("localPipe works in MAIN world through buildMainWorldPipeBridgeCode without polluting window", async () => {
  const domListeners = new Map();
  const sharedWindow = {
    addEventListener(type, fn) {
      if (!domListeners.has(type)) domListeners.set(type, new Set());
      domListeners.get(type).add(fn);
    },
    dispatchEvent(ev) {
      for (const fn of domListeners.get(ev.type) || []) fn(ev);
    },
  };
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const portListeners = [];
  const rpcReceived = [];

  // 1. Run the USER_SCRIPT relay bridge in its isolated world sharing `window` events
  const bridgeSandbox = {
    window: sharedWindow,
    CustomEvent: FakeCustomEvent,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        connect() {
          return {
            onMessage: { addListener: (fn) => portListeners.push(fn) },
            onDisconnect: { addListener: () => {} },
          };
        },
        sendMessage(msg) {
          rpcReceived.push(msg);
          return Promise.resolve({ ok: true, echoed: msg.data });
        },
      },
    },
  };
  bridgeSandbox.globalThis = bridgeSandbox;
  new vm.Script(buildMainWorldPipeBridgeCode()).runInNewContext(bridgeSandbox);

  // 2. Run the MAIN-world user script (no chrome.runtime available!)
  const mainSandbox = {
    window: sharedWindow,
    CustomEvent: FakeCustomEvent,
    setTimeout,
    clearTimeout,
    location: { href: "https://example.org/app" },
    document: { title: "App" },
    sessionStorage: createMockSessionStorage(),
  };
  mainSandbox.globalThis = mainSandbox;

  const mainCode = buildUserScriptCode({
    id: "main-mic-script",
    world: "MAIN",
    code: `
      const got = [];
      localPipe.onMessage((data) => got.push(data));
      globalThis.__mainTest = { got, send: (d) => localPipe.send(d) };
    `,
  });
  new vm.Script(mainCode).runInNewContext(mainSandbox);

  // MAIN world must NOT leak `aslan` or `localPipe` onto globalThis/window.
  assert.equal(mainSandbox.aslan, undefined);
  assert.equal(mainSandbox.localPipe, undefined);

  // Simulate binary audio arriving from offscreen -> background -> bridge port -> MAIN world
  portListeners[0]({
    kind: "localPipe:message",
    data: { type: "binary", dataBase64: "AAAA", byteLength: 3 },
    meta: { encoding: "binary" },
  });
  assert.equal(mainSandbox.__mainTest.got.length, 1);
  assert.equal(mainSandbox.__mainTest.got[0].dataBase64, "AAAA");

  // MAIN world sends back up via bridge
  const res = await mainSandbox.__mainTest.send({ type: "ready" });
  assert.equal(res.ok, true);
  assert.equal(rpcReceived.length, 1);
  assert.equal(rpcReceived[0].kind, "localPipe:send");
});

// --- Standard Aslan JSON-RPC 2.0 WebSocket Client (`lib/aslan-ws.js`) ---

function createMockWebSocketFactory(onServerMessage) {
  const instances = [];

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      this.sentFrames = [];
      this._listeners = new Map();
      instances.push(this);

      queueMicrotask(() => {
        if (this.readyState !== MockWebSocket.CONNECTING) return;
        this.readyState = MockWebSocket.OPEN;
        this._dispatch("open", {});
      });
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }

    _dispatch(type, ev) {
      for (const fn of this._listeners.get(type) || []) {
        fn(ev);
      }
      const prop = this[`on${type}`];
      if (typeof prop === "function") prop(ev);
    }

    send(raw) {
      const msg = JSON.parse(raw);
      this.sentFrames.push(msg);
      queueMicrotask(() => {
        onServerMessage(this, msg);
      });
    }

    serverPush(obj) {
      if (this.readyState !== MockWebSocket.OPEN) return;
      this._dispatch("message", { data: JSON.stringify(obj) });
    }

    close(code = 1000, reason = "") {
      if (this.readyState === MockWebSocket.CLOSED) return;
      this.readyState = MockWebSocket.CLOSED;
      this._dispatch("close", { code, reason });
    }
  }

  return { MockWebSocket, instances };
}

test("toAslanWsUrl converts http/https base URLs to /aslan/ws", () => {
  assert.equal(toAslanWsUrl("http://127.0.0.1:4311"), "ws://127.0.0.1:4311/aslan/ws");
  assert.equal(toAslanWsUrl("https://localhost:8443/extra"), "wss://localhost:8443/aslan/ws");
});

test("AslanRpcClient performs auth.verify, thread.list, thread.create, and turn.start with streaming turn.event notifications", async () => {
  const createdThreads = [];

  const { MockWebSocket, instances } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      assert.equal(msg.id, "auth_1");
      assert.equal(msg.params.token, "secret_tok");
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          ok: true,
          connectionId: "local-browser-companion",
          bridgeName: "Dev Bridge",
          pid: 4242,
          providers: [
            {
              id: "codex",
              driver: "codex",
              displayName: "Codex",
              models: [{ id: "gpt-5.4", label: "GPT 5.4" }],
            },
          ],
        },
      });
      return;
    }

    if (msg.method === "bridge.providers") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          providers: [
            {
              id: "codex",
              driver: "codex",
              displayName: "Codex",
              models: [{ id: "gpt-5.4", label: "GPT 5.4" }],
            },
          ],
        },
      });
      return;
    }

    if (msg.method === "thread.create") {
      const tid = `thr_${createdThreads.length + 1}`;
      const record = {
        id: tid,
        threadId: tid,
        providerId: msg.params.providerId,
        model: msg.params.model,
        title: msg.params.title,
        source: "aslan",
        updatedAt: Date.now(),
      };
      createdThreads.push(record);
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          threadId: tid,
          providerId: record.providerId,
          model: record.model,
          title: record.title,
        },
      });
      return;
    }

    if (msg.method === "thread.list") {
      assert.equal(msg.params.includeExisting, true);
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          threads: [
            ...createdThreads,
            {
              id: "ext_1",
              threadId: "ext_1",
              providerId: "local-agent",
              model: "model-a",
              title: "Exposed thread",
              source: "existing",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          ],
        },
      });
      return;
    }

    if (msg.method === "turn.start") {
      const turnId = "turn_abc";
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { turnId, status: "running" },
      });
      ws.serverPush({
        jsonrpc: "2.0",
        method: "turn.event",
        params: {
          threadId: msg.params.threadId,
          turnId,
          seq: 1,
          type: "turn.started",
          ts: Date.now(),
          payload: { prompt: msg.params.content },
        },
      });
      ws.serverPush({
        jsonrpc: "2.0",
        method: "turn.event",
        params: {
          threadId: msg.params.threadId,
          turnId,
          seq: 2,
          type: "text.delta",
          ts: Date.now(),
          payload: { delta: "Hello " },
        },
      });
      ws.serverPush({
        jsonrpc: "2.0",
        method: "turn.event",
        params: {
          threadId: msg.params.threadId,
          turnId,
          seq: 3,
          type: "text.delta",
          ts: Date.now(),
          payload: { delta: "world!" },
        },
      });
      ws.serverPush({
        jsonrpc: "2.0",
        method: "turn.event",
        params: {
          threadId: msg.params.threadId,
          turnId,
          seq: 4,
          type: "turn.completed",
          ts: Date.now(),
          payload: { text: "Hello world!" },
        },
      });
    }
  });

  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "secret_tok",
    WebSocketImpl: MockWebSocket,
    reconnect: false,
  });

  const notifications = [];
  const unsubscribe = client.onNotification((n) => notifications.push(n));

  assert.equal(client.isConnected(), false);
  const auth = await client.connect();
  assert.equal(client.isConnected(), true);
  assert.equal(instances[0].url, "ws://127.0.0.1:4311/aslan/ws");
  assert.equal(auth.ok, true);
  assert.equal(auth.connectionId, "local-browser-companion");
  assert.equal(auth.providers[0].id, "codex");

  const providersRes = await client.call("bridge.providers", {});
  assert.equal(providersRes.providers.length, 1);

  const created = await client.call("thread.create", {
    clientRequestId: "req_create_1",
    providerId: "codex",
    model: "gpt-5.4",
    title: "Page summary",
  });
  assert.equal(created.threadId, "thr_1");

  const listRes = await client.call("thread.list", { includeExisting: true });
  assert.equal(listRes.threads.length, 2);
  assert.equal(listRes.threads[0].source, "aslan");
  assert.equal(listRes.threads[1].source, "existing");

  const turnRes = await client.call("turn.start", {
    threadId: created.threadId,
    clientRequestId: "req_turn_1",
    content: "Summarize this page",
  });
  assert.equal(turnRes.turnId, "turn_abc");
  assert.equal(turnRes.status, "running");

  // Flush microtasks so all turn.event frames arrive.
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(notifications.length, 4);
  assert.deepEqual(
    notifications.map((n) => n.params.type),
    ["turn.started", "text.delta", "text.delta", "turn.completed"],
  );
  const streamedText = notifications
    .filter((n) => n.params.type === "text.delta")
    .map((n) => n.params.payload.delta)
    .join("");
  assert.equal(streamedText, "Hello world!");

  unsubscribe();
  client.close();
  assert.equal(client.isConnected(), false);
});

test("AslanRpcClient propagates JSON-RPC auth and policy-kernel errors cleanly", async () => {
  const { MockWebSocket } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      if (msg.params.token !== "valid_tok") {
        ws.serverPush({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32001, message: "invalid_local_token" },
        });
        return;
      }
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
      return;
    }

    if (msg.method === "turn.start") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32004, message: "policy_denied: thread_not_allowed" },
      });
    }
  });

  const badClient = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "wrong_tok",
    WebSocketImpl: MockWebSocket,
    reconnect: false,
  });
  await assert.rejects(
    () => badClient.connect(),
    (err) => err instanceof AslanRpcError && err.code === -32001 && /invalid_local_token/.test(err.message),
  );
  assert.equal(badClient.isConnected(), false);
  badClient.close();

  const okClient = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "valid_tok",
    WebSocketImpl: MockWebSocket,
    reconnect: false,
  });
  await okClient.connect();
  await assert.rejects(
    () =>
      okClient.call("turn.start", {
        threadId: "unexposed-thread",
        clientRequestId: "req_denied",
        content: "hi",
      }),
    (err) => err instanceof AslanRpcError && err.code === -32004 && /thread_not_allowed/.test(err.message),
  );
  okClient.close();
});

test("AslanRpcClient reconnects automatically after an unexpected socket close", async () => {
  const { MockWebSocket, instances } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
      return;
    }
    if (msg.method === "thread.list") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { threads: [] },
      });
    }
  });

  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "tok",
    WebSocketImpl: MockWebSocket,
    reconnect: true,
    reconnectBaseMs: 50,
    reconnectMaxMs: 100,
  });

  await client.connect();
  assert.equal(instances.length, 1);
  assert.equal(client.isConnected(), true);

  // Drop socket unexpectedly
  instances[0].close(1006, "dropped");
  assert.equal(client.isConnected(), false);

  // Wait for automatic reconnect
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(instances.length, 2);
  assert.equal(client.isConnected(), true);

  const res = await client.call("thread.list", { includeExisting: true });
  assert.deepEqual(res.threads, []);

  client.close();
});

test("AslanRpcClient sends configured tools in auth.verify and handles consumer.tool.call success and error paths", async () => {
  let receivedAuthParams = null;
  const toolResponses = [];

  const { MockWebSocket, instances } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      receivedAuthParams = msg.params;
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
      return;
    }
    if (msg.method === undefined && msg.id !== undefined) {
      toolResponses.push(msg);
    }
  });

  const advertisedTools = [
    {
      name: "browser_list_tabs",
      description: "List open browser tabs",
      access: "read",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "browser_run_script",
      description: "Run JS in a tab",
      access: "write",
      inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    },
  ];

  const toolCalls = [];
  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "tok_tools",
    tools: advertisedTools,
    onToolCall: async (name, args) => {
      toolCalls.push({ name, args });
      if (name === "browser_list_tabs") {
        return { ok: true, tabs: [{ tabId: 7, url: "https://example.org" }] };
      }
      if (name === "browser_run_script") {
        throw new Error("tab_crashed");
      }
      return { ok: false, error: `unknown_tool: ${name}` };
    },
    WebSocketImpl: MockWebSocket,
    reconnect: false,
  });

  await client.connect();
  assert.equal(receivedAuthParams.token, "tok_tools");
  assert.deepEqual(receivedAuthParams.tools, advertisedTools);

  const ws = instances[0];

  // 1. Standard Aslan bridge format (`params.tool` + `callId`)
  ws.serverPush({
    jsonrpc: "2.0",
    id: "call_1",
    method: "consumer.tool.call",
    params: {
      callId: "call_1",
      threadId: "thr_1",
      turnId: "turn_1",
      tool: "browser_list_tabs",
      arguments: { urlIncludes: "example" },
    },
  });

  // 2. Alternate `params.name` format + thrown error path
  ws.serverPush({
    jsonrpc: "2.0",
    id: "call_2",
    method: "consumer.tool.call",
    params: {
      name: "browser_run_script",
      arguments: { code: "return document.title" },
    },
  });

  // 3. Duplicate `callId` must return cached result without re-executing tool
  ws.serverPush({
    jsonrpc: "2.0",
    id: "call_1_dup",
    method: "consumer.tool.call",
    params: {
      callId: "call_1",
      tool: "browser_list_tabs",
      arguments: { urlIncludes: "example" },
    },
  });

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(toolCalls.length, 2);
  assert.deepEqual(toolCalls[0], {
    name: "browser_list_tabs",
    args: { urlIncludes: "example" },
  });
  assert.deepEqual(toolCalls[1], {
    name: "browser_run_script",
    args: { code: "return document.title" },
  });

  const byId = new Map(toolResponses.map((r) => [r.id, r]));
  assert.deepEqual(byId.get("call_1"), {
    jsonrpc: "2.0",
    id: "call_1",
    result: { ok: true, tabs: [{ tabId: 7, url: "https://example.org" }] },
  });
  assert.deepEqual(byId.get("call_2"), {
    jsonrpc: "2.0",
    id: "call_2",
    result: { ok: false, error: "tab_crashed" },
  });
  assert.deepEqual(byId.get("call_1_dup"), {
    jsonrpc: "2.0",
    id: "call_1_dup",
    result: { ok: true, tabs: [{ tabId: 7, url: "https://example.org" }] },
  });

  // Socket stays healthy and authenticated after a tool error
  assert.equal(client.isConnected(), true);
  client.close();
});

test("AslanRpcClient probeBeforeConnect skips WebSocket creation when fetchImpl fails with connection refused", async () => {
  const { MockWebSocket, instances } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
    }
  });

  let daemonOnline = false;
  const probeRequests = [];
  const fetchImpl = async (url, init) => {
    probeRequests.push({ url, method: init?.method, headers: init?.headers });
    if (!daemonOnline) {
      throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:4311");
    }
    return { ok: true, status: 200 };
  };

  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "probe_tok",
    WebSocketImpl: MockWebSocket,
    fetchImpl,
    reconnect: true,
    reconnectBaseMs: 50,
    reconnectMaxMs: 100,
  });

  await assert.rejects(() => client.connect(), /unreachable/i);
  assert.equal(probeRequests.length, 1);
  assert.equal(probeRequests[0].url, "http://127.0.0.1:4311/api/overview");
  assert.equal(probeRequests[0].method, "GET");
  assert.deepEqual(probeRequests[0].headers, { "X-Aslan-Token": "probe_tok" });
  assert.equal(instances.length, 0, "WebSocket constructor must NOT be invoked while daemon is offline");
  assert.equal(client.isConnected(), false);

  // Bring daemon back online and let backoff reconnect succeed
  daemonOnline = true;
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(probeRequests.length >= 2);
  assert.equal(instances.length, 1, "WebSocket should open once probe succeeds");
  assert.equal(client.isConnected(), true);

  client.close();
});

test("isRestrictedTabUrl blocks internal browser schemes and allows standard web URLs", () => {
  assert.equal(isRestrictedTabUrl("chrome://extensions"), true);
  assert.equal(isRestrictedTabUrl("CHROME://settings"), true);
  assert.equal(isRestrictedTabUrl("chrome-extension://abcdef/popup.html"), true);
  assert.equal(isRestrictedTabUrl("edge://settings"), true);
  assert.equal(isRestrictedTabUrl("about:blank"), true);
  assert.equal(isRestrictedTabUrl("devtools://devtools/bundled/inspector.html"), true);
  assert.equal(isRestrictedTabUrl("view-source:https://example.org"), true);
  assert.equal(isRestrictedTabUrl(""), true);
  assert.equal(isRestrictedTabUrl(null), true);

  assert.equal(isRestrictedTabUrl("https://example.org/docs"), false);
  assert.equal(isRestrictedTabUrl("http://127.0.0.1:4311/"), false);
});

test("prepareTabScriptCode handles expressions, top-level return, top-level await, IIFEs, and comments", async () => {
  const runSnippet = async (code) => {
    const prepared = prepareTabScriptCode(code);
    const sandbox = {
      document: { title: "Example Docs" },
      Promise,
    };
    const out = await new vm.Script(prepared).runInNewContext(sandbox);
    return out !== undefined ? JSON.parse(JSON.stringify(out)) : out;
  };

  assert.equal(await runSnippet("document.title"), "Example Docs");
  assert.deepEqual(await runSnippet('({ title: document.title, n: 2 + 2 })'), {
    title: "Example Docs",
    n: 4,
  });
  assert.equal(await runSnippet("const x = 6;\nx * 7"), 42);
  assert.equal(await runSnippet("return document.title;"), "Example Docs");
  assert.equal(
    await runSnippet("// leading comment\nconst t = document.title;\nif (t) { return t.toUpperCase(); } // trailing"),
    "EXAMPLE DOCS",
  );
  assert.equal(await runSnippet("await Promise.resolve(document.title)"), "Example Docs");
  assert.equal(await runSnippet("await Promise.resolve(99); // trailing"), 99);
  assert.equal(
    await runSnippet("const v = await Promise.resolve(21);\nreturn v * 2;"),
    42,
  );
  assert.equal(await runSnippet("(() => { return document.title; })()"), "Example Docs");
  assert.equal(
    await runSnippet("(async () => { const v = await Promise.resolve(5); return v + 1; })()"),
    6,
  );
  assert.equal(await runSnippet('const s = "return fake"; s'), "return fake");
  assert.deepEqual(await runSnippet("({ return: 1, await: 2 })"), { return: 1, await: 2 });
});

test("AslanRpcClient sends monotonically increasing generation in auth.verify across reconnects", async () => {
  const generations = [];

  const { MockWebSocket, instances } = createMockWebSocketFactory((ws, msg) => {
    if (msg.method === "auth.verify") {
      generations.push(msg.params.generation);
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
    }
  });

  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "tok_gen",
    WebSocketImpl: MockWebSocket,
    reconnect: true,
    reconnectBaseMs: 50,
    reconnectMaxMs: 80,
  });

  await client.connect();
  assert.equal(generations.length, 1);
  assert.ok(generations[0] > 0);

  // First unexpected drop
  instances[0].close(1006, "dropped_1");
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(client.isConnected(), true);
  assert.equal(generations.length, 2);
  assert.ok(generations[1] > generations[0]);

  // Second unexpected drop
  instances[1].close(1006, "dropped_2");
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(client.isConnected(), true);
  assert.equal(generations.length, 3);
  assert.ok(generations[2] > generations[1]);

  client.close();
});

test("background.js honors manual Disconnect and suppresses Native Messaging auto-reconnect until explicit Connect", async () => {
  const store = new Map();
  let nativeCalls = 0;
  let onMessageListener = null;
  let onAlarmListener = null;

  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const origWebSocket = globalThis.WebSocket;
  const createdTimers = [];

  try {
    globalThis.setInterval = (fn, ms) => {
      const t = origSetInterval(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      createdTimers.push(t);
      return t;
    };

    const fetchCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      fetchCalls.push({ url: u, method: init?.method || "GET", headers: init?.headers || {}, redirect: init?.redirect });
      if (u.endsWith("/api/ext/pair")) {
        assert.equal(init?.method, "POST");
        assert.equal(init?.redirect, "error");
        assert.equal(init?.headers?.["X-Aslan-Token"], "pair_manual_tok");
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, token: "chrome_manual_tok" }),
        };
      }
      if (u.endsWith("/api/ext/disconnect")) {
        assert.equal(init?.method, "POST");
        assert.equal(init?.redirect, "error");
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
      }
      if (u.endsWith("/api/overview")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, bridgeName: "Test Bridge", pid: 1234 }),
        };
      }
      if (u.endsWith("/api/ext/scripts")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, revision: 1, scripts: [] }),
        };
      }
      if (u.endsWith("/api/ext/events")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, events: [] }),
        };
      }
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    };

    const { MockWebSocket } = createMockWebSocketFactory((ws, msg) => {
      if (msg.method === "auth.verify") {
        ws.serverPush({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true, connectionId: "local-browser-companion", providers: [] },
        });
      }
    });
    globalThis.WebSocket = MockWebSocket;

    globalThis.chrome = {
      storage: {
        local: {
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) {
              if (store.has(k)) out[k] = store.get(k);
            }
            return out;
          },
          async set(obj) {
            for (const [k, v] of Object.entries(obj)) store.set(k, v);
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) store.delete(k);
          },
        },
      },
      alarms: {
        create() {},
        onAlarm: { addListener(fn) { onAlarmListener = fn; } },
      },
      action: {
        async setBadgeBackgroundColor() {},
        async setBadgeText() {},
      },
      tabs: {
        onRemoved: { addListener() {} },
        async query() { return []; },
      },
      notifications: {
        onClicked: { addListener() {} },
        async create() {},
        clear() {},
      },
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { onMessageListener = fn; } },
        onUserScriptConnect: { addListener() {} },
        onUserScriptMessage: { addListener() {} },
        async sendMessage() { return { ok: true }; },
        async sendNativeMessage() {
          nativeCalls += 1;
          return { ok: true, baseUrl: "http://127.0.0.1:4311", token: "chrome_native_tok" };
        },
      },
    };

    const callBg = (msg) =>
      new Promise((resolve) => {
        onMessageListener(msg, {}, (resp) => resolve(resp));
      });

    // Import fresh instance of background.js
    await import(`../background.js?manual_disconnect_test=${Date.now()}`);
    await new Promise((r) => setTimeout(r, 25));

    // Initial startup auto-connects via Native Messaging directly with chrome_ credential (no /api/ext/pair)
    assert.equal(nativeCalls, 1);
    assert.equal(store.get("aslan_connected"), true);
    assert.equal(store.get("aslan_token"), "chrome_native_tok");
    assert.equal(fetchCalls.some((c) => c.url.endsWith("/api/ext/pair")), false, "native bootstrap must never exchange via /api/ext/pair");

    // 1. User clicks Disconnect -> calls POST /api/ext/disconnect with chrome_ token, sets aslan_manual_disconnect = true
    const discResp = await callBg({ type: "disconnect" });
    assert.equal(discResp.connected, false);
    assert.equal(store.get("aslan_manual_disconnect"), true);
    assert.equal(store.get("aslan_token"), undefined);
    const disconnectCalls = fetchCalls.filter((c) => c.url.endsWith("/api/ext/disconnect"));
    assert.equal(disconnectCalls.length, 1);
    assert.equal(disconnectCalls[0].headers["X-Aslan-Token"], "chrome_native_tok");

    // 2. Subsequent getStatus and poll alarm MUST NOT invoke Native Messaging
    const statusAfterDisc = await callBg({ type: "getStatus", verify: true });
    assert.equal(statusAfterDisc.connected, false);
    if (onAlarmListener) {
      onAlarmListener({ name: "aslan-sync-poll" });
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(nativeCalls, 1, "Native Messaging must NOT auto-reconnect after manual Disconnect");
    assert.equal(store.get("aslan_connected"), undefined);

    // 3. Explicit user Connect with pair_ link exchanges via POST /api/ext/pair and stores chrome_ token
    const connResp = await callBg({
      type: "connect",
      input: "http://127.0.0.1:4311/?token=pair_manual_tok",
    });
    assert.equal(connResp.connected, true);
    assert.equal(connResp.wsConnected, true);
    assert.equal(store.get("aslan_manual_disconnect"), false);
    assert.equal(store.get("aslan_token"), "chrome_manual_tok");
  } finally {
    for (const t of createdTimers) clearInterval(t);
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
    globalThis.WebSocket = origWebSocket;
  }
});

test("popup persists selected thread + reply keys, distinguishes WS vs HTTP status, and expands reply height", () => {
  const popupJs = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
  const popupCss = fs.readFileSync(path.join(EXT_DIR, "popup.css"), "utf8");

  assert.match(popupJs, /aslan_ui_selected_thread/);
  assert.match(popupJs, /aslan_ui_last_reply/);
  assert.match(popupJs, /WS connected/);
  assert.match(popupJs, /HTTP only/);
  assert.match(popupCss, /min-height:\s*150px/);
  assert.match(popupCss, /max-height:\s*240px/);
});

test("background.js disconnect race: disconnect while sendNativeMessage or /api/overview is pending keeps connected false", async () => {
  const store = new Map();
  let onMessageListener = null;
  let resolveNative = null;
  let resolveOverview = null;
  let overviewCalls = 0;

  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const origWebSocket = globalThis.WebSocket;
  const createdTimers = [];

  try {
    globalThis.setInterval = (fn, ms) => {
      const t = origSetInterval(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      createdTimers.push(t);
      return t;
    };

    const { MockWebSocket, instances: wsInstances } = createMockWebSocketFactory((ws, msg) => {
      if (msg.method === "auth.verify") {
        ws.serverPush({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true, connectionId: "local-browser-companion", providers: [] },
        });
      }
    });
    globalThis.WebSocket = MockWebSocket;

    let deferOverview = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/api/overview")) {
        overviewCalls += 1;
        if (deferOverview) {
          await new Promise((r) => {
            resolveOverview = r;
          });
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, bridgeName: "Race Bridge", pid: 5555 }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ ok: true, revision: 1, scripts: [], events: [] }),
      };
    };

    let nativeMode = "deferred";
    globalThis.chrome = {
      storage: {
        local: {
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) {
              if (store.has(k)) out[k] = store.get(k);
            }
            return out;
          },
          async set(obj) {
            for (const [k, v] of Object.entries(obj)) store.set(k, v);
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) store.delete(k);
          },
        },
      },
      alarms: {
        create() {},
        onAlarm: { addListener() {} },
      },
      action: {
        async setBadgeBackgroundColor() {},
        async setBadgeText() {},
      },
      tabs: {
        onRemoved: { addListener() {} },
        async query() { return []; },
      },
      notifications: {
        onClicked: { addListener() {} },
        async create() {},
        clear() {},
      },
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { onMessageListener = fn; } },
        onUserScriptConnect: { addListener() {} },
        onUserScriptMessage: { addListener() {} },
        async sendMessage() { return { ok: true }; },
        sendNativeMessage() {
          if (nativeMode === "deferred") {
            return new Promise((resolve) => {
              resolveNative = resolve;
            });
          }
          return Promise.resolve({
            ok: true,
            baseUrl: "http://127.0.0.1:4311",
            token: "chrome_native_race_tok",
          });
        },
      },
    };

    const callBg = (msg) =>
      new Promise((resolve) => {
        onMessageListener(msg, {}, (resp) => resolve(resp));
      });

    // Race 1: disconnect fires while sendNativeMessage is still pending
    await import(`../background.js?disconnect_race_1=${Date.now()}`);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(typeof resolveNative === "function", "expected startup bootstrap sendNativeMessage to be pending");

    const discResp = await callBg({ type: "disconnect" });
    assert.equal(discResp.connected, false);
    assert.equal(store.get("aslan_manual_disconnect"), true);

    resolveNative({ ok: true, baseUrl: "http://127.0.0.1:4311", token: "chrome_native_race_tok" });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(Boolean(store.get("aslan_connected")), false, "connected must stay false after late sendNativeMessage resolution");
    assert.equal(store.get("aslan_manual_disconnect"), true, "manualDisconnect must remain true");
    assert.equal(overviewCalls, 0, "must not fetch /api/overview after disconnect");
    assert.equal(wsInstances.length, 0, "must not open WS after disconnect");

    // Race 2: disconnect fires after sendNativeMessage resolves while /api/overview is pending
    store.delete("aslan_manual_disconnect");
    nativeMode = "immediate";
    deferOverview = true;
    const statusPromise = callBg({ type: "getStatus", verify: false });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(overviewCalls, 1, "expected bootstrap /api/overview to be in flight");
    assert.ok(typeof resolveOverview === "function", "expected /api/overview promise to be pending");

    const discResp2 = await callBg({ type: "disconnect" });
    assert.equal(discResp2.connected, false);
    assert.equal(store.get("aslan_manual_disconnect"), true);

    resolveOverview();
    const statusAfterRace2 = await statusPromise;
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(statusAfterRace2.connected, false);
    assert.equal(Boolean(store.get("aslan_connected")), false, "connected must stay false after late /api/overview resolution");
    assert.equal(store.get("aslan_manual_disconnect"), true, "manualDisconnect must remain true");
    assert.equal(wsInstances.length, 0, "must not open WS when disconnect beat /api/overview");
  } finally {
    for (const t of createdTimers) clearInterval(t);
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
    globalThis.WebSocket = origWebSocket;
  }
});

function createMockPopupDom() {
  const byId = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add(...cls) { for (const c of cls) set.add(c); },
      remove(...cls) { for (const c of cls) set.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) set.delete(c);
          else set.add(c);
        } else if (force) set.add(c);
        else set.delete(c);
      },
      contains(c) { return set.has(c); },
    };
  };
  const makeEl = (tag = "div", id = "") => {
    const children = [];
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      id,
      className: "",
      classList: makeClassList(),
      dataset: {},
      textContent: "",
      value: "",
      title: "",
      hidden: false,
      disabled: false,
      checked: false,
      selected: false,
      open: false,
      scrollTop: 0,
      scrollHeight: 0,
      get firstChild() { return children[0] || null; },
      children,
      appendChild(child) { children.push(child); return child; },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      focus() {},
      requestSubmit() {},
    };
    return node;
  };
  const getEl = (id) => {
    if (!byId.has(id)) byId.set(id, makeEl("div", id));
    return byId.get(id);
  };
  return {
    byId,
    getEl,
    document: {
      getElementById: (id) => getEl(id),
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    },
  };
}

async function runPopupScenario({ savedReply, subscribeHandler }) {
  const store = new Map([
    ["aslan_baseUrl", "http://127.0.0.1:4311"],
    ["aslan_token", "chrome_popup_tok"],
    ["aslan_ui_selected_thread", "thr_1"],
  ]);
  if (savedReply) {
    store.set("aslan_ui_last_reply", savedReply);
  }

  const mockDom = createMockPopupDom();
  mockDom.getEl("composer-input").value = "follow up prompt";
  const subscribeCalls = [];
  let runtimeOnMessage = null;

  const origDocument = globalThis.document;
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const createdTimers = [];

  try {
    globalThis.document = mockDom.document;
    globalThis.setInterval = (fn, ms) => {
      const t = origSetInterval(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      createdTimers.push(t);
      return t;
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/api/ext/scripts")) {
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, scripts: [] }) };
      }
      if (u.endsWith("/api/ext/events")) {
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, events: [] }) };
      }
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    };
    globalThis.chrome = {
      storage: {
        local: {
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) {
              if (store.has(k)) out[k] = store.get(k);
            }
            return out;
          },
          async set(obj) {
            for (const [k, v] of Object.entries(obj)) store.set(k, v);
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) store.delete(k);
          },
        },
      },
      tabs: {
        async query() { return []; },
        async create() {},
      },
      runtime: {
        id: "test-ext-id",
        onMessage: { addListener(fn) { runtimeOnMessage = fn; } },
        async sendMessage(msg) {
          if (msg.type === "getStatus") {
            return {
              ok: true,
              connected: true,
              reachable: true,
              wsConnected: true,
              baseUrl: "http://127.0.0.1:4311",
              userScriptsAvailable: true,
              lastRevision: 1,
              overview: { bridgeName: "Popup Bridge", pid: 777 },
            };
          }
          if (msg.type === "pipeGetState") {
            return { ok: true, activePipe: null, allPipes: [], recentMessages: [] };
          }
          if (msg.type === "rpcCall") {
            if (msg.method === "thread.list") {
              return {
                ok: true,
                result: {
                  threads: [
                    { id: "thr_1", threadId: "thr_1", title: "Demo Thread", providerId: "codex", model: "gpt-5" },
                  ],
                },
              };
            }
            if (msg.method === "bridge.providers") {
              return { ok: true, result: { providers: [] } };
            }
            if (msg.method === "thread.subscribe") {
              subscribeCalls.push(msg.params);
              return subscribeHandler(msg.params);
            }
          }
          return { ok: true };
        },
      },
    };

    await import(`../popup.js?popup_test=${Date.now()}_${Math.random()}`);
    await new Promise((r) => setTimeout(r, 30));

    return {
      dom: mockDom,
      store,
      subscribeCalls,
      emitRuntimeMessage: (msg) => runtimeOnMessage && runtimeOnMessage(msg),
    };
  } finally {
    for (const t of createdTimers) clearInterval(t);
    globalThis.document = origDocument;
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
  }
}

test("popup reconciles saved 'running' reply via thread.subscribe, handles turn.interrupted, and never leaves composer locked", async () => {
  // 1. Saved 'running' reply reconciled with missed text.delta + turn.interrupted
  const interruptedRun = await runPopupScenario({
    savedReply: {
      threadId: "thr_1",
      turnId: "turn_1",
      threadTitle: "Demo Thread",
      text: "Partial ",
      status: "running",
      lastSeq: 1,
    },
    subscribeHandler: () => ({
      ok: true,
      result: {
        events: [
          { threadId: "thr_1", turnId: "turn_1", seq: 2, type: "text.delta", payload: { delta: "reply" } },
          { threadId: "thr_1", turnId: "turn_1", seq: 3, type: "turn.interrupted", payload: {} },
        ],
      },
    }),
  });
  assert.deepEqual(interruptedRun.subscribeCalls, [{ threadId: "thr_1", afterSeq: 1 }]);
  assert.match(interruptedRun.dom.getEl("thread-reply-body").textContent, /Partial reply/);
  assert.match(
    interruptedRun.dom.getEl("thread-reply-body").textContent,
    /Turn interrupted \(daemon restarted\)/,
  );
  assert.equal(interruptedRun.dom.getEl("btn-send-thread").disabled, false, "composer must be re-enabled after turn.interrupted");
  assert.equal(interruptedRun.store.get("aslan_ui_last_reply")?.status, "interrupted");

  // 2. Saved 'running' reply with NO terminal event from thread.subscribe -> transitions to stale, composer unlocked
  const noTerminalRun = await runPopupScenario({
    savedReply: {
      threadId: "thr_1",
      turnId: "turn_2",
      threadTitle: "Demo Thread",
      text: "Hanging text",
      status: "running",
      lastSeq: 4,
    },
    subscribeHandler: () => ({ ok: true, result: { events: [] } }),
  });
  assert.deepEqual(noTerminalRun.subscribeCalls, [{ threadId: "thr_1", afterSeq: 4 }]);
  assert.equal(noTerminalRun.store.get("aslan_ui_last_reply")?.status, "stale");
  assert.equal(noTerminalRun.dom.getEl("btn-send-thread").disabled, false, "composer must NOT stay permanently disabled when no terminal event is found");

  // 3. Saved 'running' reply when thread.subscribe fails -> transitions to stale, composer unlocked
  const failedSubRun = await runPopupScenario({
    savedReply: {
      threadId: "thr_1",
      turnId: "turn_3",
      threadTitle: "Demo Thread",
      text: "",
      status: "running",
      lastSeq: 0,
    },
    subscribeHandler: () => ({ ok: false, error: "thread_not_found" }),
  });
  assert.equal(failedSubRun.store.get("aslan_ui_last_reply")?.status, "stale");
  assert.equal(failedSubRun.dom.getEl("btn-send-thread").disabled, false, "composer must NOT stay permanently disabled when thread.subscribe fails");
});

test("saved script approval binds code, site access, world, auto-send, target and daemon", async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const stored = {};
  let access = true;
  globalThis.chrome = {
    storage: {local: {get: async () => stored, set: async data => Object.assign(stored, data)}},
    permissions: {contains: async ({origins}) => {
      assert.deepEqual(origins, ["https://example.org/*"]);
      return access;
    }},
  };
  const cfg = {connected: true, baseUrl:"http://127.0.0.1", token:"test"};
  const script = {
    id:"s", code:"document.title", world:"USER_SCRIPT", matches:["https://example.org:8080/docs/*"],
    autoSend:false, targetKind:"aslan", threadId:"a",
  };
  const allowed = (patch = {}) => approvedScripts(cfg, [{...script, ...patch}]);
  assert.deepEqual(await allowed(), []);
  await assert.rejects(approveScript(cfg, script, {...script, code:"1"}), /changed/);
  await approveScript(cfg, script, script);
  assert.deepEqual(await allowed(), [script]);
  for (const patch of [{code:"2"}, {world:"MAIN"}, {autoSend:true}, {threadId:"b"}, {matches:["https://example.org/*"]}]) {
    assert.deepEqual(await allowed(patch), []);
  }
  assert.deepEqual(await approvedScripts({...cfg, token:"other"}, [script]), []);
  access = false;
  assert.deepEqual(await allowed(), []);
  await assert.rejects(approveScript(cfg, script, script), /Grant access/);
});

async function scriptReview(t, overrides = {}) {
  const previous = globalThis.chrome;
  const tab = {id:12, url:"https://example.org/page"};
  const state = {runs:[], current:true, documentId:"original", reviewOpen:true};
  const opened = Promise.withResolvers();
  globalThis.chrome = {
    runtime: {
      id:"extension", getURL:path => "chrome-extension://extension/" + path,
      getContexts:async () => state.reviewOpen ? [{}] : [],
    },
    storage:{local:{get:async () => ({})}},
    permissions:{contains:async () => true},
    tabs:{get:async () => tab, remove:async () => {}},
    windows:{create:async ({url}) => {
      opened.resolve(url);
      return {tabs:[{id:44}]};
    }},
    scripting:{executeScript:async () => [{frameId:0, documentId:state.documentId, result:tab.url}]},
    userScripts:{execute:async options => {
      state.runs.push(options);
      return [{frameId:0, result:"edited"}];
    }},
  };
  const queue = createReviewQueue();
  t.after(() => {
    queue.cancelIf(() => true, "cleanup");
    globalThis.chrome = previous;
  });
  const result = queue.request({tab, code:"document.title", world:"MAIN", allFrames:false,
    isCurrent:() => state.current, deadline:Date.now()+35000, ...overrides});
  const url = await opened.promise;
  const id = url.split("#")[1];
  const sender = {url, id:"extension", documentId:"review", frameId:0, tab:{id:44}};
  const message = (type, patch = {}) => queue.message({type, id, code:"'edited'"}, {...sender, ...patch});
  return {state, result, message, queue};
}

test("only the bound review document may submit edited JavaScript, once", async t => {
  const {state, result, message} = await scriptReview(t);
  assert.equal((await message("review:get", {tab:{id:45}})).ok, false);
  assert.equal((await message("review:run")).ok, false);
  const view = await message("review:get");
  assert.equal(view.code, "document.title");
  assert.equal(view.world, "MAIN");
  assert.deepEqual(view.urls, ["https://example.org/page"]);
  assert.equal((await message("review:run", {documentId:"other"})).ok, false);
  assert.deepEqual(state.runs, []);
  await Promise.all([message("review:run"), message("review:run")]);
  assert.equal((await result).ok, true);
  assert.deepEqual(state.runs, [{
    target:{tabId:12, documentIds:["original"]}, world:"MAIN", injectImmediately:true, js:[{code:"'edited'"}],
  }]);
  assert.equal((await message("review:run")).ok, false);
});

for (const reason of ["reject", "navigation", "disconnect", "close", "expiry", "cancel"]) {
  test("script review fails closed on " + reason, async t => {
    const {state, result, message, queue} = await scriptReview(t, reason === "expiry" ? {deadline:Date.now()} : {});
    await message("review:get");
    if (reason === "navigation") state.documentId = "same-url-new-document";
    if (reason === "disconnect") state.current = false;
    if (reason === "close") state.reviewOpen = false;
    if (reason === "cancel") queue.cancelIf(() => true, "turn_ended");
    if (reason === "reject") await message("review:reject");
    assert.equal((await message("review:run")).ok, false);
    if (reason === "disconnect") queue.cancelIf(() => true, "disconnected");
    assert.equal((await result).ok, false);
    assert.deepEqual(state.runs, []);
  });
}


test("user script setup is scoped to the Scripts panel", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8");
  const panel = html.indexOf('id="panel-scripts"');
  const prompt = html.indexOf('id="userscripts-banner"');
  assert.ok(panel >= 0 && prompt > panel && prompt < html.indexOf("</section>", panel));
  assert.equal(html.match(/id="userscripts-banner"/g).length, 1);
});

test("agent domain rules check every frame and block wins in every mode", async () => {
  const { decision, domainPattern } = await import("../lib/script-policy.js");
  const policy = {mode:"sites", allow:[domainPattern("*.Example.com"), "localhost"], block:["pay.example.com"]};
  const check = (...hosts) => decision(policy, hosts.map(host => ({url:"https://" + host + "/"})));
  assert.equal(check("example.com"), "ask");
  assert.equal(check("badexample.com"), "ask");
  assert.equal(check("a.b.example.com", "localhost:123"), "allow");
  assert.equal(check("a.example.com", "other.org"), "ask");
  for (const mode of ["sites", "all", "ask"]) {
    policy.mode = mode;
    assert.equal(check("a.example.com", "pay.example.com."), "block");
  }
  assert.equal(check("a.example.com"), "ask");
  policy.mode = "all";
  assert.equal(check("other.org"), "allow");
  for (const bad of ["*", "*.com", "a.*", "https://example.com", "example.com/x", "a..com", ".*"]) {
    assert.throws(() => domainPattern(bad));
  }
});

for (const change of ["none", "stop", "block", "host revoked", "navigation"]) {
  test("automatic dispatch rechecks document and permissions: " + change, async t => {
    const previous = globalThis.chrome;
    t.after(() => { globalThis.chrome = previous; });
    const tab = {id: 3, url:"https://example.org/page"};
    let reads = 0, runs = 0;
    globalThis.chrome = {
      runtime:{getURL: path => path},
      storage:{local:{get:async key => {
        reads++;
        return {[key]:{mode:reads > 1 && change === "stop" ? "ask" : "all",
          allow:[], block:change === "block" ? ["example.org"] : []}};
      }}},
      permissions:{contains:async () => !(reads && change === "host revoked")},
      scripting:{executeScript:async () => [{frameId:0, result:tab.url,
        documentId:reads && change === "navigation" ? "other" : "original"}]},
      tabs:{get:async () => tab},
      userScripts:{execute:async () => { runs++; return []; }},
    };
    const result = await createReviewQueue().request({tab, code:"document.title", world:"USER_SCRIPT",
      allFrames:false, isCurrent:() => true, deadline:Date.now()+1000});
    assert.equal(result.ok, change === "none");
    assert.equal(runs, change === "none" ? 1 : 0);
    if (change === "block") assert.equal(result.error, "blocked_by_domain_rule");
  });
}

function setupBackgroundHarness({
  initialStore = [],
  fetchHandler,
  nativeHandler = null,
  wsHandler = null,
} = {}) {
  const store = new Map(initialStore);
  const unregisteredIds = [];
  const registeredScripts = [{ id: "aslan:legacy_script" }];
  const sentRuntimeMessages = [];
  let onMessageListener = null;
  let onInstalledListener = null;

  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const origWebSocket = globalThis.WebSocket;
  const createdTimers = [];

  globalThis.setInterval = (fn, ms) => {
    const t = origSetInterval(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    createdTimers.push(t);
    return t;
  };

  globalThis.fetch = fetchHandler;

  const { MockWebSocket, instances: wsInstances } = createMockWebSocketFactory((ws, msg) => {
    if (wsHandler) {
      wsHandler(ws, msg);
      return;
    }
    if (msg.method === "auth.verify") {
      ws.serverPush({
        jsonrpc: "2.0",
        id: msg.id,
        result: { ok: true, connectionId: "local-browser-companion", providers: [] },
      });
    }
  });
  globalThis.WebSocket = MockWebSocket;

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) {
            if (store.has(k)) out[k] = store.get(k);
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
        },
      },
    },
    alarms: {
      create() {},
      onAlarm: { addListener() {} },
    },
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText() {},
    },
    tabs: {
      onRemoved: { addListener() {} },
      async query() { return []; },
    },
    notifications: {
      onClicked: { addListener() {} },
      async create() {},
      clear() {},
    },
    userScripts: {
      async configureWorld() {},
      async getScripts() { return registeredScripts.slice(); },
      async register() {},
      async unregister({ ids }) {
        unregisteredIds.push(...ids);
        for (let i = registeredScripts.length - 1; i >= 0; i -= 1) {
          if (ids.includes(registeredScripts[i].id)) registeredScripts.splice(i, 1);
        }
      },
    },
    runtime: {
      id: "test-ext-id",
      getURL: (p) => `chrome-extension://test/${p}`,
      onInstalled: { addListener(fn) { onInstalledListener = fn; } },
      onStartup: { addListener() {} },
      onMessage: { addListener(fn) { onMessageListener = fn; } },
      onUserScriptConnect: { addListener() {} },
      onUserScriptMessage: { addListener() {} },
      async sendMessage(msg) {
        sentRuntimeMessages.push(msg);
        return { ok: true };
      },
      ...(nativeHandler ? { sendNativeMessage: nativeHandler } : {}),
    },
  };

  const callBg = (msg) =>
    new Promise((resolve) => {
      onMessageListener(msg, {}, (resp) => resolve(resp));
    });

  const cleanup = () => {
    for (const t of createdTimers) clearInterval(t);
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
    globalThis.WebSocket = origWebSocket;
  };

  return {
    store,
    wsInstances,
    unregisteredIds,
    sentRuntimeMessages,
    callBg,
    triggerInstalled: () => onInstalledListener && onInstalledListener({ reason: "update" }),
    cleanup,
  };
}

test("manual Connect exchanges pair_ via POST /api/ext/pair (no redirects), uses chrome_ for overview/WS/storage, and rejects bad inputs", async (t) => {
  const fetchCalls = [];
  const wsAuthTokens = [];
  let pairMode = "ok";

  const harness = setupBackgroundHarness({
    fetchHandler: async (url, init) => {
      const u = String(url);
      fetchCalls.push({ url: u, method: init?.method || "GET", headers: init?.headers || {}, redirect: init?.redirect });
      if (u.endsWith("/api/ext/pair")) {
        if (pairMode === "redirect") {
          return { ok: false, status: 302, statusText: "Found", redirected: true, text: async () => "" };
        }
        if (pairMode === "expired") {
          return {
            ok: false,
            status: 410,
            statusText: "Gone",
            text: async () => JSON.stringify({ ok: false, error: "pairing_token_expired pair_expired_secret" }),
          };
        }
        if (pairMode === "bad_token") {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: async () => JSON.stringify({ ok: true, token: "unprefixed_secret" }),
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, token: "chrome_exchanged_999" }),
        };
      }
      if (u.endsWith("/api/overview")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, bridgeName: "Pair Bridge", pid: 9001 }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ ok: true, revision: 1, scripts: [], events: [] }),
      };
    },
    wsHandler: (ws, msg) => {
      if (msg.method === "auth.verify") {
        wsAuthTokens.push(msg.params.token);
        ws.serverPush({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true, connectionId: "local-browser-companion", providers: [] },
        });
      }
    },
  });
  t.after(harness.cleanup);

  await import(`../background.js?pair_flow_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 20));

  // 1. Old control panel token rejected locally with ZERO fetch calls
  const oldResp = await harness.callBg({
    type: "connect",
    input: "http://127.0.0.1:4311/?token=0123456789abcdef0123456789abcdef",
  });
  assert.equal(oldResp.ok, false);
  assert.match(oldResp.error, /Copy Chrome link/i);
  assert.equal(oldResp.error.includes("0123456789abcdef"), false);
  assert.equal(fetchCalls.length, 0);

  // 2. Non-loopback host rejected locally with ZERO fetch calls
  const remoteResp = await harness.callBg({
    type: "connect",
    input: "https://evil.example.com:4311/?token=pair_remote_secret",
  });
  assert.equal(remoteResp.ok, false);
  assert.match(remoteResp.error, /loopback/i);
  assert.equal(remoteResp.error.includes("pair_remote_secret"), false);
  assert.equal(fetchCalls.length, 0);

  // 3. Redirected /api/ext/pair response aborted
  pairMode = "redirect";
  const redirResp = await harness.callBg({
    type: "connect",
    input: "http://127.0.0.1:4311/?token=pair_redir_secret",
  });
  assert.equal(redirResp.ok, false);
  assert.match(redirResp.error, /redirect/i);
  assert.equal(redirResp.error.includes("pair_redir_secret"), false);
  assert.equal(harness.store.get("aslan_token"), undefined);

  // 4. Expired / used pair_ token returns actionable error without echoing token
  pairMode = "expired";
  const expResp = await harness.callBg({
    type: "connect",
    input: "http://127.0.0.1:4311/?token=pair_expired_secret",
  });
  assert.equal(expResp.ok, false);
  assert.match(expResp.error, /expired|already used/i);
  assert.match(expResp.error, /Copy Chrome link/i);
  assert.equal(expResp.error.includes("pair_expired_secret"), false);

  // 5. Daemon returning non-chrome_ token is rejected
  pairMode = "bad_token";
  const badTokResp = await harness.callBg({
    type: "connect",
    input: "http://127.0.0.1:4311/?token=pair_bad_resp",
  });
  assert.equal(badTokResp.ok, false);
  assert.match(badTokResp.error, /chrome_/i);
  assert.equal(harness.store.get("aslan_token"), undefined);

  // 6. Valid pair_ link exchanges for chrome_ and uses chrome_ everywhere
  fetchCalls.length = 0;
  pairMode = "ok";
  const okResp = await harness.callBg({
    type: "connect",
    input: "http://127.0.0.1:4311/?token=pair_valid_once",
  });
  assert.equal(okResp.ok, true);
  assert.equal(okResp.connected, true);
  assert.equal(okResp.wsConnected, true);
  assert.equal(harness.store.get("aslan_token"), "chrome_exchanged_999");

  const pairCall = fetchCalls.find((c) => c.url === "http://127.0.0.1:4311/api/ext/pair");
  assert.ok(pairCall);
  assert.equal(pairCall.method, "POST");
  assert.equal(pairCall.redirect, "error");
  assert.equal(pairCall.headers["X-Aslan-Token"], "pair_valid_once");

  const nonPairCalls = fetchCalls.filter((c) => !c.url.endsWith("/api/ext/pair"));
  assert.ok(nonPairCalls.length >= 2);
  for (const call of nonPairCalls) {
    assert.equal(call.headers["X-Aslan-Token"], "chrome_exchanged_999");
    assert.equal(call.redirect, "error");
  }
  assert.deepEqual(wsAuthTokens, ["chrome_exchanged_999"]);
});

test("upgrade clears persisted unprefixed control secret, unregisters scripts, and surfaces actionable reconnect notice", async (t) => {
  const fetchCalls = [];
  const harness = setupBackgroundHarness({
    initialStore: [
      ["aslan_connected", true],
      ["aslan_baseUrl", "http://127.0.0.1:4311"],
      ["aslan_token", "0123456789abcdef0123456789abcdef"],
    ],
    fetchHandler: async (url) => {
      fetchCalls.push(String(url));
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    },
  });
  t.after(harness.cleanup);

  await import(`../background.js?upgrade_cleanup_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(harness.store.get("aslan_token"), undefined, "legacy unprefixed secret must be cleared");
  assert.equal(harness.store.get("aslan_connected"), undefined);
  assert.deepEqual(harness.unregisteredIds, ["aslan:legacy_script"]);
  assert.equal(fetchCalls.length, 0, "legacy secret must never be sent to daemon");
  assert.equal(harness.wsInstances.length, 0, "legacy secret must never open WS");

  const status = await harness.callBg({ type: "getStatus", verify: true });
  assert.equal(status.connected, false);
  assert.equal(status.reconnectRequired, true);
  assert.match(status.reconnectNotice, /Copy Chrome link/i);
  assert.match(status.reconnectNotice, /5 minutes/i);
  assert.equal(status.reconnectNotice.includes("0123456789abcdef"), false);
});

test("Disconnect calls POST /api/ext/disconnect best-effort when offline and still cleans up local state", async (t) => {
  const disconnectAttempts = [];
  const harness = setupBackgroundHarness({
    initialStore: [
      ["aslan_connected", true],
      ["aslan_baseUrl", "http://127.0.0.1:4311"],
      ["aslan_token", "chrome_offline_tok"],
      ["agentScriptPolicy", { mode: "all", allow: [], block: [] }],
    ],
    fetchHandler: async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/ext/disconnect")) {
        disconnectAttempts.push({ url: u, method: init?.method, headers: init?.headers, redirect: init?.redirect });
      }
      throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:4311");
    },
  });
  t.after(harness.cleanup);

  await import(`../background.js?offline_disconnect_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 20));

  const res = await harness.callBg({ type: "disconnect" });
  assert.equal(res.ok, true);
  assert.equal(res.connected, false);
  assert.equal(disconnectAttempts.length, 1);
  assert.equal(disconnectAttempts[0].method, "POST");
  assert.equal(disconnectAttempts[0].redirect, "error");
  assert.equal(disconnectAttempts[0].headers["X-Aslan-Token"], "chrome_offline_tok");
  assert.equal(harness.store.get("aslan_token"), undefined);
  assert.equal(harness.store.get("aslan_connected"), undefined);
  assert.equal(harness.store.get("agentScriptPolicy"), undefined);
  assert.equal(harness.store.get("aslan_manual_disconnect"), true);
  assert.deepEqual(harness.unregisteredIds, ["aslan:legacy_script"]);
});

test("Native Messaging bootstrap rejects non-chrome_ or non-loopback responses and never calls /api/ext/pair", async (t) => {
  const fetchCalls = [];
  let nativeResponse = { ok: true, baseUrl: "http://127.0.0.1:4311", token: "pair_should_not_exchange" };

  const harness = setupBackgroundHarness({
    fetchHandler: async (url) => {
      fetchCalls.push(String(url));
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    },
    nativeHandler: async () => nativeResponse,
  });
  t.after(harness.cleanup);

  await import(`../background.js?native_reject_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(harness.store.get("aslan_connected"), undefined);
  assert.equal(harness.store.get("aslan_token"), undefined);
  assert.equal(fetchCalls.length, 0, "must never exchange pair_ from native host or call /api/overview");

  // Also reject old unprefixed control secret from native host
  nativeResponse = { ok: true, baseUrl: "http://127.0.0.1:4311", token: "0123456789abcdef0123456789abcdef" };
  const st1 = await harness.callBg({ type: "getStatus", verify: false });
  assert.equal(st1.connected, false);
  assert.equal(fetchCalls.length, 0);

  // Also reject non-loopback baseUrl from native host
  nativeResponse = { ok: true, baseUrl: "https://evil.example.com", token: "chrome_remote_bad" };
  const st2 = await harness.callBg({ type: "getStatus", verify: false });
  assert.equal(st2.connected, false);
  assert.equal(fetchCalls.length, 0);
});

test("revoked chrome_ credential on HTTP 401 or WS auth error clears storage, stops reconnect, and notifies popup", async (t) => {
  // 1. AslanRpcClient probeReachable 401 stops reconnect and triggers onAuthError
  let authErrors = 0;
  const { MockWebSocket, instances } = createMockWebSocketFactory(() => {});
  const client = new AslanRpcClient({
    baseUrl: "http://127.0.0.1:4311",
    token: "chrome_revoked_ws",
    WebSocketImpl: MockWebSocket,
    fetchImpl: async () => ({ ok: false, status: 401 }),
    onAuthError: () => {
      authErrors += 1;
    },
    reconnect: true,
    reconnectBaseMs: 50,
    reconnectMaxMs: 80,
  });
  await assert.rejects(() => client.connect(), (err) => err instanceof AslanRpcError && err.code === -32001);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(authErrors, 1);
  assert.equal(instances.length, 0, "must not open WS after 401 probe");
  client.close();

  // 2. Background HTTP 401 revokes active chrome_ session cleanly
  const harness = setupBackgroundHarness({
    initialStore: [
      ["aslan_connected", true],
      ["aslan_baseUrl", "http://127.0.0.1:4311"],
      ["aslan_token", "chrome_revoked_http"],
    ],
    fetchHandler: async () => ({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: async () => JSON.stringify({ ok: false, error: "token_revoked" }),
    }),
  });
  t.after(harness.cleanup);

  await import(`../background.js?revoked_http_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 30));

  const status = await harness.callBg({ type: "getStatus", verify: true });
  assert.equal(status.connected, false);
  assert.equal(status.reconnectRequired, true);
  assert.match(status.reconnectNotice, /revoked|expired/i);
  assert.match(status.reconnectNotice, /Copy Chrome link/i);
  assert.equal(harness.store.get("aslan_token"), undefined);
  assert.equal(harness.store.get("aslan_manual_disconnect"), true);
  assert.deepEqual(harness.unregisteredIds, ["aslan:legacy_script"]);
  assert.ok(
    harness.sentRuntimeMessages.some((m) => m?.type === "aslan:authRevoked"),
    "should notify popup on revocation",
  );
});

test("UI and README document aslan --web -> Copy Chrome link (5 minutes, single-use)", () => {
  for (const rel of ["popup.html", "popup.js", "README.md"]) {
    const content = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
    assert.match(content, /aslan --web/i, `${rel} should mention aslan --web`);
    assert.match(content, /Copy Chrome link/i, `${rel} should mention Copy Chrome link`);
    assert.match(content, /5 minutes/i, `${rel} should mention 5 minutes`);
    assert.match(content, /single-use/i, `${rel} should mention single-use`);
  }
});
