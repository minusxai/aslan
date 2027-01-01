import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { approveScript, approvedScripts, createReviewQueue } from "../lib/script-review.js";
import {
  BUILTIN_RECIPES,
  buildRecipeScriptPayload,
  buildRecipeStopCode,
  isBuiltinRecipeScriptId,
  matchRecipeForUrl,
} from "../lib/recipes.js";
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
  validateExternalPairingLink,
  validateExternalPanelSender,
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
  assert.equal(manifest.version, "0.1.8");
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

  assert.equal(typeof manifest.key, "string");
  assert.match(manifest.key, /^[A-Za-z0-9+/]+=*$/);
  const spkiDer = Buffer.from(manifest.key, "base64");
  const pubKey = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  assert.equal(pubKey.asymmetricKeyType, "rsa");
  const idDigest = crypto.createHash("sha256").update(spkiDer).digest();
  let computedExtId = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = idDigest[i];
    computedExtId += String.fromCharCode(97 + (byte >> 4));
    computedExtId += String.fromCharCode(97 + (byte & 0xf));
  }
  assert.equal(computedExtId, "eokfaljfljfblmhdjnoonhfcjnfhknlh");
  assert.deepEqual(manifest.externally_connectable, {
    matches: ["http://127.0.0.1/*"],
  });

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

test("all extension files pass `node --check`, stay generic outside lib/recipes.js, have zero innerHTML, and zero /api/ext/threads calls", () => {
  const genericJsFiles = [
    "lib/shim.js",
    "lib/aslan-ws.js",
    "lib/script-policy.js",
    "lib/script-review.js",
    "policy-ui.js",
    "review.js",
    "background.js",
    "popup.js",
    "offscreen.js",
    "pcm-worklet.js",
  ];
  for (const rel of [...genericJsFiles, "lib/recipes.js"]) {
    const full = path.join(EXT_DIR, rel);
    execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });

    const source = fs.readFileSync(full, "utf8");
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(source), false, `${rel} must not use innerHTML`);
    assert.equal(/\bconsole\.(log|info|debug|warn|error)\b/.test(source), false, `${rel} must not log tokens or debug output to console`);
    assert.equal(/\b(watermelon|t3)\b/i.test(source), false, `${rel} must not contain banned internal terms`);
    if (rel !== "lib/recipes.js") {
      assert.equal(
        /\b(google\s*meet|meet\.google\.com|slack\.com|whatsapp)\b/i.test(source),
        false,
        `${rel} must stay 100% generic (site-specific recipe definitions belong only in lib/recipes.js)`,
      );
    }
    assert.equal(
      /\/api\/ext\/threads\b/.test(source),
      false,
      `${rel} must not reference removed /api/ext/threads* HTTP endpoints`,
    );
  }

  for (const rel of ["popup.html", "popup.css", "review.html", "review.css", "manifest.json"]) {
    const source = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
    assert.equal(
      /\b(watermelon|google\s*meet|meet\.google\.com|slack\.com|whatsapp|t3)\b/i.test(source),
      false,
      `${rel} must stay 100% generic`,
    );
    assert.equal(
      /\/api\/ext\/threads\b/.test(source),
      false,
      `${rel} must not reference removed /api/ext/threads* HTTP endpoints`,
    );
  }

  const readme = fs.readFileSync(path.join(EXT_DIR, "README.md"), "utf8");
  assert.equal(/\b(watermelon|t3)\b/i.test(readme), false, "README.md must not contain banned internal terms");
  assert.equal(/\/api\/ext\/threads\b/.test(readme), false, "README.md must not reference /api/ext/threads*");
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

test("popup persists selected thread + reply keys, uses plain Connected status without jargon, and has Chat/Activity/Permissions without creation or model selection", () => {
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
  const popupCss = fs.readFileSync(path.join(EXT_DIR, "popup.css"), "utf8");

  assert.match(popupJs, /aslan_ui_selected_thread/);
  assert.match(popupJs, /aslan_ui_last_reply/);
  assert.match(popupCss, /min-height:\s*150px/);

  // New 3-tab navigation: Chat / Activity / Permissions (replaces Threads / Scripts / Events / Pipe)
  assert.match(popupHtml, /id="tab-btn-chat"/);
  assert.match(popupHtml, /id="tab-btn-activity"/);
  assert.match(popupHtml, /id="tab-btn-permissions"/);
  assert.equal(/id="tab-btn-(threads|scripts|events|pipe)"/.test(popupHtml), false);

  // Zero thread creation or model selection anywhere in extension popup
  assert.equal(/thread\.create/.test(popupJs), false);
  assert.equal(/bridge\.providers/.test(popupJs), false);
  assert.equal(/id="btn-new-thread"|id="new-thread-form"|id="new-thread-model"|id="new-thread-provider"/.test(popupHtml), false);

  // Plain language: Connected instead of WS connected; no PID, daemon, or HTTP jargon in UI text
  assert.match(popupJs, /"Connected"/);
  assert.equal(/WS connected/.test(popupJs), false);
  assert.equal(/HTTP only/.test(popupJs), false);
  assert.equal(/\bpid\b/i.test(popupHtml), false);
  assert.equal(/\bdaemon\b/i.test(popupHtml), false);
  assert.equal(/\bHTTP\b/.test(popupHtml), false);
  assert.equal(/· pid /.test(popupJs), false);
  assert.equal(/Aslan daemon|Daemon request|Daemon returned|daemon restarted/i.test(popupJs), false);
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
    /Reply interrupted \(Aslan restarted\)/,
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


test("user script setup is scoped to the Activity panel", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8");
  const panel = html.indexOf('id="panel-activity"');
  const prompt = html.indexOf('id="userscripts-banner"');
  assert.ok(panel >= 0 && prompt > panel && prompt < html.indexOf('id="panel-permissions"', panel));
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

test("UI and README document control panel -> Copy Chrome link (5 minutes, single-use)", () => {
  for (const rel of ["popup.html", "popup.js", "README.md"]) {
    const content = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
    assert.match(content, /control panel/i, `${rel} should mention the control panel`);
    assert.match(content, /Copy Chrome link/i, `${rel} should mention Copy Chrome link`);
    assert.match(content, /5 minutes/i, `${rel} should mention 5 minutes`);
    assert.match(content, /single-use/i, `${rel} should mention single-use`);
  }
});

// --- Built-in Recipes (Slack, WhatsApp Web, Google Meet Captions) ---

test("lib/recipes.js matches only exact HTTPS supported origins, uses USER_SCRIPT + autoSend:false, and contains zero mic/network/external-send APIs", async () => {
  const source = fs.readFileSync(path.join(EXT_DIR, "lib/recipes.js"), "utf8");
  for (const forbidden of [
    /\bgetUserMedia\b/,
    /\bmediaDevices\b/,
    /\bSpeechRecognition\b/i,
    /\btabCapture\b/,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /\bexecCommand\b/,
    /\.click\s*\(/,
    /\.submit\s*\(/,
    /\bdispatchEvent\b/,
  ]) {
    assert.equal(forbidden.test(source), false, `lib/recipes.js must not use ${forbidden}`);
  }

  assert.equal(BUILTIN_RECIPES.length, 3);
  assert.equal(matchRecipeForUrl("https://app.slack.com/client/T123/C456")?.id, "slack_mentions");
  assert.equal(matchRecipeForUrl("https://web.whatsapp.com/")?.id, "whatsapp_mentions");
  assert.equal(matchRecipeForUrl("https://meet.google.com/abc-defg-hij")?.id, "meet_captions");

  // Reject non-HTTPS, subdomains, lookalikes, and unsupported origins
  for (const bad of [
    "http://app.slack.com/client/T1/C1",
    "https://evil.app.slack.com/",
    "https://myteam.slack.com/",
    "http://web.whatsapp.com/",
    "https://whatsapp.com/",
    "http://meet.google.com/abc-defg-hij",
    "https://docs.google.com/",
    "chrome://extensions/",
    "",
    null,
  ]) {
    assert.equal(matchRecipeForUrl(bad), null, `should not match ${bad}`);
  }

  for (const recipe of BUILTIN_RECIPES) {
    assert.equal(isBuiltinRecipeScriptId(recipe.scriptId), true);
    const payload = await buildRecipeScriptPayload(recipe, {
      id: "thr_demo",
      source: "aslan",
      providerId: "codex",
      model: "gpt-5",
    });
    assert(isBuiltinRecipeScriptId(payload.id));
    const other = await buildRecipeScriptPayload(recipe, {id:"thr_other", source:"aslan"});
    assert.notEqual(other.id, payload.id);
    assert.equal((await buildRecipeScriptPayload(recipe, {id:"thr_demo", source:"aslan"})).id, payload.id);
    assert.equal(payload.world, "USER_SCRIPT");
    assert.equal(payload.enabled, true);
    assert.equal(payload.autoSend, false);
    assert.deepEqual(payload.matches, [recipe.origin]);
    assert.equal(payload.targetKind, "aslan");
    assert.equal(payload.threadId, "thr_demo");
  }

  const existingPayload = await buildRecipeScriptPayload(BUILTIN_RECIPES[0], {
    id: "ext_99",
    source: "existing",
  });
  assert.equal(existingPayload.targetKind, "existing");
  await assert.rejects(() => buildRecipeScriptPayload(BUILTIN_RECIPES[0], {}), /Select a thread/i);
  assert.equal(isBuiltinRecipeScriptId("scr_custom"), false);
});

/**
 * Lightweight deterministic DOM + MutationObserver fixture for running real
 * `buildUserScriptCode` built-in recipes inside Node `vm`.
 */
function createMiniDom({ title = "", href = "https://example.org/" } = {}) {
  const observers = new Set();

  function notifyObservers() {
    for (const obs of Array.from(observers)) {
      if (obs._active) obs._cb([], obs);
    }
  }

  function matchesSingleCompound(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound.trim();
    if (!rest) return false;
    // Tag prefix
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9_-]*)/.exec(rest);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === "#") {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === ".") {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !el.classList.has(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === "[") {
        const m = /^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)"(?:\s+([iI]))?)?\]/.exec(rest);
        if (!m) return false;
        const [, attr, op, expected, flag] = m;
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        if (op === "=") {
          const ok = flag ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
          if (!ok) return false;
        } else if (op === "*=") {
          const ok = flag
            ? actual.toLowerCase().includes(expected.toLowerCase())
            : actual.includes(expected);
          if (!ok) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function splitDescendants(selector) {
    const parts = [];
    let cur = "";
    let depth = 0;
    for (const ch of selector.trim()) {
      if (ch === "[") depth += 1;
      else if (ch === "]") depth = Math.max(0, depth - 1);
      if (/\s/.test(ch) && depth === 0) {
        if (cur) { parts.push(cur); cur = ""; }
      } else {
        cur += ch;
      }
    }
    if (cur) parts.push(cur);
    return parts;
  }

  function matchesComplex(el, selector) {
    const parts = splitDescendants(selector);
    if (parts.length === 0) return false;
    if (!matchesSingleCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      let found = false;
      while (cur) {
        if (matchesSingleCompound(cur, parts[i])) {
          found = true;
          cur = cur.parentElement;
          break;
        }
        cur = cur.parentElement;
      }
      if (!found) return false;
    }
    return true;
  }

  function matchesSelectorList(el, selectorList) {
    return String(selectorList || "")
      .split(",")
      .some((sel) => matchesComplex(el, sel));
  }

  class MiniElement {
    constructor(tag, attrs = {}, children = []) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this._attrs = new Map();
      this.classList = new Set();
      this.style = {};
      this.hidden = false;
      this.parentElement = null;
      this.children = [];
      this._text = null;
      for (const [k, v] of Object.entries(attrs || {})) {
        if (k === "class" || k === "className") {
          for (const cls of String(v).split(/\s+/).filter(Boolean)) this.classList.add(cls);
        } else if (k === "hidden") {
          this.hidden = Boolean(v);
        } else if (k === "style" && typeof v === "object") {
          Object.assign(this.style, v);
        } else if (k === "text") {
          this._text = String(v);
        } else {
          this._attrs.set(k.toLowerCase(), String(v));
        }
      }
      for (const child of children) {
        if (typeof child === "string") {
          this._text = (this._text || "") + child;
        } else if (child) {
          this.appendChild(child);
        }
      }
    }
    get id() {
      return this._attrs.get("id") || "";
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === "class") return Array.from(this.classList).join(" ");
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      if (k === "class") {
        this.classList = new Set(String(value).split(/\s+/).filter(Boolean));
      } else {
        this._attrs.set(k, String(value));
      }
      notifyObservers();
    }
    get textContent() {
      if (this.children.length === 0) return this._text || "";
      return (this._text || "") + this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? "");
      notifyObservers();
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      notifyObservers();
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = null;
        notifyObservers();
      }
      return child;
    }
    clearChildren() {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      notifyObservers();
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selector) {
      return matchesSelectorList(this, selector);
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelectorList(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSelectorList(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  class MiniMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._active = false;
      observers.add(this);
    }
    observe() {
      this._active = true;
    }
    disconnect() {
      this._active = false;
      observers.delete(this);
    }
  }

  const body = new MiniElement("body");
  const urlObj = new URL(href);
  const location = {
    href: urlObj.href,
    pathname: urlObj.pathname,
    hostname: urlObj.hostname,
  };
  const document = {
    title,
    body,
    documentElement: body,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };

  const h = (tag, attrs, ...children) => new MiniElement(tag, attrs, children);
  return { document, location, body, h, MutationObserver: MiniMutationObserver, observers };
}

function createRecipeSandbox({ recipe, dom, sessionStorage = createMockSessionStorage(), active = true }) {
  const notifications = [];
  const checkCalls = [];
  const timers = new Map();
  let nextTimerId = 1;
  let now = 1_700_000_000_000;

  const sandbox = {
    document: dom.document,
    location: dom.location,
    MutationObserver: dom.MutationObserver,
    sessionStorage,
    Date: { now: () => now },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    chrome: {
      runtime: {
        sendMessage(msg) {
          if (msg?.kind === "recipe:check") {
            checkCalls.push(msg);
            return Promise.resolve({ ok: true, active });
          }
          if (msg?.kind === "notify") {
            notifications.push(JSON.parse(JSON.stringify(msg)));
            return Promise.resolve({ ok: true });
          }
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const advanceTime = async (ms) => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliest = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
          earliestId = id;
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliestId);
      now = earliest.at;
      earliest.fn();
      await new Promise((r) => setImmediate(r));
    }
    now = target;
    await new Promise((r) => setImmediate(r));
  };

  const runRecipe = async () => {
    const wrapped = buildUserScriptCode({
      id: recipe.scriptId,
      name: recipe.scriptName,
      code: recipe.code,
      world: "USER_SCRIPT",
    });
    new vm.Script(wrapped).runInContext(ctx);
    await new Promise((r) => setImmediate(r));
  };

  const stopRecipe = () => {
    return new vm.Script(buildRecipeStopCode(recipe.scriptId)).runInContext(ctx);
  };

  return { sandbox, ctx, notifications, checkCalls, advanceTime, runRecipe, stopRecipe, sessionStorage };
}

test("Slack built-in recipe DOM fixture: baseline seeding, narrow @aslan mention, dedupe, sidebar/composer exclusion, channel switch, and stop", async () => {
  const recipe = matchRecipeForUrl("https://app.slack.com/client/T1/C1");
  const dom = createMiniDom({
    title: "engineering | Slack",
    href: "https://app.slack.com/client/T1/C1",
  });
  const { h, body } = dom;

  const channelHeader = h("span", { "data-qa": "channel_name", text: "#engineering" });
  const sidebar = h("div", { "data-qa": "channel_sidebar" },
    h("div", { "data-qa": "message_container", "data-item-key": "sidebar-1" },
      h("div", { "data-qa": "message-text", text: "@aslan leaked from sidebar" }),
    ),
  );
  const composer = h("div", { "data-qa": "message_input" },
    h("div", { contenteditable: "true", "data-qa": "message-text", text: "@aslan draft typing" }),
  );
  const list = h("div", { "data-qa": "slack_kit_list" },
    // Historical mention already visible before starting watcher
    h("div", { "data-qa": "virtual-list-item", "data-item-key": "1700000000.000100" },
      h("div", { "data-qa": "message_container" },
        h("button", { "data-qa": "message_sender_name", text: "Alice" }),
        h("div", { "data-qa": "message-text", text: "Old @aslan message from yesterday" }),
      ),
    ),
  );
  body.appendChild(channelHeader);
  body.appendChild(sidebar);
  body.appendChild(list);
  body.appendChild(composer);

  // 1. Unwatched tab fails closed on recipe:check
  const inactiveEnv = createRecipeSandbox({ recipe, dom, active: false });
  await inactiveEnv.runRecipe();
  assert.equal(inactiveEnv.checkCalls.length, 1);
  assert.equal(dom.observers.size, 0, "unwatched tab must not attach MutationObserver");

  // 2. Active watched tab seeds baseline without firing on historical @aslan
  const env = createRecipeSandbox({ recipe, dom, active: true });
  await env.runRecipe();
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 0, "must not fire on pre-existing messages");

  // 3. Non-mentions, email lookalikes, sidebar, and composer edits do not trigger
  list.appendChild(
    h("div", { "data-qa": "virtual-list-item", "data-item-key": "1700000001.000100" },
      h("div", { "data-qa": "message_container" },
        h("button", { "data-qa": "message_sender_name", text: "Alice" }),
        h("div", { "data-qa": "message-text", text: "Email foo@aslan.com or ping @aslan_bot" }),
      ),
    ),
  );
  sidebar.appendChild(
    h("div", { "data-qa": "message_container", "data-item-key": "sidebar-2" },
      h("div", { "data-qa": "message-text", text: "Hey @aslan in sidebar" }),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 0);

  // 4. Live @aslan mention triggers narrow payload
  const liveMsg = h("div", { "data-qa": "virtual-list-item", "data-item-key": "1700000002.000200" },
    h("div", { "data-qa": "message_container" },
      h("button", { "data-qa": "message_sender_name", text: "Bob" }),
      h("a", { class: "c-timestamp", "data-ts": "1700000002.000200", text: "10:15 AM" }),
      h("div", { "data-qa": "message-text", text: "Hey @Aslan, can you summarize the rollout checklist?" }),
    ),
  );
  list.appendChild(liveMsg);
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 1);
  assert.equal(env.notifications[0].event, "slack_mention");
  assert.deepEqual(env.notifications[0].payload, {
    recipe: "slack_mentions",
    source: "slack",
    channel: "#engineering",
    sender: "Bob",
    text: "Hey @Aslan, can you summarize the rollout checklist?",
    timestamp: "1700000002.000200",
    instruction: "Draft a concise reply in Aslan only. Do not auto-send anything to Slack.",
  });

  // 5. Adjacent follow-up message from same sender without repeated header inherits "Bob" and caps long text narrowly
  const longSuffix = "x".repeat(700);
  list.appendChild(
    h("div", { "data-qa": "virtual-list-item", "data-item-key": "1700000003.000300" },
      h("div", { "data-qa": "message_container" },
        h("div", { "data-qa": "message-text", text: `Also @aslan include rollback steps. ${longSuffix}` }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 2);
  assert.equal(env.notifications[1].payload.sender, "Bob");
  assert.ok(env.notifications[1].payload.text.length <= 500, "captured snippet must stay narrowly capped");
  assert.ok(env.notifications[1].payload.text.endsWith("..."));

  // 6. Re-rendering same data-item-key does NOT duplicate, and reloading script preserves dedupe via aslan.buffer
  list.removeChild(liveMsg);
  list.appendChild(liveMsg);
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 2);

  await env.runRecipe();
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 2);

  // 7. Channel switch seeds historical messages in the newly opened channel
  dom.location.pathname = "/client/T1/C2";
  channelHeader.textContent = "#random";
  list.clearChildren();
  list.appendChild(
    h("div", { "data-qa": "virtual-list-item", "data-item-key": "1699999000.000100" },
      h("div", { "data-qa": "message_container" },
        h("button", { "data-qa": "message_sender_name", text: "Eve" }),
        h("div", { "data-qa": "message-text", text: "Historical @aslan in random" }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 2, "channel switch must seed history without notifying");

  // 8. Immediate Stop disconnects observer so future mentions do not trigger
  const stopRes = env.stopRecipe();
  assert.equal(stopRes.stopped, true);
  assert.equal(dom.observers.size, 0);
  await env.advanceTime(700);
  list.appendChild(
    h("div", { "data-qa": "virtual-list-item", "data-item-key": "1700000099.000100" },
      h("div", { "data-qa": "message_container" },
        h("button", { "data-qa": "message_sender_name", text: "Bob" }),
        h("div", { "data-qa": "message-text", text: "@aslan after stop" }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 2, "must not notify after Stop");
});

test("WhatsApp Web built-in recipe DOM fixture: ignores #pane-side and quoted messages, extracts data-pre-plain-text, dedupes, and stops", async () => {
  const recipe = matchRecipeForUrl("https://web.whatsapp.com/");
  const dom = createMiniDom({
    title: "WhatsApp",
    href: "https://web.whatsapp.com/",
  });
  const { h, body } = dom;

  const sidePane = h("div", { id: "pane-side" },
    h("div", { "data-id": "side_1" },
      h("span", { class: "selectable-text copyable-text", text: "@aslan preview in other chat" }),
    ),
  );
  const chatHeaderTitle = h("span", { title: "Product Team", text: "Product Team" });
  const messagesBox = h("div", { "data-testid": "conversation-panel-messages" },
    h("div", { "data-id": "false_group@g.us_OLD1" },
      h("div", { class: "copyable-text", "data-pre-plain-text": "[09:00, 1/1/2027] Alice: " },
        h("span", { class: "selectable-text copyable-text", text: "Old @aslan message" }),
      ),
    ),
  );
  const mainPane = h("div", { id: "main" },
    h("header", {}, chatHeaderTitle),
    messagesBox,
    h("footer", {},
      h("div", { "data-testid": "conversation-compose-box-input", contenteditable: "true", text: "@aslan composer draft" }),
    ),
  );
  body.appendChild(sidePane);
  body.appendChild(mainPane);

  const env = createRecipeSandbox({ recipe, dom, active: true });
  await env.runRecipe();
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 0);

  // 1. New sidebar preview and quoted-message reply must NOT trigger
  sidePane.appendChild(
    h("div", { "data-id": "side_2" },
      h("span", { class: "selectable-text copyable-text", text: "Hey @aslan in unread sidebar" }),
    ),
  );
  messagesBox.appendChild(
    h("div", { "data-id": "false_group@g.us_QUOTED1", class: "message-in" },
      h("div", { "data-testid": "quoted-message" },
        h("div", { class: "copyable-text", "data-pre-plain-text": "[09:00, 1/1/2027] Alice: " },
          h("span", { class: "selectable-text copyable-text", text: "Quoted @aslan old text" }),
        ),
      ),
      h("div", { class: "copyable-text", "data-pre-plain-text": "[10:20, 1/1/2027] Dan: " },
        h("span", { class: "selectable-text copyable-text", text: "Sounds good to me!" }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 0, "sidebar previews and quoted messages must not trigger");

  // 2. Real live @aslan message triggers narrow whatsapp_mention
  const liveNode = h("div", { "data-id": "false_group@g.us_LIVE1", class: "message-in" },
    h("div", { class: "copyable-text", "data-pre-plain-text": "[10:26, 1/1/2027] Bob: " },
      h("span", { class: "selectable-text copyable-text", text: "@aslan what time is the release sync?" }),
    ),
  );
  messagesBox.appendChild(liveNode);
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 1);
  assert.equal(env.notifications[0].event, "whatsapp_mention");
  assert.deepEqual(env.notifications[0].payload, {
    recipe: "whatsapp_mentions",
    source: "whatsapp",
    chat: "Product Team",
    sender: "Bob",
    text: "@aslan what time is the release sync?",
    timestamp: "10:26, 1/1/2027",
    instruction: "Draft a concise reply in Aslan only. Do not auto-send anything to WhatsApp.",
  });

  // 3. Dedupe across DOM re-mount by data-id
  messagesBox.removeChild(liveNode);
  messagesBox.appendChild(liveNode);
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 1);

  // 4. Switching chats seeds old messages in newly opened chat
  chatHeaderTitle.setAttribute("title", "Design Chat");
  chatHeaderTitle.textContent = "Design Chat";
  messagesBox.clearChildren();
  messagesBox.appendChild(
    h("div", { "data-id": "false_design@g.us_HIST1", class: "message-in" },
      h("div", { class: "copyable-text", "data-pre-plain-text": "[08:00, 1/1/2027] Carol: " },
        h("span", { class: "selectable-text copyable-text", text: "Yesterday @aslan note" }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 1, "switching chats must not fire on history");

  // 5. Stop immediately halts watching
  assert.equal(env.stopRecipe().stopped, true);
  await env.advanceTime(700);
  messagesBox.appendChild(
    h("div", { "data-id": "false_design@g.us_AFTERSTOP", class: "message-in" },
      h("div", { class: "copyable-text", "data-pre-plain-text": "[10:35, 1/1/2027] Carol: " },
        h("span", { class: "selectable-text copyable-text", text: "@aslan after stop" }),
      ),
    ),
  );
  await env.advanceTime(100);
  assert.equal(env.notifications.length, 1);
});

test("Google Meet captions built-in recipe DOM fixture: debounces streaming captions, narrows snippet, ignores chat panel, dedupes, and cancels on stop", async () => {
  const recipe = matchRecipeForUrl("https://meet.google.com/abc-defg-hij");
  const dom = createMiniDom({
    title: "Meet - abc-defg-hij",
    href: "https://meet.google.com/abc-defg-hij",
  });
  const { h, body } = dom;

  const chatPanel = h("div", { "aria-label": "In-call chat", "data-panel-id": "2" },
    h("div", { class: "nMcdL" },
      h("div", { class: "NWpY1d", text: "ChatUser" }),
      h("div", { class: "ygicle", text: "Aslan written in chat panel" }),
    ),
  );
  const captionRegion = h("div", { role: "region", "aria-label": "Captions" },
    h("div", { class: "nMcdL" },
      h("div", { class: "NWpY1d", text: "Alice" }),
      h("div", { class: "ygicle", text: "Earlier Aslan caption before start" }),
    ),
  );
  body.appendChild(chatPanel);
  body.appendChild(captionRegion);

  const env = createRecipeSandbox({ recipe, dom, active: true });
  await env.runRecipe();
  await env.advanceTime(2000);
  assert.equal(env.notifications.length, 0, "baseline caption and chat panel must not trigger");

  // 1. Streaming word-by-word caption updates settle into ONE focused notification
  const carolText = h("div", { class: "ygicle", text: "We finished Q2 review. Hey Aslan" });
  const carolBlock = h("div", { class: "nMcdL" },
    h("div", { class: "NWpY1d", text: "Carol" }),
    carolText,
  );
  captionRegion.appendChild(carolBlock);
  await env.advanceTime(400);
  assert.equal(env.notifications.length, 0, "must wait for streaming caption to settle");

  carolText.textContent = "We finished Q2 review. Hey Aslan can you";
  await env.advanceTime(400);
  assert.equal(env.notifications.length, 0);

  carolText.textContent = "We finished Q2 review. Hey Aslan can you list the open action items?";
  await env.advanceTime(1600);
  assert.equal(env.notifications.length, 1);
  assert.equal(env.notifications[0].event, "meet_caption_mention");
  assert.deepEqual(env.notifications[0].payload, {
    recipe: "meet_captions",
    source: "google_meet",
    meeting: "Meet - abc-defg-hij",
    speaker: "Carol",
    text: "Hey Aslan can you list the open action items?",
    capturedFrom: "visible_captions",
    instruction: "Draft a concise reply or notes in Aslan only. Do not send anything to Google Meet.",
  });

  // 2. Re-rendering identical caption does NOT duplicate
  captionRegion.removeChild(carolBlock);
  captionRegion.appendChild(carolBlock);
  await env.advanceTime(2000);
  assert.equal(env.notifications.length, 1);

  // 3. Fallback ARIA caption region without obfuscated Meet classes still works
  const ariaRegion = h("div", { role: "region", "aria-label": "Live captions" },
    h("div", {},
      h("div", { text: "Dave" }),
      h("div", { text: "Aslan, what is the deployment window?" }),
    ),
  );
  body.appendChild(ariaRegion);
  await env.advanceTime(1600);
  assert.equal(env.notifications.length, 2);
  assert.equal(env.notifications[1].payload.speaker, "Dave");
  assert.equal(env.notifications[1].payload.text, "Aslan, what is the deployment window?");

  // 4. Stopping mid-utterance cancels pending settle timer (zero post-stop notifications)
  captionRegion.appendChild(
    h("div", { class: "nMcdL" },
      h("div", { class: "NWpY1d", text: "Erin" }),
      h("div", { class: "ygicle", text: "Hey Aslan draft notes for this" }),
    ),
  );
  await env.advanceTime(400);
  assert.equal(env.stopRecipe().stopped, true);
  await env.advanceTime(2000);
  assert.equal(env.notifications.length, 2, "Stop must cancel pending caption settle timers");
});

test("background.js enforces permissions, approval, active-tab scoping, and cleanup for built-in recipes", async (t) => {
  const recipe = matchRecipeForUrl("https://app.slack.com/client/T1/C1");
  const scriptRecord = await buildRecipeScriptPayload(recipe, { id: "thr_1", source: "aslan" });
  const executedCalls = [];
  const notifyPosts = [];
  const togglePosts = [];
  let grantedOrigins = new Set(["https://app.slack.com/*"]);
  let onUserScriptMessage = null;
  let onTabRemoved = null;
  let onTabUpdated = null;
  let onPermRemoved = null;
  const tabsById = new Map([
    [10, { id: 10, url: "https://app.slack.com/client/T1/C1", title: "Slack #eng" }],
    [11, { id: 11, url: "https://app.slack.com/client/T1/C2", title: "Slack #hr" }],
    [20, { id: 20, url: "https://example.com/", title: "Example" }],
  ]);

  const harness = setupBackgroundHarness({
    initialStore: [
      ["aslan_connected", true],
      ["aslan_baseUrl", "http://127.0.0.1:4311"],
      ["aslan_token", "chrome_recipe_tok"],
    ],
    fetchHandler: async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      if (u.endsWith("/api/ext/scripts")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, revision: 2, scripts: [scriptRecord] }),
        };
      }
      if (u.endsWith("/api/ext/scripts/toggle")) {
        togglePosts.push(body);
        scriptRecord.enabled = body.enabled;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, script: scriptRecord }),
        };
      }
      if (u.endsWith("/api/ext/notify")) {
        notifyPosts.push(body);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, eventRecord: { id: "evt_1", status: "pending" } }),
        };
      }
      if (u.endsWith("/api/ext/events")) {
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, events: [] }) };
      }
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    },
  });
  t.after(harness.cleanup);

  // Enhance harness chrome mock with tabs.get, permissions, userScripts.execute, session storage, and listeners
  const sessionStore = new Map();
  globalThis.chrome.storage.session = {
    async get(key) { return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}; },
    async set(obj) { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
  };
  globalThis.chrome.permissions = {
    async contains({ origins = [] }) { return origins.every((o) => grantedOrigins.has(o)); },
    onRemoved: { addListener(fn) { onPermRemoved = fn; } },
  };
  globalThis.chrome.tabs.get = async (id) => tabsById.get(id) || null;
  globalThis.chrome.tabs.onRemoved = { addListener(fn) { onTabRemoved = fn; } };
  globalThis.chrome.tabs.onUpdated = { addListener(fn) { onTabUpdated = fn; } };
  globalThis.chrome.userScripts.execute = async (opts) => {
    executedCalls.push(opts);
    return [{ frameId: 0, result: { ok: true } }];
  };
  let bgOnMessage = null;
  globalThis.chrome.runtime.onMessage = { addListener(fn) { bgOnMessage = fn; } };
  globalThis.chrome.runtime.onUserScriptMessage = { addListener(fn) { onUserScriptMessage = fn; } };

  const popupSender = { id: "test-ext-id", url: "chrome-extension://test/popup.html" };
  const callBgFrom = (msg, sender = popupSender) =>
    new Promise((resolve) => bgOnMessage(msg, sender, (resp) => resolve(resp)));
  const callUserScriptMsg = (msg, sender) =>
    new Promise((resolve) => onUserScriptMessage(msg, sender, (resp) => resolve(resp)));

  await import(`../background.js?recipe_lifecycle_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 25));

  // 1. Rejects non-popup sender
  const badSender = await callBgFrom(
    { type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id },
    { id: "test-ext-id", url: "https://app.slack.com/" },
  );
  assert.equal(badSender.ok, false);

  // 2. Rejects before approveScript
  const unapproved = await callBgFrom({
    type: "recipeActivateTab",
    tabId: 10,
    scriptId: scriptRecord.id,
    recipeId: recipe.id,
  });
  assert.equal(unapproved.ok, false);
  assert.match(unapproved.error, /approval|site access/i);

  // 3. Approve via existing popup approval flow
  const approvedRes = await callBgFrom({ type: "approveScript", script: scriptRecord });
  assert.equal(approvedRes.ok, true);

  // 4. Rejects wrong tab URL
  const wrongTab = await callBgFrom({
    type: "recipeActivateTab",
    tabId: 20,
    scriptId: scriptRecord.id,
    recipeId: recipe.id,
  });
  assert.equal(wrongTab.ok, false);
  assert.match(wrongTab.error, /does not match/i);

  // 5. Rejects when site permission is missing
  grantedOrigins = new Set();
  const noPerm = await callBgFrom({
    type: "recipeActivateTab",
    tabId: 10,
    scriptId: scriptRecord.id,
    recipeId: recipe.id,
  });
  assert.equal(noPerm.ok, false);
  grantedOrigins = new Set(["https://app.slack.com/*"]);

  // 6. Activates ONLY tab 10
  const actRes = await callBgFrom({
    type: "recipeActivateTab",
    tabId: 10,
    scriptId: scriptRecord.id,
    recipeId: recipe.id,
  });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.active.tabId, 10);
  assert.equal(executedCalls.length, 1);
  assert.equal(executedCalls[0].target.tabId, 10);
  assert.equal(executedCalls[0].world, "USER_SCRIPT");

  // 7. recipe:check and notify allow tab 10, fail closed for unwatched tab 11
  const check10 = await callUserScriptMsg(
    { __aslan: true, kind: "recipe:check", scriptId: scriptRecord.id },
    { tab: tabsById.get(10) },
  );
  assert.equal(check10.active, true);

  const check11 = await callUserScriptMsg(
    { __aslan: true, kind: "recipe:check", scriptId: scriptRecord.id },
    { tab: tabsById.get(11) },
  );
  assert.equal(check11.active, false);

  const notify11 = await callUserScriptMsg(
    { __aslan: true, kind: "notify", scriptId: scriptRecord.id, event: "slack_mention", payload: { text: "@aslan" } },
    { tab: tabsById.get(11) },
  );
  assert.equal(notify11.ok, false);
  assert.equal(notify11.error, "recipe_not_active_on_tab");
  assert.equal(notifyPosts.length, 0);

  const notify10 = await callUserScriptMsg(
    { __aslan: true, kind: "notify", scriptId: scriptRecord.id, event: "slack_mention", payload: { text: "@aslan hi" } },
    { tab: tabsById.get(10) },
  );
  assert.equal(notify10.ok, true);
  assert.equal(notifyPosts.length, 1);

  // 8. Stop immediately executes stop code in tab 10, toggles enabled:false, and blocks future notify
  const stopRes = await callBgFrom({ type: "recipeStopTab", tabId: 10 });
  assert.equal(stopRes.ok, true);
  assert.equal(executedCalls.length, 2);
  assert.match(executedCalls[1].js[0].code, /__aslanRecipeStops/);
  assert.equal(togglePosts.at(-1)?.enabled, false);

  const notifyAfterStop = await callUserScriptMsg(
    { __aslan: true, kind: "notify", scriptId: scriptRecord.id, event: "slack_mention", payload: { text: "@aslan late" } },
    { tab: tabsById.get(10) },
  );
  assert.equal(notifyAfterStop.ok, false);
  assert.equal(notifyPosts.length, 1);

  // 9. Re-activate tab 10, then simulate navigation away -> automatically stops
  scriptRecord.enabled = true;
  await callBgFrom({ type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id });
  onTabUpdated(10, { url: "https://example.com/other" });
  await new Promise((r) => setTimeout(r, 25));
  const stateAfterNav = await callBgFrom({ type: "recipeGetTabState", tabId: 10 });
  assert.equal(stateAfterNav.active, null);

  // 10. Re-activate tab 10, then simulate site permission removal -> automatically stops
  scriptRecord.enabled = true;
  await callBgFrom({ type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id });
  grantedOrigins = new Set();
  onPermRemoved({ origins: ["https://app.slack.com/*"] });
  await new Promise((r) => setTimeout(r, 25));
  const stateAfterRevoke = await callBgFrom({ type: "recipeGetTabState", tabId: 10 });
  assert.equal(stateAfterRevoke.active, null);

  // 11. Re-activate tab 10, then close tab -> automatically stops
  grantedOrigins = new Set(["https://app.slack.com/*"]);
  scriptRecord.enabled = true;
  await callBgFrom({ type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id });
  onTabRemoved(10);
  await new Promise((r) => setTimeout(r, 25));
  const stateAfterClose = await callBgFrom({ type: "recipeGetTabState", tabId: 10 });
  assert.equal(stateAfterClose.active, null);

  // 12. Re-activate tab 10, then disable script via daemon sync -> prunes watched tab and injects stop code
  scriptRecord.enabled = true;
  await callBgFrom({ type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id });
  const execCountBeforeSync = executedCalls.length;
  scriptRecord.enabled = false;
  await callBgFrom({ type: "syncNow" });
  const stateAfterDisable = await callBgFrom({ type: "recipeGetTabState", tabId: 10 });
  assert.equal(stateAfterDisable.active, null);
  assert.ok(executedCalls.length > execCountBeforeSync, "sync disabling script must stop running tab observer");
  assert.match(executedCalls.at(-1).js[0].code, /__aslanRecipeStops/);

  // 13. Re-activate tab 10, then disconnect -> stops watched tab and clears watched state
  scriptRecord.enabled = true;
  await callBgFrom({ type: "recipeActivateTab", tabId: 10, scriptId: scriptRecord.id, recipeId: recipe.id });
  await callBgFrom({ type: "disconnect" });
  const stateAfterDisc = await callBgFrom({ type: "recipeGetTabState", tabId: 10 });
  assert.equal(stateAfterDisc.active, null);
});

test("popup one-click recipe bar shows on supported active tabs, gates on Chrome host permission, starts, and stops", async (t) => {
  const store = new Map([
    ["aslan_baseUrl", "http://127.0.0.1:4311"],
    ["aslan_token", "chrome_popup_recipe_tok"],
    ["aslan_ui_selected_thread", "thr_1"],
  ]);

  const mockDom = createMockPopupDom();
  const listenersById = new Map();
  const origGetEl = mockDom.getEl;
  mockDom.getEl = (id) => {
    const node = origGetEl(id);
    if (!node._wrappedAddListener) {
      node._wrappedAddListener = true;
      const origAdd = node.addEventListener.bind(node);
      node.addEventListener = (type, fn) => {
        if (!listenersById.has(id)) listenersById.set(id, new Map());
        const byType = listenersById.get(id);
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(fn);
        origAdd(type, fn);
      };
    }
    return node;
  };
  mockDom.document.getElementById = (id) => mockDom.getEl(id);

  let activeTab = { id: 77, url: "https://app.slack.com/client/T1/C1", title: "Slack #ops" };
  let permGrantResult = false;
  const requestedPerms = [];
  const savedScripts = [];
  let watchedEntry = null;
  const bgCalls = [];

  const origDocument = globalThis.document;
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const createdTimers = [];

  t.after(() => {
    for (const timer of createdTimers) clearInterval(timer);
    globalThis.document = origDocument;
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
  });

  globalThis.document = mockDom.document;
  globalThis.setInterval = (fn, ms) => {
    const timer = origSetInterval(fn, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    createdTimers.push(timer);
    return timer;
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/ext/scripts") && init?.method === "POST") {
      const body = JSON.parse(init.body);
      savedScripts.push(body);
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, script: body }) };
    }
    if (u.endsWith("/api/ext/scripts")) {
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, scripts: savedScripts }) };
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
          for (const k of list) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
      },
    },
    permissions: {
      async request(req) {
        requestedPerms.push(req);
        return permGrantResult;
      },
      async contains() { return permGrantResult; },
    },
    tabs: {
      async query() { return activeTab ? [activeTab] : []; },
      async create() {},
    },
    runtime: {
      id: "test-ext-id",
      onMessage: { addListener() {} },
      async sendMessage(msg) {
        bgCalls.push(msg);
        if (msg.type === "getStatus") {
          return {
            ok: true,
            connected: true,
            reachable: true,
            wsConnected: true,
            baseUrl: "http://127.0.0.1:4311",
            userScriptsAvailable: true,
            overview: { bridgeName: "Popup Bridge", pid: 777 },
          };
        }
        if (msg.type === "pipeGetState") return { ok: true, activePipe: null, allPipes: [], recentMessages: [] };
        if (msg.type === "recipeGetTabState") return { ok: true, active: watchedEntry, watchedTabs: watchedEntry ? [watchedEntry] : [] };
        if (msg.type === "scriptApprovals") return { ok: true, approvedIds: savedScripts.map((s) => s.id) };
        if (msg.type === "approveScript") return { ok: true };
        if (msg.type === "recipeActivateTab") {
          watchedEntry = { tabId: msg.tabId, scriptId: msg.scriptId, recipeId: msg.recipeId, origin: "https://app.slack.com/*" };
          return { ok: true, active: watchedEntry };
        }
        if (msg.type === "recipeStopTab") {
          watchedEntry = null;
          return { ok: true, active: null };
        }
        if (msg.type === "rpcCall") {
          if (msg.method === "thread.list") {
            return { ok: true, result: { threads: [{ id: "thr_1", threadId: "thr_1", title: "Ops Drafts", source: "aslan" }] } };
          }
          if (msg.method === "bridge.providers") return { ok: true, result: { providers: [] } };
        }
        return { ok: true };
      },
    },
  };

  await import(`../popup.js?popup_recipe_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 35));

  // 1. Recipe bar is visible on Slack tab with selected thread
  assert.equal(mockDom.getEl("recipe-bar").hidden, false);
  assert.equal(mockDom.getEl("recipe-title").textContent, "Slack @aslan mentions");
  assert.equal(mockDom.getEl("btn-recipe-action").disabled, false);
  assert.equal(mockDom.getEl("btn-recipe-action").textContent, "Watch tab");

  const clickAction = async () => {
    for (const fn of listenersById.get("btn-recipe-action")?.get("click") || []) {
      await fn({});
    }
    await new Promise((r) => setTimeout(r, 20));
  };

  // 2. Declining host permission fails closed with zero script saves
  permGrantResult = false;
  await clickAction();
  assert.deepEqual(requestedPerms, [{ origins: ["https://app.slack.com/*"] }]);
  assert.equal(savedScripts.length, 0);
  assert.match(mockDom.getEl("recipe-feedback").textContent, /declined/i);
  assert.equal(mockDom.getEl("recipe-status-pill").textContent, "Off");

  // 3. Granting host permission saves, approves, activates tab, and flips UI to Watching / Stop
  permGrantResult = true;
  await clickAction();
  assert.equal(savedScripts.length, 1);
  assert.match(savedScripts[0].id, /^builtin_slack_mentions_[a-f0-9]{64}$/);
  assert.equal(savedScripts[0].world, "USER_SCRIPT");
  assert.equal(savedScripts[0].autoSend, false);
  assert.deepEqual(savedScripts[0].matches, ["https://app.slack.com/*"]);
  assert.equal(savedScripts[0].threadId, "thr_1");
  assert.ok(bgCalls.some((c) => c.type === "approveScript"));
  assert.ok(bgCalls.some((c) => c.type === "recipeActivateTab" && c.tabId === 77));
  assert.equal(mockDom.getEl("recipe-status-pill").textContent, "Watching");
  assert.equal(mockDom.getEl("btn-recipe-action").textContent, "Stop");

  // 4. Clicking Stop stops watching immediately
  await clickAction();
  assert.ok(bgCalls.some((c) => c.type === "recipeStopTab" && c.tabId === 77));
  assert.equal(mockDom.getEl("recipe-status-pill").textContent, "Off");
  assert.equal(mockDom.getEl("btn-recipe-action").textContent, "Watch tab");
});

test("popup recipe bar handles unsupported tabs, missing selected thread, and Allow User Scripts setup state", async (t) => {
  async function bootPopupFor({ tab, threads, userScriptsAvailable = true, connected = true }) {
    const store = new Map(
      connected
        ? [
            ["aslan_baseUrl", "http://127.0.0.1:4311"],
            ["aslan_token", "chrome_popup_states_tok"],
          ]
        : [],
    );
    const mockDom = createMockPopupDom();
    const origDocument = globalThis.document;
    const origChrome = globalThis.chrome;
    const origFetch = globalThis.fetch;
    const origSetInterval = globalThis.setInterval;
    const createdTimers = [];

    try {
      globalThis.document = mockDom.document;
      globalThis.setInterval = (fn, ms) => {
        const timer = origSetInterval(fn, ms);
        if (timer && typeof timer.unref === "function") timer.unref();
        createdTimers.push(timer);
        return timer;
      };
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith("/api/ext/scripts")) return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, scripts: [] }) };
        if (u.endsWith("/api/ext/events")) return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, events: [] }) };
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
      };
      globalThis.chrome = {
        storage: {
          local: {
            async get(keys) {
              const out = {};
              for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = store.get(k);
              return out;
            },
            async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
            async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
          },
        },
        tabs: { async query() { return tab ? [tab] : []; }, async create() {} },
        runtime: {
          id: "test-ext-id",
          onMessage: { addListener() {} },
          async sendMessage(msg) {
            if (msg.type === "getStatus") {
              return {
                ok: true,
                connected,
                reachable: connected,
                wsConnected: connected,
                baseUrl: "http://127.0.0.1:4311",
                userScriptsAvailable,
                overview: connected ? { bridgeName: "Bridge", pid: 1 } : null,
              };
            }
            if (msg.type === "pipeGetState") return { ok: true, activePipe: null, allPipes: [], recentMessages: [] };
            if (msg.type === "recipeGetTabState") return { ok: true, active: null, watchedTabs: [] };
            if (msg.type === "rpcCall") {
              if (msg.method === "thread.list") return { ok: true, result: { threads } };
              if (msg.method === "bridge.providers") return { ok: true, result: { providers: [] } };
            }
            return { ok: true };
          },
        },
      };
      await import(`../popup.js?popup_state_test=${Date.now()}_${Math.random()}`);
      await new Promise((r) => setTimeout(r, 30));
      return mockDom;
    } finally {
      for (const timer of createdTimers) clearInterval(timer);
      globalThis.document = origDocument;
      globalThis.chrome = origChrome;
      globalThis.fetch = origFetch;
      globalThis.setInterval = origSetInterval;
    }
  }

  // 1. Unsupported tab hides recipe bar
  const unsupported = await bootPopupFor({
    tab: { id: 1, url: "https://example.com/page" },
    threads: [{ id: "thr_1", threadId: "thr_1", title: "T1", source: "aslan" }],
  });
  assert.equal(unsupported.getEl("recipe-bar").hidden, true);

  // 2. Supported tab while disconnected hides recipe bar
  const disconnected = await bootPopupFor({
    tab: { id: 2, url: "https://meet.google.com/abc-defg-hij" },
    threads: [],
    connected: false,
  });
  assert.equal(disconnected.getEl("recipe-bar").hidden, true);

  // 3. Supported tab (Meet) with 0 shared chats disables Watch tab
  const noSharedChats = await bootPopupFor({
    tab: { id: 3, url: "https://meet.google.com/abc-defg-hij" },
    threads: [],
  });
  assert.equal(noSharedChats.getEl("recipe-bar").hidden, false);
  assert.equal(noSharedChats.getEl("recipe-title").textContent, "Meet Aslan captions");
  assert.equal(noSharedChats.getEl("btn-recipe-action").disabled, true);
  assert.match(noSharedChats.getEl("recipe-meta").textContent, /Share a chat/i);

  // 4. Supported tab (WhatsApp) when Allow User Scripts is off shows Setup / Open Settings
  const setupNeeded = await bootPopupFor({
    tab: { id: 4, url: "https://web.whatsapp.com/" },
    threads: [{ id: "thr_1", threadId: "thr_1", title: "T1", source: "aslan" }],
    userScriptsAvailable: false,
  });
  assert.equal(setupNeeded.getEl("recipe-bar").hidden, false);
  assert.equal(setupNeeded.getEl("recipe-title").textContent, "WhatsApp @aslan mentions");
  assert.equal(setupNeeded.getEl("recipe-status-pill").textContent, "Setup");
  assert.equal(setupNeeded.getEl("btn-recipe-action").textContent, "Open Settings");
  assert.equal(setupNeeded.getEl("btn-recipe-action").disabled, false);
});

// --- Automatic Detection & Connect Chrome Confirmation Popup (externally_connectable) ---

test("validateExternalPanelSender and validateExternalPairingLink enforce top-level exact http://127.0.0.1 / and same-origin pair_ links", () => {
  const validSender = {
    frameId: 0,
    origin: "http://127.0.0.1:4311",
    url: "http://127.0.0.1:4311/?token=owner_secret",
    tab: { id: 5, windowId: 2, url: "http://127.0.0.1:4311/?token=owner_secret" },
  };
  assert.deepEqual(validateExternalPanelSender(validSender), {
    ok: true,
    origin: "http://127.0.0.1:4311",
    tabId: 5,
    windowId: 2,
  });

  // Rejects non-top-level, extension senders, non-tab, wrong host/scheme/path/origin
  const badSenders = [
    null,
    { ...validSender, id: "other-extension-id" },
    { ...validSender, frameId: 1 },
    { ...validSender, frameId: undefined },
    { ...validSender, tab: null },
    { ...validSender, tab: { id: -1, url: "http://127.0.0.1:4311/" } },
    { ...validSender, url: "http://127.0.0.1:4311/other", tab: { id: 5, url: "http://127.0.0.1:4311/other" } },
    { ...validSender, url: "http://127.0.0.1:4311/index.html", tab: { id: 5, url: "http://127.0.0.1:4311/index.html" } },
    { ...validSender, url: "http://localhost:4311/", origin: "http://localhost:4311", tab: { id: 5, url: "http://localhost:4311/" } },
    { ...validSender, url: "http://[::1]:4311/", origin: "http://[::1]:4311", tab: { id: 5, url: "http://[::1]:4311/" } },
    { ...validSender, url: "http://127.0.0.2:4311/", origin: "http://127.0.0.2:4311", tab: { id: 5, url: "http://127.0.0.2:4311/" } },
    { ...validSender, url: "https://127.0.0.1:4311/", origin: "https://127.0.0.1:4311", tab: { id: 5, url: "https://127.0.0.1:4311/" } },
    { ...validSender, url: "http://user:pass@127.0.0.1:4311/", tab: { id: 5, url: "http://127.0.0.1:4311/" } },
    { ...validSender, origin: "null" },
    { ...validSender, tab: { id: 5, url: "http://127.0.0.1:4312/" } },
    { ...validSender, tab: { id: 5, url: "http://127.0.0.1:4311/nested" } },
  ];
  for (const sender of badSenders) {
    assert.equal(validateExternalPanelSender(sender).ok, false, `expected reject for ${JSON.stringify(sender)}`);
  }

  // Valid same-origin one-time link
  assert.deepEqual(
    validateExternalPairingLink("http://127.0.0.1:4311/?token=pair_once_abc", "http://127.0.0.1:4311"),
    { ok: true, baseUrl: "http://127.0.0.1:4311", token: "pair_once_abc" },
  );

  // Rejects mismatched origin, non-root path, traversal, bare token, non-pair token, duplicate token
  const badLinks = [
    "",
    "pair_bare_token",
    "127.0.0.1:4311/?token=pair_no_scheme",
    "http://127.0.0.1:4312/?token=pair_other_port",
    "http://localhost:4311/?token=pair_localhost",
    "https://127.0.0.1:4311/?token=pair_https",
    "http://127.0.0.1:4311/other?token=pair_bad_path",
    "http://127.0.0.1:4311/a/..?token=pair_traversal",
    "http://127.0.0.1:4311//?token=pair_double_slash",
    "http://user:pass@127.0.0.1:4311/?token=pair_creds",
    "http://127.0.0.1:4311/?token=pair_one&token=pair_two",
    "http://127.0.0.1:4311/?token=chrome_not_pair",
    "http://127.0.0.1:4311/?token=0123456789abcdef",
    "http://127.0.0.1:4311/",
  ];
  for (const link of badLinks) {
    assert.equal(
      validateExternalPairingLink(link, "http://127.0.0.1:4311").ok,
      false,
      `expected reject for link: ${link}`,
    );
  }
});

test("background.js handles externally_connectable aslan:detect, aslan:pair popup + fallback window, explicit Connect/Cancel, no long-term storage, no silent overwrite, and races", async (t) => {
  const fetchCalls = [];
  const openPopupCalls = [];
  const createdWindows = [];
  const removedWindows = [];
  let openPopupMode = "ok"; // "ok" | "throw" | "defer"
  let resolveDeferredOpenPopup = null;
  let windowsCreateMode = "ok"; // "ok" | "throw"
  let pairFetchDefer = false;
  let resolvePairFetch = null;
  let pairFetchShouldFail = false;
  let pairCounter = 0;

  let onExternalListener = null;
  let onInternalListener = null;
  let onWindowRemovedListener = null;
  let onTabRemovedListener = null;

  const harness = setupBackgroundHarness({
    fetchHandler: async (url, init) => {
      const u = String(url);
      fetchCalls.push({ url: u, method: init?.method || "GET", headers: init?.headers || {}, redirect: init?.redirect });
      if (u.endsWith("/api/ext/pair")) {
        if (pairFetchDefer) {
          await new Promise((resolve) => {
            resolvePairFetch = resolve;
          });
        }
        if (pairFetchShouldFail) {
          return {
            ok: false,
            status: 410,
            statusText: "Gone",
            text: async () => JSON.stringify({ ok: false, error: "pairing_token_expired" }),
          };
        }
        pairCounter += 1;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, token: `chrome_confirmed_${pairCounter}` }),
        };
      }
      if (u.endsWith("/api/ext/disconnect")) {
        return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
      }
      if (u.endsWith("/api/overview")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => JSON.stringify({ ok: true, bridgeName: "Panel Bridge", pid: 4311 }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ ok: true, revision: 1, scripts: [], events: [] }),
      };
    },
  });
  t.after(harness.cleanup);

  const sessionStore = new Map();
  globalThis.chrome.storage.session = {
    async get(key) { return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}; },
    async set(obj) { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
  };
  globalThis.chrome.action.openPopup = async (opts) => {
    openPopupCalls.push(opts ?? null);
    if (openPopupMode === "throw") {
      throw new Error("openPopup unavailable");
    }
    if (openPopupMode === "defer") {
      await new Promise((resolve) => {
        resolveDeferredOpenPopup = resolve;
      });
    }
  };
  globalThis.chrome.windows = {
    async create(opts) {
      if (windowsCreateMode === "throw") throw new Error("windows.create failed");
      const winId = 500 + createdWindows.length;
      const tabId = 900 + createdWindows.length;
      const record = { id: winId, opts, tabs: [{ id: tabId }] };
      createdWindows.push(record);
      return record;
    },
    async remove(id) {
      removedWindows.push(id);
    },
    onRemoved: { addListener(fn) { onWindowRemovedListener = fn; } },
  };
  globalThis.chrome.tabs.onRemoved = { addListener(fn) { onTabRemovedListener = fn; } };
  globalThis.chrome.runtime.onMessage = { addListener(fn) { onInternalListener = fn; } };
  globalThis.chrome.runtime.onMessageExternal = { addListener(fn) { onExternalListener = fn; } };

  const sender4311 = {
    frameId: 0,
    origin: "http://127.0.0.1:4311",
    url: "http://127.0.0.1:4311/",
    tab: { id: 10, windowId: 7, url: "http://127.0.0.1:4311/" },
  };
  const sender4312 = {
    frameId: 0,
    origin: "http://127.0.0.1:4312",
    url: "http://127.0.0.1:4312/",
    tab: { id: 11, windowId: 7, url: "http://127.0.0.1:4312/" },
  };
  const popupSender = { id: "test-ext-id", url: "chrome-extension://test/popup.html", frameId: 0, tab: { id: 900 } };

  const callExternal = (msg, sender = sender4311) =>
    new Promise((resolve) => {
      onExternalListener(msg, sender, (resp) => resolve(resp));
    });
  const callInternal = (msg, sender = popupSender) =>
    new Promise((resolve) => {
      onInternalListener(msg, sender, (resp) => resolve(resp));
    });

  await import(`../background.js?external_pair_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(typeof onExternalListener, "function");

  // 1. Unauthorized senders rejected on detect and pair
  assert.equal((await callExternal({ type: "aslan:detect" }, { ...sender4311, frameId: 2 })).ok, false);
  assert.equal((await callExternal({ type: "aslan:detect" }, { ...sender4311, url: "http://127.0.0.1:4311/sub", tab: { id: 10, url: "http://127.0.0.1:4311/sub" } })).ok, false);
  assert.equal((await callExternal({ type: "aslan:detect" }, { ...sender4311, url: "http://localhost:4311/", origin: "http://localhost:4311", tab: { id: 10, url: "http://localhost:4311/" } })).ok, false);
  assert.equal((await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4312/?token=pair_mismatch" }, sender4311)).ok, false);
  assert.equal(openPopupCalls.length, 0);

  // 2. Detect while disconnected -> { ok: true, connected: false }
  assert.deepEqual(await callExternal({ type: "aslan:detect" }, sender4311), { ok: true, connected: false });

  // 3. aslan:pair opens chrome.action.openPopup({ windowId }) and NEVER stores pair_ token or exchanges early
  const pairRes = await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_secret_one" }, sender4311);
  assert.deepEqual(pairRes, { ok: true });
  assert.deepEqual(openPopupCalls, [{ windowId: 7 }]);
  assert.equal(fetchCalls.length, 0, "must never exchange pair_ before explicit Connect click");
  assert.equal(JSON.stringify([...harness.store.entries()]).includes("pair_secret_one"), false, "must never persist pair_ token to storage.local");
  assert.equal(JSON.stringify([...sessionStore.entries()]).includes("pair_secret_one"), false, "must never persist pair_ token to storage.session");

  // 4. Non-popup sender cannot read, confirm, or cancel pending pairing
  assert.equal((await callInternal({ type: "pair:get" }, { id: "test-ext-id", url: "https://example.com/" })).ok, false);
  assert.equal((await callInternal({ type: "pair:confirm", id: "any" }, { id: "other-ext", url: "chrome-extension://test/popup.html" })).ok, false);

  // 5. No silent overwrite from another origin while pending
  const secondOriginRes = await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4312/?token=pair_hijack" }, sender4312);
  assert.equal(secondOriginRes.ok, false);
  assert.equal(secondOriginRes.error, "pairing_already_pending");

  // 6. pair:get returns safe metadata WITHOUT token; Cancel clears pending with zero exchange
  const got1 = await callInternal({ type: "pair:get" });
  assert.equal(got1.ok, true);
  assert.equal(got1.pending.baseUrl, "http://127.0.0.1:4311");
  assert.equal(got1.pending.alreadyConnected, false);
  assert.equal("token" in got1.pending, false, "pair:get must never expose pair_ token");
  assert.equal(JSON.stringify(got1).includes("pair_secret_one"), false);

  // Confirm with wrong id fails
  assert.equal((await callInternal({ type: "pair:confirm", id: "wrong-id" })).ok, false);

  // Cancel clears pending with zero fetch calls
  assert.deepEqual(await callInternal({ type: "pair:cancel", id: got1.pending.id }), { ok: true });
  assert.equal((await callInternal({ type: "pair:get" })).pending, null);
  assert.equal(fetchCalls.length, 0);

  // 7. Fallback extension window when chrome.action.openPopup throws
  openPopupMode = "throw";
  const fbRes = await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_fallback_1" }, sender4311);
  assert.deepEqual(fbRes, { ok: true });
  assert.equal(createdWindows.length, 1);
  assert.equal(createdWindows[0].opts.url, "chrome-extension://test/popup.html");
  assert.equal(createdWindows[0].opts.type, "popup");
  const fbGot = await callInternal({ type: "pair:get" }, { ...popupSender, tab: { id: createdWindows[0].tabs[0].id } });
  assert.equal(fbGot.pending.isFallbackWindow, true);

  // Closing fallback window clears pending request
  onWindowRemovedListener(createdWindows[0].id);
  assert.equal((await callInternal({ type: "pair:get" })).pending, null);

  // Both openPopup and windows.create failing returns { ok: false } and leaves no pending state
  windowsCreateMode = "throw";
  const failOpenRes = await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_fail_open" }, sender4311);
  assert.equal(failOpenRes.ok, false);
  assert.equal((await callInternal({ type: "pair:get" })).pending, null);
  windowsCreateMode = "ok";
  openPopupMode = "ok";

  // 8. Concurrent aslan:pair while openPopup is still pending is rejected cleanly
  openPopupMode = "defer";
  const slowPairPromise = callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_slow_1" }, sender4311);
  await new Promise((r) => setTimeout(r, 10));
  const concurrentRes = await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_concurrent_2" }, sender4311);
  assert.equal(concurrentRes.ok, false);
  assert.equal(concurrentRes.error, "pairing_in_progress");
  resolveDeferredOpenPopup();
  assert.deepEqual(await slowPairPromise, { ok: true });
  openPopupMode = "ok";

  // 9. Confirm without prior pair:get fails closed; after pair:get, explicit Connect exchanges via POST /api/ext/pair
  const preGetState = await callInternal({ type: "pair:get" });
  const reqId = preGetState.pending.id;
  const [confirmA, confirmB] = await Promise.all([
    callInternal({ type: "pair:confirm", id: reqId }),
    callInternal({ type: "pair:confirm", id: reqId }),
  ]);
  assert.equal(confirmA.ok, true);
  assert.equal(confirmA.connected, true);
  assert.equal(confirmB.ok, false, "double-submit pair:confirm must be rejected");
  assert.equal(harness.store.get("aslan_token"), "chrome_confirmed_1");
  assert.equal(harness.store.get("aslan_baseUrl"), "http://127.0.0.1:4311");
  const firstPairCall = fetchCalls.find((c) => c.url === "http://127.0.0.1:4311/api/ext/pair");
  assert.ok(firstPairCall);
  assert.equal(firstPairCall.method, "POST");
  assert.equal(firstPairCall.redirect, "error");
  assert.equal(firstPairCall.headers["X-Aslan-Token"], "pair_slow_1");

  // 10. Detect returns connected:true ONLY for exact same origin
  assert.deepEqual(await callExternal({ type: "aslan:detect" }, sender4311), { ok: true, connected: true });
  assert.deepEqual(await callExternal({ type: "aslan:detect" }, sender4312), { ok: true, connected: false });

  // 11. Already connected to 4311: origin 4312 pair does NOT silently overwrite; failed exchange preserves 4311
  assert.deepEqual(
    await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4312/?token=pair_replace_fail" }, sender4312),
    { ok: true },
  );
  assert.equal(harness.store.get("aslan_baseUrl"), "http://127.0.0.1:4311", "must not overwrite before confirm");
  const replaceView = await callInternal({ type: "pair:get" });
  assert.equal(replaceView.pending.alreadyConnected, true);
  assert.equal(replaceView.pending.currentBaseUrl, "http://127.0.0.1:4311");
  assert.equal(replaceView.pending.baseUrl, "http://127.0.0.1:4312");
  pairFetchShouldFail = true;
  const failedReplace = await callInternal({ type: "pair:confirm", id: replaceView.pending.id });
  assert.equal(failedReplace.ok, false);
  assert.equal(harness.store.get("aslan_baseUrl"), "http://127.0.0.1:4311", "failed replacement must preserve existing connection");
  assert.equal(harness.store.get("aslan_token"), "chrome_confirmed_1");
  pairFetchShouldFail = false;

  // 12. Confirmed replacement revokes old 4311 token best-effort and switches to 4312
  fetchCalls.length = 0;
  assert.deepEqual(
    await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4312/?token=pair_replace_ok" }, sender4312),
    { ok: true },
  );
  const replaceView2 = await callInternal({ type: "pair:get" });
  const okReplace = await callInternal({ type: "pair:confirm", id: replaceView2.pending.id });
  assert.equal(okReplace.ok, true);
  assert.equal(harness.store.get("aslan_baseUrl"), "http://127.0.0.1:4312");
  assert.equal(harness.store.get("aslan_token"), "chrome_confirmed_2");
  assert.ok(
    fetchCalls.some((c) => c.url === "http://127.0.0.1:4311/api/ext/disconnect" && c.headers["X-Aslan-Token"] === "chrome_confirmed_1"),
    "replacing connection should revoke prior chrome_ token best-effort",
  );
  assert.deepEqual(await callExternal({ type: "aslan:detect" }, sender4311), { ok: true, connected: false });
  assert.deepEqual(await callExternal({ type: "aslan:detect" }, sender4312), { ok: true, connected: true });

  // 13. Race check: connection state changes between pair:get and pair:confirm -> fails closed
  assert.deepEqual(
    await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_race_before" }, sender4311),
    { ok: true },
  );
  const raceBeforeView = await callInternal({ type: "pair:get" });
  await callInternal({ type: "disconnect" });
  const raceBeforeRes = await callInternal({ type: "pair:confirm", id: raceBeforeView.pending.id });
  assert.equal(raceBeforeRes.ok, false);
  assert.equal(harness.store.get("aslan_connected"), undefined);

  // 14. Race check: disconnect fires while POST /api/ext/pair is in flight -> revokes new token & stays disconnected
  fetchCalls.length = 0;
  assert.deepEqual(
    await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_race_inflight" }, sender4311),
    { ok: true },
  );
  const raceInflightView = await callInternal({ type: "pair:get" });
  pairFetchDefer = true;
  const confirmPromise = callInternal({ type: "pair:confirm", id: raceInflightView.pending.id });
  await new Promise((r) => setTimeout(r, 15));
  await callInternal({ type: "disconnect" });
  resolvePairFetch();
  pairFetchDefer = false;
  const raceInflightRes = await confirmPromise;
  assert.equal(raceInflightRes.ok, false);
  assert.equal(harness.store.get("aslan_connected"), undefined);
  assert.equal(harness.store.get("aslan_token"), undefined);
  assert.ok(
    fetchCalls.some((c) => c.url === "http://127.0.0.1:4311/api/ext/disconnect" && c.headers["X-Aslan-Token"] === "chrome_confirmed_3"),
    "aborted in-flight exchange must revoke newly minted chrome_ token best-effort",
  );

  // 15. Expired pending pairing request fails closed on pair:confirm and clears itself
  fetchCalls.length = 0;
  assert.deepEqual(
    await callExternal({ type: "aslan:pair", link: "http://127.0.0.1:4311/?token=pair_will_expire" }, sender4311),
    { ok: true },
  );
  const expiringView = await callInternal({ type: "pair:get" });
  const origDateNow = Date.now;
  try {
    Date.now = () => expiringView.pending.expiresAt + 1;
    const expiredRes = await callInternal({ type: "pair:confirm", id: expiringView.pending.id });
    assert.equal(expiredRes.ok, false);
    assert.equal(fetchCalls.length, 0, "expired pending request must never call /api/ext/pair");
    assert.equal((await callInternal({ type: "pair:get" })).pending, null);
  } finally {
    Date.now = origDateNow;
  }

  // Keep linter/static checks happy for tab removal listener reference
  assert.equal(typeof onTabRemovedListener, "function");
});

test("popup renders Connect Chrome confirmation prompt with explicit Connect/Cancel, overwrite warning, and preserves manual fallback", async (t) => {
  async function bootPopupWithPending({ pending, connected = false, confirmResult = { ok: true, connected: true, reachable: true, wsConnected: true, baseUrl: "http://127.0.0.1:4311", overview: { bridgeName: "Confirmed Bridge", pid: 42 } } }) {
    const store = new Map(
      connected
        ? [
            ["aslan_baseUrl", "http://127.0.0.1:4312"],
            ["aslan_token", "chrome_existing_tok"],
          ]
        : [],
    );
    const mockDom = createMockPopupDom();
    const listenersById = new Map();
    const origGetEl = mockDom.getEl;
    mockDom.getEl = (id) => {
      const node = origGetEl(id);
      if (!node._wrappedAddListener) {
        node._wrappedAddListener = true;
        const origAdd = node.addEventListener.bind(node);
        node.addEventListener = (type, fn) => {
          if (!listenersById.has(id)) listenersById.set(id, new Map());
          const byType = listenersById.get(id);
          if (!byType.has(type)) byType.set(type, []);
          byType.get(type).push(fn);
          origAdd(type, fn);
        };
      }
      return node;
    };
    mockDom.document.getElementById = (id) => mockDom.getEl(id);

    const bgCalls = [];
    let currentPending = pending;
    let windowClosed = false;

    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origChrome = globalThis.chrome;
    const origFetch = globalThis.fetch;
    const origSetInterval = globalThis.setInterval;
    const createdTimers = [];

    const cleanup = () => {
      for (const timer of createdTimers) clearInterval(timer);
      globalThis.document = origDocument;
      globalThis.window = origWindow;
      globalThis.chrome = origChrome;
      globalThis.fetch = origFetch;
      globalThis.setInterval = origSetInterval;
    };
    t.after(cleanup);

    globalThis.document = mockDom.document;
    globalThis.window = {
      close() {
        windowClosed = true;
      },
    };
    globalThis.setInterval = (fn, ms) => {
      const timer = origSetInterval(fn, ms);
      if (timer && typeof timer.unref === "function") timer.unref();
      createdTimers.push(timer);
      return timer;
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/api/ext/scripts")) return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, scripts: [] }) };
      if (u.endsWith("/api/ext/events")) return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true, events: [] }) };
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
    };
    globalThis.chrome = {
      storage: {
        local: {
          async get(keys) {
            const out = {};
            for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = store.get(k);
            return out;
          },
          async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
          async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
        },
      },
      tabs: { async query() { return []; }, async create() {} },
      runtime: {
        id: "test-ext-id",
        onMessage: { addListener() {} },
        async sendMessage(msg) {
          bgCalls.push(msg);
          if (msg.type === "pair:get") return { ok: true, pending: currentPending };
          if (msg.type === "pair:cancel") {
            currentPending = null;
            return { ok: true };
          }
          if (msg.type === "pair:confirm") {
            currentPending = null;
            if (confirmResult.ok) {
              connected = true;
              store.set("aslan_baseUrl", "http://127.0.0.1:4311");
              store.set("aslan_token", "chrome_popup_confirmed");
            }
            return confirmResult;
          }
          if (msg.type === "connect") {
            connected = true;
            store.set("aslan_baseUrl", "http://127.0.0.1:4311");
            store.set("aslan_token", "chrome_manual_fallback");
            return { ok: true, connected: true, reachable: true, wsConnected: true, baseUrl: "http://127.0.0.1:4311", overview: { bridgeName: "Manual Bridge", pid: 7 } };
          }
          if (msg.type === "getStatus") {
            return {
              ok: true,
              connected,
              reachable: connected,
              wsConnected: connected,
              baseUrl: store.get("aslan_baseUrl") || "http://127.0.0.1:4311",
              userScriptsAvailable: true,
              overview: connected ? { bridgeName: "Bridge", pid: 1 } : null,
            };
          }
          if (msg.type === "pipeGetState") return { ok: true, activePipe: null, allPipes: [], recentMessages: [] };
          if (msg.type === "recipeGetTabState") return { ok: true, active: null, watchedTabs: [] };
          if (msg.type === "rpcCall") {
            if (msg.method === "thread.list") return { ok: true, result: { threads: [] } };
            if (msg.method === "bridge.providers") return { ok: true, result: { providers: [] } };
          }
          return { ok: true };
        },
      },
    };

    await import(`../popup.js?popup_pair_confirm_test=${Date.now()}_${Math.random()}`);
    await new Promise((r) => setTimeout(r, 35));

    const trigger = async (id, eventType, ev = { preventDefault() {} }) => {
      for (const fn of listenersById.get(id)?.get(eventType) || []) {
        await fn(ev);
      }
      await new Promise((r) => setTimeout(r, 20));
    };

    return {
      dom: mockDom,
      bgCalls,
      trigger,
      isWindowClosed: () => windowClosed,
      cleanup,
    };
  }

  // 1. Disconnected with pending request: shows origin + Connect/Cancel, keeps connect-bar hidden; clicking Connect confirms
  const connectFlow = await bootPopupWithPending({
    pending: {
      id: "req_1",
      baseUrl: "http://127.0.0.1:4311",
      expiresAt: Date.now() + 300000,
      confirming: false,
      alreadyConnected: false,
      currentBaseUrl: "",
      isFallbackWindow: false,
    },
  });
  assert.equal(connectFlow.dom.getEl("pair-confirm-bar").hidden, false);
  assert.equal(connectFlow.dom.getEl("pair-confirm-origin").textContent, "http://127.0.0.1:4311");
  assert.equal(connectFlow.dom.getEl("pair-confirm-warning").hidden, true);
  assert.equal(connectFlow.dom.getEl("connect-bar").hidden, true);
  await connectFlow.trigger("btn-pair-connect", "click");
  assert.ok(connectFlow.bgCalls.some((c) => c.type === "pair:confirm" && c.id === "req_1"));
  assert.equal(connectFlow.dom.getEl("pair-confirm-bar").hidden, true);
  assert.equal(connectFlow.dom.getEl("status-label").textContent, "Connected");
  connectFlow.cleanup();

  // 2. Already connected to another origin in fallback window: shows overwrite warning; clicking Cancel cancels & closes window
  const cancelFlow = await bootPopupWithPending({
    connected: true,
    pending: {
      id: "req_2",
      baseUrl: "http://127.0.0.1:4311",
      expiresAt: Date.now() + 300000,
      confirming: false,
      alreadyConnected: true,
      currentBaseUrl: "http://127.0.0.1:4312",
      isFallbackWindow: true,
    },
  });
  assert.equal(cancelFlow.dom.getEl("pair-confirm-bar").hidden, false);
  assert.equal(cancelFlow.dom.getEl("pair-confirm-warning").hidden, false);
  assert.match(cancelFlow.dom.getEl("pair-confirm-warning").textContent, /127\.0\.0\.1:4312/);
  await cancelFlow.trigger("btn-pair-cancel", "click");
  assert.ok(cancelFlow.bgCalls.some((c) => c.type === "pair:cancel" && c.id === "req_2"));
  assert.equal(cancelFlow.dom.getEl("pair-confirm-bar").hidden, true);
  assert.equal(cancelFlow.isWindowClosed(), true);
  cancelFlow.cleanup();

  // 3. Cancel in regular popup while disconnected reveals manual fallback and manual connect works
  const manualFlow = await bootPopupWithPending({
    connected: false,
    pending: {
      id: "req_3",
      baseUrl: "http://127.0.0.1:4311",
      expiresAt: Date.now() + 300000,
      confirming: false,
      alreadyConnected: false,
      currentBaseUrl: "",
      isFallbackWindow: false,
    },
  });
  await manualFlow.trigger("btn-pair-cancel", "click");
  assert.equal(manualFlow.dom.getEl("connect-bar").hidden, false, "manual fallback connect bar should open after Cancel while disconnected");
  manualFlow.dom.getEl("connect-input").value = "http://127.0.0.1:4311/?token=pair_manual_ok";
  await manualFlow.trigger("connect-form", "submit");
  assert.ok(manualFlow.bgCalls.some((c) => c.type === "connect" && c.input === "http://127.0.0.1:4311/?token=pair_manual_ok"));
  assert.equal(manualFlow.dom.getEl("status-label").textContent, "Connected");
  manualFlow.cleanup();
});

test("background.js blocks thread.create and bridge.providers from popup rpcCall", async (t) => {
  const harness = setupBackgroundHarness({
    initialStore: [
      ["aslan_connected", true],
      ["aslan_baseUrl", "http://127.0.0.1:4311"],
      ["aslan_token", "chrome_no_create_tok"],
    ],
    fetchHandler: async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ ok: true, bridgeName: "Aslan", revision: 1, scripts: [], events: [] }),
    }),
  });
  t.after(harness.cleanup);

  await import(`../background.js?no_create_rpc_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 25));

  const createRes = await harness.callBg({
    type: "rpcCall",
    method: "thread.create",
    params: { providerId: "codex", model: "gpt-5", title: "Blocked" },
  });
  assert.equal(createRes.ok, false);
  assert.match(createRes.error, /Unsupported RPC method/i);

  const providersRes = await harness.callBg({
    type: "rpcCall",
    method: "bridge.providers",
    params: {},
  });
  assert.equal(providersRes.ok, false);
  assert.match(providersRes.error, /Unsupported RPC method/i);
});

test("popup Chat view handles 0 / 1 / multiple shared chats, Set up your agent loopback /#chats without credentials, and refresh after sharing/revoke", async (t) => {
  const store = new Map([
    ["aslan_baseUrl", "http://127.0.0.1:4311"],
    ["aslan_token", "chrome_chat_states_tok"],
  ]);
  const mockDom = createMockPopupDom();
  const listenersById = new Map();
  const origGetEl = mockDom.getEl;
  mockDom.getEl = (id) => {
    const node = origGetEl(id);
    if (!node._wrappedAddListener) {
      node._wrappedAddListener = true;
      const origAdd = node.addEventListener.bind(node);
      node.addEventListener = (type, fn) => {
        if (!listenersById.has(id)) listenersById.set(id, new Map());
        const byType = listenersById.get(id);
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(fn);
        origAdd(type, fn);
      };
    }
    return node;
  };
  mockDom.document.getElementById = (id) => mockDom.getEl(id);

  let currentThreads = [];
  const openedTabUrls = [];
  let runtimeOnMessage = null;

  const origDocument = globalThis.document;
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const createdTimers = [];

  t.after(() => {
    for (const timer of createdTimers) clearInterval(timer);
    globalThis.document = origDocument;
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
  });

  globalThis.document = mockDom.document;
  globalThis.setInterval = (fn, ms) => {
    const timer = origSetInterval(fn, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    createdTimers.push(timer);
    return timer;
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
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
      },
    },
    tabs: {
      async query() { return []; },
      async create({ url }) { openedTabUrls.push(url); },
    },
    runtime: {
      id: "test-ext-id",
      onMessage: { addListener(fn) { runtimeOnMessage = fn; } },
      async sendMessage(msg) {
        if (msg.type === "pair:get") return { ok: true, pending: null };
        if (msg.type === "getStatus") {
          return {
            ok: true,
            connected: true,
            reachable: true,
            wsConnected: true,
            baseUrl: "http://127.0.0.1:4311",
            userScriptsAvailable: true,
            overview: { bridgeName: "My Mac", pid: 9999 },
          };
        }
        if (msg.type === "pipeGetState") return { ok: true, activePipe: null, allPipes: [], recentMessages: [] };
        if (msg.type === "recipeGetTabState") return { ok: true, active: null, watchedTabs: [] };
        if (msg.type === "rpcCall") {
          if (msg.method === "thread.list") return { ok: true, result: { threads: currentThreads } };
        }
        return { ok: true };
      },
    },
  };

  await import(`../popup.js?popup_chat_states_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 35));

  const trigger = async (id, eventType, ev = { preventDefault() {} }) => {
    for (const fn of listenersById.get(id)?.get(eventType) || []) {
      await fn(ev);
    }
    await new Promise((r) => setTimeout(r, 25));
  };

  // Status uses plain language without PID
  assert.equal(mockDom.getEl("status-label").textContent, "Connected");
  assert.equal(mockDom.getEl("brand-subtitle").textContent, "My Mac");
  assert.equal(mockDom.getEl("brand-subtitle").textContent.includes("9999"), false);

  // 1. Zero shared chats -> Set up your agent opens paired loopback /#chats without credentials
  assert.equal(mockDom.getEl("chat-empty-setup").hidden, false);
  assert.equal(mockDom.getEl("chat-active-shell").hidden, true);
  await trigger("btn-setup-agent", "click");
  assert.deepEqual(openedTabUrls, ["http://127.0.0.1:4311/#chats"]);
  assert.equal(openedTabUrls[0].includes("token"), false);
  assert.equal(openedTabUrls[0].includes("chrome_"), false);

  // 2. Share 1 chat -> connectionChanged refresh shows single chat directly without switcher
  currentThreads = [{ id: "thr_one", threadId: "thr_one", title: "Release Helper", projectTitle: "Aslan" }];
  runtimeOnMessage({ type: "aslan:connectionChanged", connected: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mockDom.getEl("chat-empty-setup").hidden, true);
  assert.equal(mockDom.getEl("chat-active-shell").hidden, false);
  assert.equal(mockDom.getEl("chat-single-header").hidden, false);
  assert.equal(mockDom.getEl("chat-switcher").hidden, true);
  assert.equal(mockDom.getEl("chat-active-title").textContent, "Release Helper");

  // 3. Share 2nd chat -> switcher appears and allows switching
  currentThreads = [
    { id: "thr_one", threadId: "thr_one", title: "Release Helper", projectTitle: "Aslan" },
    { id: "thr_two", threadId: "thr_two", title: "Docs Assistant" },
  ];
  runtimeOnMessage({ type: "aslan:connectionChanged", connected: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mockDom.getEl("chat-single-header").hidden, true);
  assert.equal(mockDom.getEl("chat-switcher").hidden, false);
  assert.equal(mockDom.getEl("chat-switcher-select").children.length, 2);
  mockDom.getEl("chat-switcher-select").value = "thr_two";
  await trigger("chat-switcher-select", "change");
  assert.equal(store.get("aslan_ui_selected_thread"), "thr_two");
  assert.match(mockDom.getEl("composer-target").textContent, /Docs Assistant/);

  // 4. Revoke selected chat -> refreshes cleanly back to single remaining chat
  currentThreads = [{ id: "thr_one", threadId: "thr_one", title: "Release Helper", projectTitle: "Aslan" }];
  runtimeOnMessage({ type: "aslan:connectionChanged", connected: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mockDom.getEl("chat-single-header").hidden, false);
  assert.equal(mockDom.getEl("chat-switcher").hidden, true);
  assert.equal(mockDom.getEl("chat-active-title").textContent, "Release Helper");

  // 5. Revoke last chat -> returns to Set up your agent empty state
  currentThreads = [];
  runtimeOnMessage({ type: "aslan:connectionChanged", connected: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mockDom.getEl("chat-empty-setup").hidden, false);
  assert.equal(mockDom.getEl("chat-active-shell").hidden, true);
});

test("popup Activity view supports search + All/Running/Scripts/Connections/Approvals filters, disclosures, and prominent Stop banner", async (t) => {
  const store = new Map([
    ["aslan_baseUrl", "http://127.0.0.1:4311"],
    ["aslan_token", "chrome_activity_tok"],
    ["aslan_ui_selected_thread", "thr_1"],
  ]);
  const mockDom = createMockPopupDom();
  const listenersById = new Map();
  const origGetEl = mockDom.getEl;
  mockDom.getEl = (id) => {
    const node = origGetEl(id);
    if (!node._wrappedAddListener) {
      node._wrappedAddListener = true;
      const origAdd = node.addEventListener.bind(node);
      node.addEventListener = (type, fn) => {
        if (!listenersById.has(id)) listenersById.set(id, new Map());
        const byType = listenersById.get(id);
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(fn);
        origAdd(type, fn);
      };
    }
    return node;
  };
  mockDom.document.getElementById = (id) => mockDom.getEl(id);

  let watchedTabs = [
    {
      tabId: 10,
      tabTitle: "Team Chat",
      tabUrl: "https://app.slack.com/client/T1/C1",
      scriptId: "builtin_slack_mentions_abc",
      recipeId: "slack_mentions",
      origin: "https://app.slack.com/*",
      startedAt: Date.now() - 5000,
    },
  ];
  let activePipes = [
    {
      active: true,
      tabId: 22,
      tabTitle: "Audio Call",
      tabUrl: "https://example.org/call",
      wsUrl: "ws://127.0.0.1:8765/",
      wsState: "connected",
      captureAudio: true,
      includeMic: false,
      framesSent: 42,
      bytesSent: 8192,
      messagesReceived: 3,
    },
  ];
  const bgCalls = [];

  const origDocument = globalThis.document;
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const createdTimers = [];

  t.after(() => {
    for (const timer of createdTimers) clearInterval(timer);
    globalThis.document = origDocument;
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    globalThis.setInterval = origSetInterval;
  });

  globalThis.document = mockDom.document;
  globalThis.setInterval = (fn, ms) => {
    const timer = origSetInterval(fn, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    createdTimers.push(timer);
    return timer;
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/ext/scripts")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () =>
          JSON.stringify({
            ok: true,
            scripts: [
              {
                id: "scr_approved",
                name: "Docs Watcher",
                matches: ["https://docs.example.org/*"],
                world: "USER_SCRIPT",
                enabled: true,
                autoSend: false,
                threadId: "thr_1",
                code: "aslan.notify('ping', {});",
              },
              {
                id: "scr_pending_review",
                name: "Unreviewed Helper",
                matches: ["https://news.example.org/*"],
                world: "USER_SCRIPT",
                enabled: true,
                autoSend: false,
                threadId: "thr_1",
                code: "document.title;",
              },
            ],
          }),
      };
    }
    if (u.endsWith("/api/ext/events")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () =>
          JSON.stringify({
            ok: true,
            events: [
              {
                id: "evt_pending",
                threadId: "thr_1",
                scriptId: "scr_approved",
                scriptName: "Docs Watcher",
                event: "mention",
                status: "pending",
                title: "API Reference",
                url: "https://docs.example.org/api",
                payload: { text: "Need summary" },
                createdAt: Date.now() - 1000,
              },
              {
                id: "evt_sent",
                scriptId: "scr_approved",
                scriptName: "Docs Watcher",
                event: "summary",
                status: "sent",
                title: "Changelog",
                url: "https://docs.example.org/changes",
                payload: { version: "2.0" },
                reply: "Draft ready",
                createdAt: Date.now() - 60000,
              },
            ],
          }),
      };
    }
    return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ ok: true }) };
  };
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
      },
    },
    tabs: { async query() { return [{ id: 10, url: "https://app.slack.com/client/T1/C1", title: "Team Chat" }]; }, async create() {} },
    runtime: {
      id: "test-ext-id",
      onMessage: { addListener() {} },
      async sendMessage(msg) {
        bgCalls.push(msg);
        if (msg.type === "pair:get") return { ok: true, pending: null };
        if (msg.type === "getStatus") {
          return {
            ok: true,
            connected: true,
            reachable: true,
            wsConnected: true,
            baseUrl: "http://127.0.0.1:4311",
            userScriptsAvailable: true,
            registeredCount: 1,
            overview: { bridgeName: "Aslan", pid: 1 },
          };
        }
        if (msg.type === "scriptApprovals") return { ok: true, approvedIds: ["scr_approved"] };
        if (msg.type === "recipeGetTabState") return { ok: true, active: watchedTabs[0] || null, watchedTabs };
        if (msg.type === "recipeStopTab") {
          watchedTabs = watchedTabs.filter((w) => w.tabId !== msg.tabId);
          return { ok: true, active: null };
        }
        if (msg.type === "pipeGetState") {
          return { ok: true, activePipe: activePipes[0] || null, allPipes: activePipes, recentMessages: [] };
        }
        if (msg.type === "pipeStop") {
          activePipes = activePipes.filter((p) => p.tabId !== msg.tabId);
          return { ok: true };
        }
        if (msg.type === "rpcCall" && msg.method === "thread.list") {
          return { ok: true, result: { threads: [{ id: "thr_1", threadId: "thr_1", title: "Main Chat" }] } };
        }
        return { ok: true };
      },
    },
  };

  await import(`../popup.js?popup_activity_test=${Date.now()}`);
  await new Promise((r) => setTimeout(r, 40));

  const trigger = async (id, eventType, ev = { preventDefault() {} }) => {
    for (const fn of listenersById.get(id)?.get(eventType) || []) {
      await fn(ev);
    }
    await new Promise((r) => setTimeout(r, 25));
  };

  const collectText = (node) => {
    if (!node) return "";
    let out = node.textContent || "";
    for (const c of node.children || []) out += " " + collectText(c);
    return out;
  };
  const hasTag = (node, tag) => {
    if (!node) return false;
    if (node.tagName === tag) return true;
    return (node.children || []).some((c) => hasTag(c, tag));
  };

  // Prominent Stop bar is visible for running watcher + pipe
  assert.equal(mockDom.getEl("running-bar").hidden, false);
  assert.match(mockDom.getEl("running-label").textContent, /2 active tasks running/);
  assert.equal(mockDom.getEl("btn-stop-running").textContent, "Stop all");

  // Switch to Activity tab
  await trigger("tab-btn-activity", "click");
  assert.equal(mockDom.getEl("panel-activity").hidden, false);
  assert.equal(mockDom.getEl("panel-chat").hidden, true);

  // Activity cards include technical details disclosures (<details>)
  assert.equal(hasTag(mockDom.getEl("activity-list"), "DETAILS"), true);

  // Approvals filter shows pending & historical events plus unreviewed script
  await trigger("filter-activity-approvals", "click");
  const approvalsText = collectText(mockDom.getEl("activity-list"));
  assert.match(approvalsText, /Approve & Send/);
  assert.match(approvalsText, /Send to Main Chat/);
  assert.match(approvalsText, /Unreviewed Helper/);
  assert.match(approvalsText, /Changelog/);

  // Connections filter shows active local pipe and Aslan connection
  await trigger("filter-activity-connections", "click");
  const connectionsText = collectText(mockDom.getEl("activity-list"));
  assert.match(connectionsText, /Audio Call/);
  assert.match(connectionsText, /Manage in Permissions/);

  // Scripts filter shows scripts and active tab watcher
  await trigger("filter-activity-scripts", "click");
  const scriptsText = collectText(mockDom.getEl("activity-list"));
  assert.match(scriptsText, /Docs Watcher/);
  assert.match(scriptsText, /Unreviewed Helper/);

  // Search filters activity list live
  await trigger("filter-activity-all", "click");
  mockDom.getEl("activity-search").value = "Audio Call";
  await trigger("activity-search", "input");
  const searchText = collectText(mockDom.getEl("activity-list"));
  assert.match(searchText, /Audio Call/);
  assert.equal(/Unreviewed Helper/.test(searchText), false);

  // Prominent Stop stops both watched tab and active pipe
  await trigger("btn-stop-running", "click");
  assert.ok(bgCalls.some((c) => c.type === "recipeStopTab" && c.tabId === 10));
  assert.ok(bgCalls.some((c) => c.type === "pipeStop" && c.tabId === 22));
  assert.equal(mockDom.getEl("running-bar").hidden, true);
});
