/**
 * Generic Aslan Chrome Extension helpers.
 *
 * Pure ES module shared by the background service worker, popup UI, offscreen worker,
 * and Node tests. Zero site-specific logic: provides connection parsing, script header
 * directive parsing (`@runAt`, `@allFrames`, `@openTabs`), loopback WebSocket URL
 * validation, and the `aslan` + `localPipe` user-script runtime shims.
 */

export const DEFAULT_BASE_URL = "http://127.0.0.1:4311";
export const DEFAULT_PIPE_WS_URL = "ws://127.0.0.1:8765";
export const PAIR_TOKEN_PREFIX = "pair_";
export const CHROME_TOKEN_PREFIX = "chrome_";

export const LOCAL_PIPE_PORT_NAME = "aslan-localpipe";
export const LOCAL_PIPE_DOM_IN_EVENT = "__aslan_localpipe_in_v1";
export const LOCAL_PIPE_DOM_OUT_EVENT = "__aslan_localpipe_out_v1";

const VALID_RUN_AT = new Set(["document_start", "document_end", "document_idle"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const TOKEN_BODY_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Returns true when a hostname refers exclusively to the local loopback interface.
 *
 * @param {string | undefined | null} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || "").trim().toLowerCase());
}

/**
 * Returns true for a well-formed one-time Chrome pairing token (`pair_<random>`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPairToken(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.startsWith(PAIR_TOKEN_PREFIX) &&
    trimmed.length > PAIR_TOKEN_PREFIX.length &&
    TOKEN_BODY_RE.test(trimmed)
  );
}

/**
 * Returns true for a well-formed Chrome-scoped daemon credential (`chrome_<random>`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isChromeToken(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.startsWith(CHROME_TOKEN_PREFIX) &&
    trimmed.length > CHROME_TOKEN_PREFIX.length &&
    TOKEN_BODY_RE.test(trimmed)
  );
}

/**
 * Redact any pairing, Chrome, or query-string token substrings from an error message
 * before displaying or storing it.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function redactTokenText(text) {
  return String(text ?? "")
    .replace(/\b(?:pair|chrome)_[A-Za-z0-9._~+/=-]+/g, "[redacted]")
    .replace(/([?&]token=)[^&\s"']+/gi, "$1[redacted]");
}

/**
 * Normalize an http(s) loopback daemon base URL by stripping trailing slashes and paths.
 * Rejects non-loopback hosts and URLs containing embedded credentials.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return DEFAULT_BASE_URL;
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not supported.");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error("Aslan only connects to local loopback addresses (127.0.0.1, localhost, [::1]).");
  }
  return parsed.origin;
}

/**
 * Validate that a WebSocket URL targets loopback (`127.0.0.1`, `localhost`, or `[::1]`) only.
 * Prevents any tab audio or pipe traffic from ever being sent to a remote server.
 *
 * @param {string} rawUrl
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
export function validateLoopbackWsUrl(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a loopback WebSocket URL (e.g. ws://127.0.0.1:8765)." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid WebSocket URL." };
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return { ok: false, error: "Only ws:// and wss:// URLs are supported for localPipe." };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      ok: false,
      error: `localPipe only allows loopback addresses (127.0.0.1, localhost, [::1]), not "${parsed.hostname}".`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Parse leading `// @directive value` header comments from a user script.
 *
 * Supported directives (any order, in the leading comment header):
 *   - `// @runAt document_start | document_end | document_idle` (default: `document_idle`)
 *   - `// @allFrames true | false` (default: `false`)
 *   - `// @openTabs true | false` (default: `false`)
 *
 * @param {string} code
 * @returns {{ runAt: "document_start" | "document_end" | "document_idle", allFrames: boolean, openTabs: boolean }}
 */
export function parseScriptDirectives(code) {
  const result = {
    runAt: "document_idle",
    allFrames: false,
    openTabs: false,
  };
  const lines = String(code ?? "").split(/\r?\n/);
  let scanned = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("//")) break;
    scanned += 1;
    if (scanned > 20) break;

    const match = /^\/\/\s*@([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = String(match[2] ?? "").trim().toLowerCase();

    if (key === "runat" || key === "run-at") {
      if (VALID_RUN_AT.has(val)) {
        result.runAt = val;
      }
    } else if (key === "allframes" || key === "all-frames") {
      result.allFrames = val === "" || val === "true" || val === "1" || val === "yes";
    } else if (key === "opentabs" || key === "open-tabs") {
      result.openTabs = val === "" || val === "true" || val === "1" || val === "yes";
    }
  }

  return result;
}

const PAIRING_GUIDANCE =
  "Run aslan --web, open the control panel, and click Copy Chrome link (single-use, valid for 5 minutes).";

/**
 * Validate an explicit `(baseUrl, token)` pair for manual Chrome pairing.
 * Accepts ONLY loopback origins and one-time `pair_` tokens.
 *
 * @param {string} rawBaseUrl
 * @param {string} rawToken
 * @returns {{ ok: true, baseUrl: string, token: string } | { ok: false, error: string }}
 */
export function validateManualPairingInput(rawBaseUrl, rawToken) {
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(rawBaseUrl || DEFAULT_BASE_URL);
  } catch (err) {
    return { ok: false, error: err?.message || "Aslan only connects to local loopback addresses (127.0.0.1, localhost, [::1])." };
  }

  const token = String(rawToken ?? "").trim();
  if (!token) {
    return { ok: false, error: `Missing Chrome pairing token. ${PAIRING_GUIDANCE}` };
  }
  if (isChromeToken(token)) {
    return {
      ok: false,
      error: `Use a one-time Chrome pairing link (pair_ token), not an existing chrome_ credential. ${PAIRING_GUIDANCE}`,
    };
  }
  if (!isPairToken(token)) {
    return {
      ok: false,
      error: `Control panel links and tokens are no longer accepted here. ${PAIRING_GUIDANCE}`,
    };
  }
  return { ok: true, baseUrl, token };
}

/**
 * Parse a user-provided manual Chrome pairing string.
 * Accepts ONLY loopback addresses and a one-time `pair_` token:
 *   - a full loopback pairing URL (e.g. `http://127.0.0.1:4311/?token=pair_...`)
 *   - a loopback host:port URL without scheme (e.g. `127.0.0.1:4311/?token=pair_...`)
 *   - a `token=pair_...` query fragment or bare `pair_...` token (defaults to loopback `DEFAULT_BASE_URL`)
 *
 * Rejects non-loopback hosts, old unprefixed control panel tokens, `chrome_` tokens,
 * and URLs without a `pair_` token.
 *
 * @param {string} raw
 * @param {string} [defaultBaseUrl]
 * @returns {{ ok: true, baseUrl: string, token: string } | { ok: false, error: string }}
 */
export function parseConnectionInput(raw, defaultBaseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(raw ?? "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim();

  if (!trimmed) {
    return { ok: false, error: PAIRING_GUIDANCE };
  }

  let fallbackBase = DEFAULT_BASE_URL;
  try {
    fallbackBase = normalizeBaseUrl(defaultBaseUrl);
  } catch {
    fallbackBase = DEFAULT_BASE_URL;
  }

  // Handle explicit URLs (with scheme) or host:port URLs without scheme.
  const looksLikeLoopbackHostPort = /^(localhost|127\.0\.0\.1|\[::1\]):\d+/i.test(trimmed);
  const looksLikeAnyHostPort = /^[a-zA-Z0-9.-]+:\d+(\/|\?|#|$)/.test(trimmed);
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (looksLikeLoopbackHostPort || looksLikeAnyHostPort || hasScheme) {
    const candidate = looksLikeLoopbackHostPort || looksLikeAnyHostPort ? `http://${trimmed}` : trimmed;
    let url;
    try {
      url = new URL(candidate);
    } catch {
      return { ok: false, error: `Invalid Chrome pairing URL. ${PAIRING_GUIDANCE}` };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, error: "Only http:// and https:// loopback URLs are supported." };
    }
    if (url.username || url.password) {
      return { ok: false, error: "URLs with embedded credentials are not supported." };
    }
    if (!isLoopbackHost(url.hostname)) {
      return {
        ok: false,
        error: "Aslan only connects to local loopback addresses (127.0.0.1, localhost, [::1]).",
      };
    }

    let token = url.searchParams.get("token") || "";
    if (!token && url.hash) {
      const hashQuery = url.hash.replace(/^#/, "").replace(/^\?/, "");
      const hashParams = new URLSearchParams(hashQuery);
      token = hashParams.get("token") || "";
    }
    return validateManualPairingInput(url.origin, token);
  }

  // Handle `?token=...` or `token=...` fragments.
  if (/^\??token=/i.test(trimmed)) {
    const params = new URLSearchParams(trimmed.replace(/^\?/, ""));
    const token = (params.get("token") || "").trim();
    return validateManualPairingInput(fallbackBase, token);
  }

  // Bare token (cannot contain whitespace).
  if (/\s/.test(trimmed)) {
    return { ok: false, error: `Paste a valid Chrome pairing link. ${PAIRING_GUIDANCE}` };
  }

  return validateManualPairingInput(fallbackBase, trimmed);
}

/**
 * Validate an external web page sender (`chrome.runtime.onMessageExternal`) for
 * automatic Aslan control-panel detection and pairing confirmation.
 *
 * Accepts ONLY a top-level browser tab document (`frameId === 0`) on exact IPv4
 * loopback HTTP (`http://127.0.0.1` with any port, no embedded credentials) at
 * exact path `/`. Rejects extensions, iframes, workers, non-loopback hosts,
 * `localhost`/`[::1]`, `https://`, and non-root paths.
 *
 * @param {any} sender
 * @returns {{ ok: true, origin: string, tabId: number, windowId?: number } | { ok: false, error: string }}
 */
export function validateExternalPanelSender(sender) {
  if (!sender || typeof sender !== "object") {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (sender.id) {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (sender.frameId !== 0) {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (!sender.tab || typeof sender.tab !== "object" || !Number.isInteger(sender.tab.id) || sender.tab.id < 0) {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (typeof sender.url !== "string" || !sender.url.trim()) {
    return { ok: false, error: "unauthorized_sender" };
  }

  let parsed;
  try {
    parsed = new URL(sender.url);
  } catch {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/"
  ) {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (sender.origin !== undefined && sender.origin !== parsed.origin) {
    return { ok: false, error: "unauthorized_sender" };
  }
  if (typeof sender.tab.url === "string" && sender.tab.url.length > 0) {
    let tabParsed;
    try {
      tabParsed = new URL(sender.tab.url);
    } catch {
      return { ok: false, error: "unauthorized_sender" };
    }
    if (
      tabParsed.protocol !== "http:" ||
      tabParsed.hostname !== "127.0.0.1" ||
      tabParsed.username ||
      tabParsed.password ||
      tabParsed.origin !== parsed.origin ||
      tabParsed.pathname !== "/"
    ) {
      return { ok: false, error: "unauthorized_sender" };
    }
  }

  return {
    ok: true,
    origin: parsed.origin,
    tabId: sender.tab.id,
    ...(Number.isInteger(sender.tab.windowId) ? { windowId: sender.tab.windowId } : {}),
  };
}

/**
 * Validate a full one-time Chrome pairing link sent from the local control panel
 * via `aslan:pair`. Requires an explicit full `http://127.0.0.1` URL at `/` with
 * the exact same origin as the verified sender and a single valid `pair_` token.
 *
 * @param {unknown} rawLink
 * @param {string} senderOrigin
 * @returns {{ ok: true, baseUrl: string, token: string } | { ok: false, error: string }}
 */
export function validateExternalPairingLink(rawLink, senderOrigin) {
  if (typeof rawLink !== "string" || !rawLink.trim()) {
    return { ok: false, error: "invalid_pairing_link" };
  }
  if (typeof senderOrigin !== "string" || !senderOrigin) {
    return { ok: false, error: "unauthorized_sender" };
  }

  const trimmed = rawLink.trim();
  const rawPathMatch = /^http:\/\/[^/?#]+(\/[^?#]*)?/i.exec(trimmed);
  if (!rawPathMatch || rawPathMatch[1] !== "/") {
    return { ok: false, error: "invalid_pairing_link" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "invalid_pairing_link" };
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username ||
    parsed.password ||
    parsed.origin !== senderOrigin ||
    parsed.pathname !== "/"
  ) {
    return { ok: false, error: "invalid_pairing_link" };
  }

  const tokens = parsed.searchParams.getAll("token");
  if (tokens.length !== 1) {
    return { ok: false, error: "invalid_pairing_link" };
  }

  const checked = validateManualPairingInput(parsed.origin, tokens[0]);
  if (!checked.ok) {
    return { ok: false, error: "invalid_pairing_link" };
  }
  return checked;
}

/**
 * Split newline- or comma-separated Chrome match patterns into a clean deduplicated array.
 *
 * @param {string | string[]} raw
 * @returns {string[]}
 */
export function parseMatchPatterns(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw ?? "").split(/[\n,]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const pattern = String(item || "").trim();
    if (!pattern || seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
  }
  return out;
}

/**
 * Lightweight USER_SCRIPT relay bridge automatically injected at `document_start`
 * alongside MAIN-world scripts so MAIN-world scripts can use `localPipe` without
 * direct access to `chrome.runtime`.
 *
 * @returns {string}
 */
export function buildMainWorldPipeBridgeCode() {
  const portName = JSON.stringify(LOCAL_PIPE_PORT_NAME);
  const inEvent = JSON.stringify(LOCAL_PIPE_DOM_IN_EVENT);
  const outEvent = JSON.stringify(LOCAL_PIPE_DOM_OUT_EVENT);

  return [
    "(() => {",
    '  "use strict";',
    "  if (globalThis.__aslanLpBridgeInstalled) return;",
    "  globalThis.__aslanLpBridgeInstalled = true;",
    `  const PORT_NAME = ${portName};`,
    `  const IN_EVENT = ${inEvent};`,
    `  const OUT_EVENT = ${outEvent};`,
    "  let port = null;",
    "  let reconnectTimer = null;",
    "",
    "  const dispatchIn = (detail) => {",
    "    try {",
    '      if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {',
    "        window.dispatchEvent(new CustomEvent(IN_EVENT, { detail }));",
    "      }",
    "    } catch {}",
    "  };",
    "",
    "  const connect = () => {",
    '    if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.connect !== "function") return null;',
    "    if (port) return port;",
    "    try {",
    "      const p = chrome.runtime.connect({ name: PORT_NAME });",
    "      port = p;",
    "      p.onMessage.addListener((msg) => {",
    "        dispatchIn(msg);",
    "      });",
    "      p.onDisconnect.addListener(() => {",
    "        if (port === p) port = null;",
    "        if (!reconnectTimer) {",
    "          reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 1000);",
    "        }",
    "      });",
    "      return p;",
    "    } catch {",
    "      port = null;",
    "      return null;",
    "    }",
    "  };",
    "",
    '  if (typeof window !== "undefined") {',
    "    window.addEventListener(OUT_EVENT, (ev) => {",
    "      const detail = ev && ev.detail ? ev.detail : null;",
    "      if (!detail || typeof detail !== \"object\") return;",
    "      const reqId = detail.reqId;",
    "      const sendResponse = (res) => {",
    "        if (reqId) dispatchIn({ kind: \"localPipe:reply\", reqId, response: res });",
    "      };",
    '      if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") {',
    '        sendResponse({ ok: false, error: "Extension messaging unavailable" });',
    "        return;",
    "      }",
    "      try {",
    "        Promise.resolve(chrome.runtime.sendMessage(detail.message))",
    "          .then((res) => sendResponse(res ?? { ok: true }))",
    "          .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));",
    "      } catch (err) {",
    "        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });",
    "      }",
    "    });",
    "  }",
    "",
    "  connect();",
    "})();",
    "",
  ].join("\n");
}

/**
 * Wrap any generic user script with:
 *   - `aslan` runtime shim (`aslan.scriptId`, `aslan.notify(event, payload)`, `aslan.buffer.{push,get,clear}`)
 *   - `localPipe` loopback pipe shim (`localPipe.onMessage(fn)`, `localPipe.send(data)`, `localPipe.status()`)
 *
 * Each script executes inside its own IIFE with lexical `aslan` and `localPipe` bindings so
 * multiple scripts matching the same page never overwrite each other's `scriptId` or buffer,
 * and MAIN-world scripts never pollute `window` globals.
 *
 * @param {{ id: string, name?: string, code?: string, world?: string }} script
 * @returns {string}
 */
export function buildUserScriptCode(script) {
  const scriptId = String(script?.id ?? "");
  const userCode = String(script?.code ?? "");
  const isMainWorld = script?.world === "MAIN";
  const serializedId = JSON.stringify(scriptId);
  const portName = JSON.stringify(LOCAL_PIPE_PORT_NAME);
  const inEvent = JSON.stringify(LOCAL_PIPE_DOM_IN_EVENT);
  const outEvent = JSON.stringify(LOCAL_PIPE_DOM_OUT_EVENT);

  return [
    "(() => {",
    '  "use strict";',
    `  const __scriptId = ${serializedId};`,
    `  const __isMainWorld = ${isMainWorld ? "true" : "false"};`,
    '  const __storageKey = "__aslan_buf_v1_" + __scriptId;',
    `  const __lpPortName = ${portName};`,
    `  const __lpInEvent = ${inEvent};`,
    `  const __lpOutEvent = ${outEvent};`,
    "  let __memBuffer = [];",
    "",
    "  const __readBuffer = () => {",
    "    try {",
    '      if (typeof sessionStorage !== "undefined") {',
    "        const raw = sessionStorage.getItem(__storageKey);",
    "        if (!raw) return [];",
    "        const parsed = JSON.parse(raw);",
    "        if (Array.isArray(parsed)) {",
    "          __memBuffer = parsed;",
    "          return parsed;",
    "        }",
    "      }",
    "    } catch {}",
    "    return Array.isArray(__memBuffer) ? __memBuffer.slice() : [];",
    "  };",
    "",
    "  const __writeBuffer = (items) => {",
    "    __memBuffer = items.slice();",
    "    try {",
    '      if (typeof sessionStorage !== "undefined") {',
    "        let candidate = items;",
    "        while (candidate.length >= 0) {",
    "          try {",
    "            sessionStorage.setItem(__storageKey, JSON.stringify(candidate));",
    "            __memBuffer = candidate.slice();",
    "            return;",
    "          } catch {",
    "            if (candidate.length <= 1) {",
    "              try { sessionStorage.removeItem(__storageKey); } catch {}",
    "              return;",
    "            }",
    "            candidate = candidate.slice(Math.ceil(candidate.length / 2));",
    "          }",
    "        }",
    "      }",
    "    } catch {}",
    "  };",
    "",
    "  const __buffer = Object.freeze({",
    "    push(item, maxItems = 200) {",
    "      const parsedMax = Number(maxItems);",
    "      const cap = Number.isFinite(parsedMax) && parsedMax >= 1 ? Math.floor(parsedMax) : 200;",
    "      const items = __readBuffer();",
    "      items.push(item);",
    "      const trimmed = items.length > cap ? items.slice(-cap) : items;",
    "      __writeBuffer(trimmed);",
    "      return trimmed.length;",
    "    },",
    "    get(limit) {",
    "      const items = __readBuffer();",
    '      if (typeof limit === "number" && Number.isFinite(limit)) {',
    "        const count = Math.floor(limit);",
    "        if (count <= 0) return [];",
    "        return items.slice(-count);",
    "      }",
    "      return items.slice();",
    "    },",
    "    clear() {",
    "      __memBuffer = [];",
    "      try {",
    '        if (typeof sessionStorage !== "undefined") {',
    "          sessionStorage.removeItem(__storageKey);",
    "        }",
    "      } catch {}",
    "    },",
    "  });",
    "",
    "  const __notify = (event, payload) => {",
    "    const message = {",
    "      __aslan: true,",
    '      kind: "notify",',
    "      scriptId: __scriptId,",
    '      event: String(event || "event"),',
    '      url: typeof location !== "undefined" ? String(location.href || "") : "",',
    '      title: typeof document !== "undefined" ? String(document.title || "") : "",',
    "      payload: payload ?? {},",
    "    };",
    '    if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {',
    "      try {",
    "        return Promise.resolve(chrome.runtime.sendMessage(message));",
    "      } catch (err) {",
    '        return Promise.resolve({ ok: false, error: String(err && err.message ? err.message : err) });',
    "      }",
    "    }",
    '    return Promise.resolve({ ok: false, error: "chrome.runtime.sendMessage unavailable in this world" });',
    "  };",
    "",
    "  // --- localPipe (direct tab <-> localhost WebSocket pipe, bypasses aslan-cli) ---",
    "  const __lpListeners = new Set();",
    "  const __lpPending = new Map();",
    "  let __lpPort = null;",
    "  let __lpReconnectTimer = null;",
    "  let __lpDomHooked = false;",
    "  let __lpSeq = 0;",
    "",
    "  const __lpDeliver = (msg) => {",
    '    if (!msg || typeof msg !== "object") return;',
    '    if (msg.kind === "localPipe:reply" && msg.reqId && __lpPending.has(msg.reqId)) {',
    "      const resolve = __lpPending.get(msg.reqId);",
    "      __lpPending.delete(msg.reqId);",
    "      try { resolve(msg.response); } catch {}",
    "      return;",
    "    }",
    '    if (msg.kind !== "localPipe:message") return;',
    "    for (const fn of Array.from(__lpListeners)) {",
    "      try { fn(msg.data, msg.meta || {}); } catch {}",
    "    }",
    "  };",
    "",
    "  const __lpEnsureConnected = () => {",
    '    if (!__isMainWorld && typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.connect === "function") {',
    "      if (__lpPort) return;",
    "      try {",
    "        const p = chrome.runtime.connect({ name: __lpPortName });",
    "        __lpPort = p;",
    "        p.onMessage.addListener(__lpDeliver);",
    "        p.onDisconnect.addListener(() => {",
    "          if (__lpPort === p) __lpPort = null;",
    "          if (__lpListeners.size > 0 && !__lpReconnectTimer) {",
    "            __lpReconnectTimer = setTimeout(() => { __lpReconnectTimer = null; __lpEnsureConnected(); }, 1000);",
    "          }",
    "        });",
    "      } catch {}",
    "      return;",
    "    }",
    '    if (!__lpDomHooked && typeof window !== "undefined") {',
    "      __lpDomHooked = true;",
    "      window.addEventListener(__lpInEvent, (ev) => {",
    "        __lpDeliver(ev && ev.detail ? ev.detail : null);",
    "      });",
    "    }",
    "  };",
    "",
    "  const __lpRpc = (message) => {",
    '    if (!__isMainWorld && typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {',
    "      try {",
    "        return Promise.resolve(chrome.runtime.sendMessage(message));",
    "      } catch (err) {",
    '        return Promise.resolve({ ok: false, error: String(err && err.message ? err.message : err) });',
    "      }",
    "    }",
    '    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {',
    "      __lpEnsureConnected();",
    "      const reqId = __scriptId + ':' + (++__lpSeq) + ':' + Date.now();",
    "      return new Promise((resolve) => {",
    "        const timer = setTimeout(() => {",
    "          if (__lpPending.delete(reqId)) {",
    '            resolve({ ok: false, error: "localPipe bridge timeout" });',
    "          }",
    "        }, 5000);",
    "        __lpPending.set(reqId, (res) => { clearTimeout(timer); resolve(res); });",
    "        window.dispatchEvent(new CustomEvent(__lpOutEvent, { detail: { reqId, message } }));",
    "      });",
    "    }",
    '    return Promise.resolve({ ok: false, error: "localPipe unavailable in this context" });',
    "  };",
    "",
    "  const localPipe = Object.freeze({",
    "    onMessage(handler) {",
    '      if (typeof handler !== "function") return () => {};',
    "      __lpListeners.add(handler);",
    "      __lpEnsureConnected();",
    "      return () => { __lpListeners.delete(handler); };",
    "    },",
    "    send(data) {",
    "      return __lpRpc({",
    "        __aslan: true,",
    '        kind: "localPipe:send",',
    "        scriptId: __scriptId,",
    "        data,",
    "      });",
    "    },",
    "    status() {",
    "      return __lpRpc({",
    "        __aslan: true,",
    '        kind: "localPipe:status",',
    "        scriptId: __scriptId,",
    "      });",
    "    },",
    "  });",
    "",
    "  const aslan = Object.freeze({",
    "    scriptId: __scriptId,",
    "    notify: __notify,",
    "    buffer: __buffer,",
    "  });",
    "",
    "  if (!__isMainWorld) {",
    "    try { globalThis.aslan = aslan; } catch {}",
    "    try { globalThis.localPipe = localPipe; } catch {}",
    "  }",
    "",
    "  // --- User Script ---",
    userCode,
    "})();",
    "",
  ].join("\n");
}

const RESTRICTED_TAB_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
  "view-source:",
];

/**
 * Returns true when a tab URL points to an internal/restricted browser scheme
 * where page inspection or script execution must be blocked cleanly.
 *
 * @param {string | undefined | null} url
 * @returns {boolean}
 */
export function isRestrictedTabUrl(url) {
  const normalized = String(url || "").trim().toLowerCase();
  if (!normalized) return true;
  return RESTRICTED_TAB_URL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

const CONTROL_FLOW_KEYWORDS = new Set(["if", "for", "while", "with", "catch", "switch"]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "void",
  "delete",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function isIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

/**
 * Prepare a JavaScript snippet for `chrome.userScripts.execute(...)`.
 *
 * Chrome's `userScripts.execute` evaluates a classic script's completion value (and
 * awaits a returned Promise). Snippets that use top-level `return` or `await` are
 * invalid as raw classic scripts, so this helper wraps only those snippets in an
 * async IIFE while leaving expressions, multi-statement completion scripts, and
 * self-invoking functions intact.
 *
 * @param {string} rawCode
 * @returns {string}
 */
export function prepareTabScriptCode(rawCode) {
  const code = String(rawCode ?? "");
  const trimmed = code.trim();
  if (!trimmed) return code;

  const len = code.length;
  /** @type {Array<{ beforeParen: string, isIdentBeforeParen: boolean }>} */
  const parenStack = [];
  /** @type {Array<{ isFunctionBody: boolean }>} */
  const braceStack = [];
  /** @type {Array<{ parenDepth: number, braceDepth: number }>} */
  const arrowExprStack = [];

  let fnDepth = 0;
  let hasTopLevelReturn = false;
  let hasTopLevelAwait = false;
  let firstToken = "";
  let topLevelSemicolonsBeforeLastToken = 0;
  let lastTokenEnd = 0;

  let prevToken = "";
  let prevTokenKind = "none"; // "none" | "ident" | "number" | "string" | "punct"
  let lastClosedParenMeta = null;
  let pendingArrowExpr = false;

  const popEndedArrowExprs = (atDelimiter) => {
    while (arrowExprStack.length > 0) {
      const top = arrowExprStack[arrowExprStack.length - 1];
      const depthDropped =
        parenStack.length < top.parenDepth || braceStack.length < top.braceDepth;
      const hitSeparator =
        atDelimiter &&
        parenStack.length === top.parenDepth &&
        braceStack.length === top.braceDepth;
      if (depthDropped || hitSeparator) {
        arrowExprStack.pop();
        fnDepth = Math.max(0, fnDepth - 1);
      } else {
        break;
      }
    }
  };

  let i = 0;
  while (i < len) {
    const ch = code[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }

    // If the previous token was `=>` and this token is NOT `{`, enter an expression-body arrow scope.
    if (pendingArrowExpr) {
      pendingArrowExpr = false;
      if (ch !== "{") {
        arrowExprStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length });
        fnDepth += 1;
      }
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      if (!firstToken) firstToken = "<string>";
      prevToken = "<string>";
      prevTokenKind = "string";
      lastTokenEnd = i;
      continue;
    }

    // Template literals
    if (ch === "`") {
      i += 1;
      let exprDepth = 0;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          exprDepth += 1;
          i += 2;
          continue;
        }
        if (exprDepth > 0 && code[i] === "}") {
          exprDepth -= 1;
          i += 1;
          continue;
        }
        if (exprDepth === 0 && code[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      if (!firstToken) firstToken = "<template>";
      prevToken = "<template>";
      prevTokenKind = "string";
      lastTokenEnd = i;
      continue;
    }

    // Regex literal heuristic
    if (ch === "/") {
      const canStartRegex =
        prevTokenKind === "none" ||
        (prevTokenKind === "punct" &&
          prevToken !== ")" &&
          prevToken !== "]" &&
          prevToken !== "++" &&
          prevToken !== "--") ||
        (prevTokenKind === "ident" && REGEX_PRECEDING_KEYWORDS.has(prevToken));
      if (canStartRegex) {
        i += 1;
        let inCharClass = false;
        while (i < len) {
          if (code[i] === "\\") {
            i += 2;
            continue;
          }
          if (code[i] === "[") {
            inCharClass = true;
          } else if (code[i] === "]") {
            inCharClass = false;
          } else if (!inCharClass && code[i] === "/") {
            i += 1;
            while (i < len && isIdentStart(code[i])) i += 1;
            break;
          } else if (code[i] === "\n") {
            break;
          }
          i += 1;
        }
        if (!firstToken) firstToken = "<regex>";
        prevToken = "<regex>";
        prevTokenKind = "string";
        lastTokenEnd = i;
        continue;
      }
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(code[i])) i += 1;
      const ident = code.slice(start, i);

      // Peek next non-whitespace char to skip object property keys like `{ return: 1 }`.
      let j = i;
      while (j < len && (code[j] === " " || code[j] === "\t" || code[j] === "\r" || code[j] === "\n")) {
        j += 1;
      }
      const isPropertyKey = code[j] === ":";
      const isMemberProp = prevToken === ".";

      if (!firstToken) firstToken = ident;

      if (fnDepth === 0 && !isMemberProp && !isPropertyKey) {
        if (ident === "return") {
          hasTopLevelReturn = true;
        } else if (ident === "await") {
          hasTopLevelAwait = true;
        }
      }

      prevToken = ident;
      prevTokenKind = "ident";
      lastTokenEnd = i;
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      i += 1;
      while (i < len && (isIdentPart(code[i]) || code[i] === ".")) i += 1;
      if (!firstToken) firstToken = "<number>";
      prevToken = "<number>";
      prevTokenKind = "number";
      lastTokenEnd = i;
      continue;
    }

    // Arrow `=>`
    if (ch === "=" && code[i + 1] === ">") {
      i += 2;
      if (!firstToken) firstToken = "=>";
      prevToken = "=>";
      prevTokenKind = "punct";
      pendingArrowExpr = true;
      lastTokenEnd = i;
      continue;
    }

    // Double-char increment/decrement for regex heuristic
    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      const tok = code.slice(i, i + 2);
      i += 2;
      if (!firstToken) firstToken = tok;
      prevToken = tok;
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === "(") {
      parenStack.push({
        beforeParen: prevToken,
        isIdentBeforeParen: prevTokenKind === "ident",
      });
      i += 1;
      if (!firstToken) firstToken = "(";
      prevToken = "(";
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === ")") {
      lastClosedParenMeta = parenStack.pop() || null;
      popEndedArrowExprs(false);
      i += 1;
      if (!firstToken) firstToken = ")";
      prevToken = ")";
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === "{") {
      let isFunctionBody = false;
      if (prevToken === "=>") {
        isFunctionBody = true;
      } else if (prevToken === ")" && lastClosedParenMeta) {
        if (
          lastClosedParenMeta.beforeParen === "function" ||
          (lastClosedParenMeta.isIdentBeforeParen &&
            !CONTROL_FLOW_KEYWORDS.has(lastClosedParenMeta.beforeParen))
        ) {
          isFunctionBody = true;
        }
      }
      braceStack.push({ isFunctionBody });
      if (isFunctionBody) fnDepth += 1;
      i += 1;
      if (!firstToken) firstToken = "{";
      prevToken = "{";
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === "}") {
      const closed = braceStack.pop();
      if (closed?.isFunctionBody) {
        fnDepth = Math.max(0, fnDepth - 1);
      }
      popEndedArrowExprs(false);
      i += 1;
      if (!firstToken) firstToken = "}";
      prevToken = "}";
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === ";") {
      popEndedArrowExprs(true);
      if (fnDepth === 0 && parenStack.length === 0 && braceStack.length === 0) {
        let k = i + 1;
        while (k < len) {
          const c = code[k];
          if (c === " " || c === "\t" || c === "\r" || c === "\n") {
            k += 1;
            continue;
          }
          if (c === "/" && code[k + 1] === "/") {
            k += 2;
            while (k < len && code[k] !== "\n") k += 1;
            continue;
          }
          if (c === "/" && code[k + 1] === "*") {
            k += 2;
            while (k < len && !(code[k] === "*" && code[k + 1] === "/")) k += 1;
            k = Math.min(len, k + 2);
            continue;
          }
          break;
        }
        if (k < len) {
          topLevelSemicolonsBeforeLastToken += 1;
        }
      }
      i += 1;
      if (!firstToken) firstToken = ";";
      prevToken = ";";
      prevTokenKind = "punct";
      lastTokenEnd = i;
      continue;
    }

    if (ch === ",") {
      popEndedArrowExprs(true);
    }

    i += 1;
    if (!firstToken) firstToken = ch;
    prevToken = ch;
    prevTokenKind = "punct";
    lastTokenEnd = i;
  }

  if (hasTopLevelReturn) {
    return `(async () => {\n${code}\n})()`;
  }

  if (hasTopLevelAwait) {
    if (firstToken === "await" && topLevelSemicolonsBeforeLastToken === 0) {
      const beforeEnd = code.slice(0, lastTokenEnd);
      const afterEnd = code.slice(lastTokenEnd);
      const expr = prevToken === ";" ? beforeEnd.slice(0, -1) : beforeEnd;
      return `(async () => (\n${expr}${afterEnd}\n))()`;
    }
    return `(async () => {\n${code}\n})()`;
  }

  return code;
}
