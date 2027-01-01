/**
 * Aslan Chrome Extension — Manifest V3 Background Service Worker.
 *
 * Manages local daemon connectivity (standard Aslan JSON-RPC 2.0 WebSocket at
 * `/aslan/ws` plus script/event HTTP endpoints), syncs generic user scripts into
 * Chrome via `chrome.userScripts`, relays `aslan.notify(...)` messages from matched
 * pages to the local Aslan daemon, and maintains the pending-events action badge & toasts.
 */

import { POLICY, getPolicy } from "./lib/script-policy.js";
import { approveScript, approvedScripts, createReviewQueue } from "./lib/script-review.js";
import { buildRecipeStopCode, isBuiltinRecipeScriptId } from "./lib/recipes.js";
import { AslanRpcClient } from "./lib/aslan-ws.js";
import {
  DEFAULT_BASE_URL,
  DEFAULT_PIPE_WS_URL,
  LOCAL_PIPE_PORT_NAME,
  buildMainWorldPipeBridgeCode,
  buildUserScriptCode,
  isChromeToken,
  isPairToken,
  isRestrictedTabUrl,
  normalizeBaseUrl,
  parseConnectionInput,
  parseScriptDirectives,
  redactTokenText,
  validateExternalPairingLink,
  validateExternalPanelSender,
  validateLoopbackWsUrl,
  validateManualPairingInput,
} from "./lib/shim.js";

const reviews = createReviewQueue();
// The daemon stops waiting after 45s. Reserve time for execution and the reply.
const REVIEW_MS = 35_000;
const ALARM_NAME = "aslan-sync-poll";
const NATIVE_HOST_NAME = "dev.aslan.bridge";
const ACTIVE_POLL_MS = 3000;
const SCRIPT_ID_PREFIX = "aslan:";
const MAIN_PIPE_BRIDGE_ID = "aslan:__lp_bridge";
const MAX_NOTIFIED_IDS = 100;
const MAX_PIPE_RECENT_MESSAGES = 15;
const OFFSCREEN_URL = "offscreen.html";
const RPC_ERR_STALE_GENERATION = -32006;
const DISCONNECT_TIMEOUT_MS = 3000;
const PAIR_REQUEST_TTL_MS = 5 * 60 * 1000;

const LEGACY_TOKEN_CLEARED_NOTICE =
  "Previous control panel token was cleared for security. Run aslan --web, open the control panel, and click Copy Chrome link to reconnect (single-use, valid for 5 minutes).";
const REVOKED_CREDENTIAL_NOTICE =
  "Your Chrome connection expired or was revoked. Run aslan --web, open the control panel, and click Copy Chrome link to reconnect (single-use, valid for 5 minutes).";
const OUTDATED_NATIVE_HOST_NOTICE =
  "Local Aslan native host returned an unsupported credential. Update Aslan, or run aslan --web, open the control panel, and click Copy Chrome link (single-use, valid for 5 minutes).";

const ALLOWED_POPUP_RPC_METHODS = new Set([
  "thread.list",
  "turn.start",
  "turn.cancel",
  "thread.subscribe",
]);

const DEFAULT_READ_PAGE_MAX_CHARS = 8000;
const MAX_READ_PAGE_CHARS = 100000;

/**
 * Generic browser consumer tools advertised during `auth.verify` and executed
 * on demand via standard Aslan JSON-RPC `consumer.tool.call` (gated by the local
 * owner's `allow_consumer_tools` policy in `policy-kernel`).
 */
const BROWSER_TOOLS = [
  {
    name: "browser_list_tabs",
    description:
      "List open browser tabs (tabId, windowId, active, title, url, status). Optionally filter tabs whose URL contains urlIncludes.",
    access: "read",
    inputSchema: {
      type: "object",
      properties: {
        urlIncludes: {
          type: "string",
          description: "Optional case-insensitive substring to filter tabs by URL.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_read_page",
    description:
      "Read the title, URL, and visible text content of a browser tab (truncated to maxChars, default 8000). Defaults to the active tab in the last focused window.",
    access: "read",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "integer",
          description: "Optional Chrome tab ID. Omit to read the active tab in the last focused window.",
        },
        maxChars: {
          type: "integer",
          description: "Maximum visible text characters to return (default 8000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_run_script",
    description:
      "Run a script in a browser tab subject to the user’s script permissions. Returns per-frame results. Do not retry a declined request.",
    access: "write",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript code snippet to execute inside the target tab.",
        },
        tabId: {
          type: "integer",
          description: "Optional Chrome tab ID. Omit to target the active tab in the last focused window.",
        },
        world: {
          type: "string",
          enum: ["USER_SCRIPT", "MAIN"],
          description: "Execution world: USER_SCRIPT (default) or MAIN.",
        },
        allFrames: {
          type: "boolean",
          description: "When true, run in all frames of the target tab (default false).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

const STORAGE_KEYS = {
  connected: "aslan_connected",
  manualDisconnect: "aslan_manual_disconnect",
  baseUrl: "aslan_baseUrl",
  token: "aslan_token",
  reconnectNotice: "aslan_reconnect_notice",
  lastRevision: "aslan_lastRevision",
  lastSyncAt: "aslan_lastSyncAt",
  lastSyncError: "aslan_lastSyncError",
  scriptErrors: "aslan_scriptErrors",
  notifiedEventIds: "aslan_notifiedEventIds",
  lastPipeWsUrl: "aslan_lastPipeWsUrl",
};

const SESSION_WATCHED_TABS_KEY = "aslan_watched_tabs";

let syncInFlight = null;
let cachedOverview = null;
let cachedPendingCount = 0;
let offscreenCreateInFlight = null;
let connectionEpoch = 0;
let pairOpenInFlight = false;
/**
 * Ephemeral in-memory pending pairing confirmation from the local control panel.
 * Never persisted to chrome.storage or placed in URLs.
 */
let pendingPair = null;
/** @type {AslanRpcClient | null} */
let rpcClient = null;
let rpcClientKey = "";

/** @type {Map<number, any>} */
const pipeStatesByTab = new Map();
/** @type {Map<number, { tabId: number, scriptId: string, recipeId: string, origin: string, startedAt: number }>} */
const watchedTabsByTab = new Map();
let watchedTabsLoaded = false;

function urlMatchesOriginPattern(rawUrl, originPattern) {
  if (typeof rawUrl !== "string" || typeof originPattern !== "string") return false;
  try {
    const parsedUrl = new URL(rawUrl);
    const parsedOrigin = new URL(originPattern.replace(/\*$/, ""));
    return (
      parsedUrl.protocol === parsedOrigin.protocol &&
      parsedUrl.hostname.toLowerCase() === parsedOrigin.hostname.toLowerCase()
    );
  } catch {
    return false;
  }
}

async function ensureWatchedTabsLoaded() {
  if (watchedTabsLoaded) return;
  watchedTabsLoaded = true;
  if (!chrome?.storage?.session?.get) return;
  try {
    const data = await chrome.storage.session.get(SESSION_WATCHED_TABS_KEY);
    const saved = data?.[SESSION_WATCHED_TABS_KEY];
    if (saved && typeof saved === "object") {
      for (const [k, entry] of Object.entries(saved)) {
        const tabId = Number(k);
        if (
          Number.isInteger(tabId) &&
          entry &&
          typeof entry.scriptId === "string" &&
          typeof entry.origin === "string"
        ) {
          watchedTabsByTab.set(tabId, { ...entry, tabId });
        }
      }
    }
  } catch {
    // Ignore session storage load errors.
  }
}

async function persistWatchedTabs() {
  if (!chrome?.storage?.session?.set) return;
  try {
    const obj = {};
    for (const [tabId, entry] of watchedTabsByTab.entries()) {
      obj[String(tabId)] = entry;
    }
    await chrome.storage.session.set({ [SESSION_WATCHED_TABS_KEY]: obj });
  } catch {
    // Ignore session storage write errors.
  }
}

async function executeStopInTabBestEffort(tabId, scriptId) {
  if (!chrome?.userScripts || typeof chrome.userScripts.execute !== "function") return;
  try {
    await chrome.userScripts.execute({
      target: { tabId },
      world: "USER_SCRIPT",
      js: [{ code: buildRecipeStopCode(scriptId) }],
    });
  } catch {
    // Tab may already be closed, navigated, or have no running script.
  }
}

async function hasOriginPermission(originPattern) {
  if (!chrome?.permissions || typeof chrome.permissions.contains !== "function") {
    return false;
  }
  try {
    return Boolean(await chrome.permissions.contains({ origins: [originPattern] }));
  } catch {
    return false;
  }
}

async function isTabWatchedForScript(tabId, scriptId, tabUrl) {
  if (typeof tabId !== "number" || !scriptId) return false;
  await ensureWatchedTabsLoaded();
  const entry = watchedTabsByTab.get(tabId);
  if (!entry || entry.scriptId !== scriptId) return false;
  const cfg = await getConfig();
  if (!cfg.connected) return false;
  if (tabUrl && !urlMatchesOriginPattern(tabUrl, entry.origin)) return false;
  return hasOriginPermission(entry.origin);
}

async function stopWatchedTab(tabId, { syncIfEmpty = true } = {}) {
  await ensureWatchedTabsLoaded();
  const entry = watchedTabsByTab.get(tabId);
  if (!entry) return false;
  watchedTabsByTab.delete(tabId);
  await persistWatchedTabs();
  await executeStopInTabBestEffort(tabId, entry.scriptId);

  if (syncIfEmpty) {
    const stillUsed = Array.from(watchedTabsByTab.values()).some(
      (item) => item.scriptId === entry.scriptId,
    );
    if (!stillUsed) {
      const cfg = await getConfig();
      if (cfg.connected) {
        try {
          await apiFetch("/api/ext/scripts/toggle", {
            method: "POST",
            body: { id: entry.scriptId, enabled: false },
            config: cfg,
          });
        } catch {
          // Best-effort disable on daemon.
        }
        await syncScriptsFromDaemon({ force: true }).catch(() => {});
      }
    }
  }
  return true;
}

async function stopAllWatchedTabs({ sync = false } = {}) {
  await ensureWatchedTabsLoaded();
  const entries = Array.from(watchedTabsByTab.values());
  watchedTabsByTab.clear();
  await persistWatchedTabs();
  for (const entry of entries) {
    await executeStopInTabBestEffort(entry.tabId, entry.scriptId);
  }
  if (sync) {
    await syncScriptsFromDaemon({ force: true }).catch(() => {});
  }
}

async function pruneInactiveWatchedTabs(enabledScriptIds) {
  await ensureWatchedTabsLoaded();
  const stale = [];
  for (const entry of watchedTabsByTab.values()) {
    if (!enabledScriptIds.has(entry.scriptId)) {
      stale.push(entry);
    }
  }
  if (stale.length === 0) return;
  for (const entry of stale) {
    watchedTabsByTab.delete(entry.tabId);
  }
  await persistWatchedTabs();
  for (const entry of stale) {
    await executeStopInTabBestEffort(entry.tabId, entry.scriptId);
  }
}
/** @type {Map<number, Array<{ data: any, meta: any }>>} */
const pipeRecentByTab = new Map();
/** @type {Map<number, Set<chrome.runtime.Port>>} */
const pipePortsByTab = new Map();

/**
 * Returns true when Chrome's `userScripts` API is enabled for this extension.
 * Chrome requires the user to enable "Allow User Scripts" in extension details.
 */
function isUserScriptsAvailable() {
  try {
    return Boolean(chrome?.userScripts && typeof chrome.userScripts.register === "function");
  } catch {
    return false;
  }
}

/**
 * Clear any legacy unprefixed control panel secrets, stray `pair_` tokens, or
 * non-loopback daemon URLs left in extension storage (for example after upgrading
 * from versions prior to 0.1.4) and record an actionable reconnect notice.
 */
async function sanitizeStoredCredentials() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.connected,
    STORAGE_KEYS.baseUrl,
    STORAGE_KEYS.token,
  ]);
  const connected = Boolean(data[STORAGE_KEYS.connected]);
  const rawToken = typeof data[STORAGE_KEYS.token] === "string" ? data[STORAGE_KEYS.token].trim() : "";
  const rawBaseUrl = typeof data[STORAGE_KEYS.baseUrl] === "string" ? data[STORAGE_KEYS.baseUrl].trim() : "";

  let baseUrlValid = true;
  if (rawBaseUrl) {
    try {
      normalizeBaseUrl(rawBaseUrl);
    } catch {
      baseUrlValid = false;
    }
  }

  const hasNonChromeToken = Boolean(rawToken) && !isChromeToken(rawToken);
  const connectedInvalid = connected && (!isChromeToken(rawToken) || !baseUrlValid);
  const hasInvalidBaseUrl = Boolean(rawBaseUrl) && !baseUrlValid;

  if (!hasNonChromeToken && !connectedInvalid && !hasInvalidBaseUrl) {
    return { cleared: false };
  }

  connectionEpoch += 1;
  closeRpcClient();
  await unregisterAllAslanScripts();
  await clearConfig();
  await setBadgeCount(0);
  if (hasNonChromeToken || connectedInvalid) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.reconnectNotice]: LEGACY_TOKEN_CLEARED_NOTICE,
    });
  }
  return { cleared: true };
}

async function getConfig() {
  await sanitizeStoredCredentials();
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.connected,
    STORAGE_KEYS.baseUrl,
    STORAGE_KEYS.token,
    STORAGE_KEYS.reconnectNotice,
    STORAGE_KEYS.lastRevision,
    STORAGE_KEYS.lastSyncAt,
    STORAGE_KEYS.lastSyncError,
    STORAGE_KEYS.scriptErrors,
  ]);
  return {
    connected: Boolean(data[STORAGE_KEYS.connected]),
    baseUrl: data[STORAGE_KEYS.baseUrl] || DEFAULT_BASE_URL,
    token: data[STORAGE_KEYS.token] || "",
    reconnectNotice: data[STORAGE_KEYS.reconnectNotice] || "",
    lastRevision: typeof data[STORAGE_KEYS.lastRevision] === "number" ? data[STORAGE_KEYS.lastRevision] : null,
    lastSyncAt: data[STORAGE_KEYS.lastSyncAt] || null,
    lastSyncError: data[STORAGE_KEYS.lastSyncError] || "",
    scriptErrors: data[STORAGE_KEYS.scriptErrors] || {},
  };
}

async function saveConfig({ connected, baseUrl, token }) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const trimmedToken = String(token || "").trim();
  if ((connected || trimmedToken) && !isChromeToken(trimmedToken)) {
    throw new Error("Only Chrome-scoped credentials (chrome_) can be stored.");
  }
  const previous = await getConfig();
  if (previous.token !== trimmedToken || previous.baseUrl !== normalizedBaseUrl) {
    await chrome.storage.local.remove(POLICY);
  }
  await chrome.storage.local.remove([STORAGE_KEYS.reconnectNotice]);
  await chrome.storage.local.set({
    [STORAGE_KEYS.connected]: Boolean(connected),
    [STORAGE_KEYS.baseUrl]: normalizedBaseUrl,
    [STORAGE_KEYS.token]: trimmedToken,
  });
}

async function clearConfig() {
  closeRpcClient();
  cachedOverview = null;
  cachedPendingCount = 0;
  await chrome.storage.local.remove([
    POLICY,
    STORAGE_KEYS.connected,
    STORAGE_KEYS.baseUrl,
    STORAGE_KEYS.token,
    STORAGE_KEYS.reconnectNotice,
    STORAGE_KEYS.lastRevision,
    STORAGE_KEYS.lastSyncAt,
    STORAGE_KEYS.lastSyncError,
    STORAGE_KEYS.scriptErrors,
    STORAGE_KEYS.notifiedEventIds,
  ]);
}

async function handleRevokedCredential(revokedToken, notice = REVOKED_CREDENTIAL_NOTICE) {
  const current = await chrome.storage.local.get([STORAGE_KEYS.connected, STORAGE_KEYS.token]);
  const storedToken = typeof current[STORAGE_KEYS.token] === "string" ? current[STORAGE_KEYS.token].trim() : "";
  if (revokedToken && storedToken && storedToken !== revokedToken) {
    return false;
  }
  if (!current[STORAGE_KEYS.connected] && !storedToken) {
    return false;
  }
  connectionEpoch += 1;
  clearPendingPair();
  await chrome.storage.local.set({ [STORAGE_KEYS.manualDisconnect]: true });
  closeRpcClient();
  await stopAllWatchedTabs({ sync: false });
  await unregisterAllAslanScripts();
  await clearConfig();
  await chrome.storage.local.set({ [STORAGE_KEYS.reconnectNotice]: notice });
  await setBadgeCount(0);
  chrome.runtime.sendMessage({ type: "aslan:authRevoked", message: notice }).catch(() => {});
  return true;
}

function closeRpcClient() {
  reviews.cancelIf(() => true, "disconnected");
  if (rpcClient) {
    try {
      rpcClient.close();
    } catch {}
    rpcClient = null;
  }
  rpcClientKey = "";
}

/**
 * Resolve an optional tabId to a Chrome tab object, defaulting to the active tab
 * in the last focused window.
 *
 * @param {unknown} rawTabId
 * @returns {Promise<{ ok: true, tab: chrome.tabs.Tab } | { ok: false, error: string }>}
 */
async function resolveTargetTab(rawTabId) {
  if (rawTabId !== undefined && rawTabId !== null && rawTabId !== "") {
    const tabId = Number(rawTabId);
    if (!Number.isInteger(tabId) || tabId < 0) {
      return { ok: false, error: "invalid_tab_id" };
    }
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || typeof tab.id !== "number") {
        return { ok: false, error: "tab_not_found" };
      }
      return { ok: true, tab };
    } catch {
      return { ok: false, error: "tab_not_found" };
    }
  }

  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!Array.isArray(tabs) || tabs.length === 0) {
    tabs = await chrome.tabs.query({ active: true });
  }
  const active = Array.isArray(tabs) ? tabs.find((t) => t && typeof t.id === "number") : null;
  if (!active) {
    return { ok: false, error: "no_active_tab" };
  }
  return { ok: true, tab: active };
}

/**
 * Execute one of the advertised generic `BROWSER_TOOLS` on behalf of an
 * authenticated Aslan `consumer.tool.call` request.
 *
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function handleBrowserToolCall(name, args = {}, {turnId} = {}) {
  const safeArgs = args && typeof args === "object" ? args : {};

  if (name === "browser_list_tabs") {
    if (!await chrome.permissions.contains({ permissions: ["tabs"] })) {
      return { ok: false, error: "Allow tab listing in Aslan’s Permissions tab first." };
    }
    const rawTabs = await chrome.tabs.query({});
    const filter =
      typeof safeArgs.urlIncludes === "string" && safeArgs.urlIncludes.trim()
        ? safeArgs.urlIncludes.trim().toLowerCase()
        : "";
    const tabs = [];
    for (const tab of rawTabs) {
      if (!tab || typeof tab.id !== "number") continue;
      const url = String(tab.url || "");
      if (filter && !url.toLowerCase().includes(filter)) continue;
      tabs.push({
        tabId: tab.id,
        windowId: typeof tab.windowId === "number" ? tab.windowId : null,
        active: Boolean(tab.active),
        title: String(tab.title || ""),
        url,
        status: String(tab.status || ""),
      });
    }
    return { ok: true, tabs, count: tabs.length };
  }

  if (name === "browser_read_page") {
    const resolved = await resolveTargetTab(safeArgs.tabId);
    if (!resolved.ok) return resolved;
    const { tab } = resolved;

    if (isRestrictedTabUrl(tab.url)) {
      return { ok: false, error: "restricted_tab_url" };
    }
    if (!tab.url) return { ok: false, error: "site_access_required" };
    const site = new URL(tab.url);
    if (!["https:", "http:"].includes(site.protocol) ||
        !await chrome.permissions.contains({ origins: [site.protocol + "//" + site.hostname + "/*"] })) {
      return { ok: false, error: "Allow this site in Aslan’s Permissions tab first." };
    }

    const rawMax = Number(safeArgs.maxChars);
    const maxChars =
      Number.isFinite(rawMax) && rawMax > 0
        ? Math.min(Math.floor(rawMax), MAX_READ_PAGE_CHARS)
        : DEFAULT_READ_PAGE_MAX_CHARS;

    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [maxChars, tab.url],
      func: (limit, expectedUrl) => {
        if (location.href !== expectedUrl) return null;
        const root = document.body || document.documentElement;
        const text = (root?.innerText || root?.textContent || "").replace(/\r\n/g, "\n").trim();
        return { title: document.title, url: location.href, text: text.slice(0, limit),
          truncated: text.length > limit, totalChars: text.length };
      },
    });
    if (!frames[0]?.result) return { ok: false, error: "page_unavailable" };
    const first = Array.isArray(frames) ? frames[0] : null;
    if (first?.error !== undefined) {
      return { ok: false, error: String(first.error) };
    }
    const payload = first?.result && typeof first.result === "object" ? first.result : {};
    const text = String(payload.text || "");
    return {
      ok: true,
      tabId: tab.id,
      url: String(payload.url || tab.url || ""),
      title: String(payload.title || tab.title || ""),
      text,
      truncated: Boolean(payload.truncated),
      totalChars: typeof payload.totalChars === "number" ? payload.totalChars : text.length,
    };
  }

  if (name === "browser_run_script") {
    const deadline = Date.now() + REVIEW_MS;
    const client = rpcClient;
    const session = client?.getAuthInfo();
    const isCurrent = () => client && client === rpcClient && client.isConnected() && client.getAuthInfo() === session;
    if (!isCurrent()) return {ok:false, error:"disconnected"};
    const code = typeof safeArgs.code === "string" ? safeArgs.code : "";
    if (!code.trim()) {
      return { ok: false, error: "missing_code" };
    }

    const rawWorld = safeArgs.world;
    let world = "USER_SCRIPT";
    if (rawWorld !== undefined && rawWorld !== null && rawWorld !== "") {
      if (rawWorld !== "USER_SCRIPT" && rawWorld !== "MAIN") {
        return { ok: false, error: "invalid_world" };
      }
      world = rawWorld;
    }

    const resolved = await resolveTargetTab(safeArgs.tabId);
    if (!resolved.ok) return resolved;
    const { tab } = resolved;

    if (isRestrictedTabUrl(tab.url)) {
      return { ok: false, error: "restricted_tab_url" };
    }
    if (!chrome?.userScripts || typeof chrome.userScripts.execute !== "function") {
      return { ok: false, error: "user_scripts_unavailable" };
    }

    const reviewed = await reviews.request({
      tab, code, world, allFrames: safeArgs.allFrames === true, turnId, isCurrent, deadline,
    });
    if (!reviewed.ok) return reviewed;
    const rawResults = reviewed.results;

    const results = Array.isArray(rawResults)
      ? rawResults.map((entry) => {
          const item = {
            frameId: typeof entry?.frameId === "number" ? entry.frameId : 0,
          };
          if (entry?.result !== undefined) {
            item.result = entry.result;
          }
          if (entry?.error !== undefined) {
            item.error = String(entry.error);
          }
          return item;
        })
      : [];

    return {
      ok: true,
      tabId: tab.id,
      url: String(tab.url || ""),
      title: String(tab.title || ""),
      results,
    };
  }

  return { ok: false, error: `unknown_tool: ${String(name || "")}` };
}

/**
 * Ensure the background worker holds an authenticated standard Aslan JSON-RPC 2.0
 * WebSocket connection (`ws://<baseUrl>/aslan/ws`) for the current configuration.
 *
 * @param {{ connected?: boolean, baseUrl?: string, token?: string } | null} [cfgOverride]
 * @returns {Promise<AslanRpcClient>}
 */
async function ensureRpcClient(cfgOverride = null) {
  const cfg = cfgOverride || (await getConfig());
  if (!cfg.connected) {
    closeRpcClient();
    throw new Error("Aslan extension is not connected.");
  }

  const baseUrl = normalizeBaseUrl(cfg.baseUrl || DEFAULT_BASE_URL);
  const token = String(cfg.token || "").trim();
  if (!isChromeToken(token)) {
    await sanitizeStoredCredentials();
    throw new Error(LEGACY_TOKEN_CLEARED_NOTICE);
  }
  const key = `${baseUrl}|${token}`;

  if (rpcClient && rpcClientKey !== key) {
    closeRpcClient();
  }

  if (!rpcClient) {
    const client = new AslanRpcClient({
      baseUrl,
      token,
      tools: BROWSER_TOOLS,
      onToolCall: handleBrowserToolCall,
      onAuthError: () => {
        if (client === rpcClient) {
          handleRevokedCredential(token, REVOKED_CREDENTIAL_NOTICE).catch(() => {});
        }
      },
    });
    client.onStateChange(({connected}) => {
      if (client === rpcClient) {
        if (!connected) reviews.cancelIf(() => true, "disconnected");
        chrome.runtime
          .sendMessage({ type: "aslan:connectionChanged", connected: Boolean(connected) })
          .catch(() => {});
      }
    });
    client.onNotification(({ method, params }) => {
      if (method === "turn.event") {
        if (["turn.cancelled", "turn.completed", "turn.failed", "turn.interrupted"].includes(params.type)) {
          reviews.cancelIf(item => item.turnId === params.turnId, "turn_ended");
        }
        chrome.runtime
          .sendMessage({ type: "aslan:turnEvent", event: params })
          .catch(() => {});
      } else if (method === "bridge.status") {
        chrome.runtime
          .sendMessage({ type: "aslan:bridgeStatus", status: params })
          .catch(() => {});
      }
    });
    rpcClient = client;
    rpcClientKey = key;
  }

  await rpcClient.connect();
  return rpcClient;
}

function isRedirectResponse(response) {
  return Boolean(
    response &&
      (response.redirected === true ||
        response.type === "opaqueredirect" ||
        (typeof response.status === "number" && response.status >= 300 && response.status < 400)),
  );
}

/**
 * Exchange a one-time `pair_` token at a loopback Aslan daemon (`POST /api/ext/pair`,
 * no redirects) for a persistent Chrome-scoped credential (`chrome_`).
 *
 * @param {string} baseUrl
 * @param {string} pairToken
 * @returns {Promise<string>}
 */
async function exchangePairingToken(baseUrl, pairToken) {
  const safeBaseUrl = normalizeBaseUrl(baseUrl);
  const trimmedPair = String(pairToken || "").trim();
  if (!isPairToken(trimmedPair)) {
    throw new Error(
      "Invalid Chrome pairing link. Run aslan --web, open the control panel, and click Copy Chrome link (single-use, valid for 5 minutes).",
    );
  }

  let response;
  try {
    response = await fetch(`${safeBaseUrl}/api/ext/pair`, {
      method: "POST",
      headers: { "X-Aslan-Token": trimmedPair },
      redirect: "error",
    });
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/redirect/i.test(msg)) {
      throw new Error("Pairing request was redirected and aborted.");
    }
    throw new Error(`Cannot reach Aslan at ${safeBaseUrl}. Make sure Aslan is running on this computer.`);
  }

  if (isRedirectResponse(response)) {
    throw new Error("Pairing request was redirected and aborted.");
  }

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok || (data && data.ok === false)) {
    const rawDetail = redactTokenText(data?.error || data?.message || "");
    if (response.status === 404 || response.status === 405) {
      throw new Error(
        "Your local Aslan app does not support one-time Chrome pairing. Update Aslan and restart it.",
      );
    }
    if (
      response.status === 410 ||
      /expired|used|consumed|spent|one.?time|replay/i.test(rawDetail)
    ) {
      throw new Error(
        "This Chrome link has expired or was already used. Open the Aslan control panel and click Copy Chrome link for a new 5-minute single-use link.",
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        "Pairing link was rejected (invalid, expired, or already used). Open the Aslan control panel and click Copy Chrome link for a new 5-minute single-use link.",
      );
    }
    throw new Error(rawDetail || `Pairing failed (${response.status} ${response.statusText}).`);
  }

  const chromeToken = typeof data?.token === "string" ? data.token.trim() : "";
  if (data?.ok !== true || !isChromeToken(chromeToken)) {
    throw new Error(
      "Aslan did not return a valid Chrome credential (chrome_). Update Aslan and try again.",
    );
  }

  return chromeToken;
}

function isPopupSender(sender) {
  return Boolean(
    sender &&
      sender.id === chrome.runtime.id &&
      sender.url === chrome.runtime.getURL("popup.html") &&
      (sender.frameId === undefined || sender.frameId === 0),
  );
}

function generatePairRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `pairreq_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function closeWindowBestEffort(windowId) {
  if (typeof windowId === "number" && chrome?.windows && typeof chrome.windows.remove === "function") {
    chrome.windows.remove(windowId).catch(() => {});
  }
}

function clearPendingPair({ closeFallbackWindow = false, notify = true } = {}) {
  const prev = pendingPair;
  pendingPair = null;
  if (!prev) return;
  if (prev.timer !== null) {
    clearTimeout(prev.timer);
    prev.timer = null;
  }
  prev.token = "";
  if (closeFallbackWindow && typeof prev.fallbackWindowId === "number") {
    closeWindowBestEffort(prev.fallbackWindowId);
  }
  if (notify) {
    chrome.runtime.sendMessage({ type: "aslan:pairCleared" }).catch(() => {});
  }
}

function getActivePendingPair() {
  if (!pendingPair) return null;
  if (Date.now() >= pendingPair.expiresAt && !pendingPair.confirming) {
    clearPendingPair({ closeFallbackWindow: false, notify: true });
    return null;
  }
  return pendingPair;
}

function buildPublicPendingPair(pair, cfg, senderTabId) {
  if (!pair) return null;
  const alreadyConnected = Boolean(cfg?.connected && isChromeToken(cfg?.token));
  let currentBaseUrl = "";
  if (alreadyConnected && cfg?.baseUrl) {
    try {
      currentBaseUrl = normalizeBaseUrl(cfg.baseUrl);
    } catch {
      currentBaseUrl = String(cfg.baseUrl || "");
    }
  }
  return {
    id: pair.id,
    baseUrl: pair.baseUrl,
    expiresAt: pair.expiresAt,
    confirming: Boolean(pair.confirming),
    alreadyConnected,
    currentBaseUrl,
    isFallbackWindow:
      pair.uiMode === "window" &&
      (typeof pair.fallbackTabId === "number" ? senderTabId === pair.fallbackTabId : true),
  };
}

async function openPairConfirmationUi(windowId) {
  if (chrome?.action && typeof chrome.action.openPopup === "function") {
    try {
      if (typeof windowId === "number") {
        await chrome.action.openPopup({ windowId });
      } else {
        await chrome.action.openPopup();
      }
      return { ok: true, mode: "popup", windowId: null, tabId: null };
    } catch {
      // Fall back to a dedicated extension popup window below.
    }
  }

  if (chrome?.windows && typeof chrome.windows.create === "function") {
    try {
      const win = await chrome.windows.create({
        url: chrome.runtime.getURL("popup.html"),
        type: "popup",
        width: 440,
        height: 620,
        focused: true,
      });
      const tabId =
        Array.isArray(win?.tabs) && typeof win.tabs[0]?.id === "number"
          ? win.tabs[0].id
          : null;
      return {
        ok: true,
        mode: "window",
        windowId: typeof win?.id === "number" ? win.id : null,
        tabId,
      };
    } catch {
      return { ok: false, error: "popup_unavailable" };
    }
  }

  return { ok: false, error: "popup_unavailable" };
}

/**
 * Exchange a verified one-time `pair_` token using the standard `/api/ext/pair`
 * flow, verify `/api/overview`, check against concurrent connection-state races,
 * cleanly replace any prior session, and bring up WebSocket + script sync.
 */
async function completePairingExchange({
  baseUrl,
  token,
  expectEpoch = null,
  checkStillActive = null,
}) {
  const prevCfg = await getConfig();
  const chromeToken = await exchangePairingToken(baseUrl, token);
  const chromeConfig = { baseUrl, token: chromeToken };
  const overview = await apiFetch("/api/overview", {
    config: chromeConfig,
    skipRevocationHandling: true,
  });

  const epochChanged = expectEpoch !== null && connectionEpoch !== expectEpoch;
  const inactive = typeof checkStillActive === "function" && !checkStillActive();
  if (epochChanged || inactive) {
    await revokeChromeTokenBestEffort(baseUrl, chromeToken);
    throw new Error("Connection state changed while connecting. Please try again.");
  }

  connectionEpoch += 1;
  if (
    prevCfg.connected &&
    isChromeToken(prevCfg.token) &&
    (prevCfg.token !== chromeToken || prevCfg.baseUrl !== baseUrl)
  ) {
    reviews.cancelIf(() => true, "disconnected");
    closeRpcClient();
    await stopAllWatchedTabs({ sync: false });
    await revokeChromeTokenBestEffort(prevCfg.baseUrl, prevCfg.token);
  }

  cachedOverview = overview;
  await chrome.storage.local.set({ [STORAGE_KEYS.manualDisconnect]: false });
  await saveConfig({
    connected: true,
    baseUrl,
    token: chromeToken,
  });
  await ensureRpcClient({
    connected: true,
    baseUrl,
    token: chromeToken,
  }).catch(() => {});
  ensurePollAlarm();
  await syncScriptsFromDaemon({ force: true });
  const status = await buildStatusPayload({ verifyOverview: false });
  return { ...status, overview };
}

/**
 * Notify the local Aslan daemon to revoke the current `chrome_` credential on disconnect.
 * Strictly best-effort: never blocks local cleanup if the daemon is offline or slow.
 *
 * @param {string} baseUrl
 * @param {string} token
 */
async function revokeChromeTokenBestEffort(baseUrl, token) {
  const trimmedToken = String(token || "").trim();
  if (!isChromeToken(trimmedToken)) return;

  let safeBaseUrl;
  try {
    safeBaseUrl = normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL);
  } catch {
    return;
  }

  /** @type {RequestInit} */
  const init = {
    method: "POST",
    headers: { "X-Aslan-Token": trimmedToken },
    redirect: "error",
  };
  let timer = null;
  if (typeof AbortController === "function") {
    const controller = new AbortController();
    init.signal = controller.signal;
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {}
    }, DISCONNECT_TIMEOUT_MS);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  try {
    await fetch(`${safeBaseUrl}/api/ext/disconnect`, init);
  } catch {
    // Best effort: daemon may already be offline.
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Call the local Aslan daemon HTTP API using a Chrome-scoped credential (`chrome_`).
 *
 * @param {string} path
 * @param {{ method?: string, body?: unknown, config?: { baseUrl: string, token: string }, skipRevocationHandling?: boolean }} [options]
 */
async function apiFetch(path, options = {}) {
  const cfg = options.config || (await getConfig());
  const baseUrl = normalizeBaseUrl(cfg.baseUrl || DEFAULT_BASE_URL);
  const token = String(cfg.token || "").trim();
  if (!isChromeToken(token)) {
    if (!options.skipRevocationHandling) {
      await sanitizeStoredCredentials();
    }
    throw new Error(LEGACY_TOKEN_CLEARED_NOTICE);
  }
  const headers = { "X-Aslan-Token": token };
  const init = {
    method: options.method || "GET",
    headers,
    redirect: "error",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }

  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, init);
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/redirect/i.test(msg)) {
      throw new Error("Connection request was redirected and aborted.");
    }
    throw new Error(`Cannot reach Aslan at ${baseUrl}: ${redactTokenText(msg)}`);
  }

  if (isRedirectResponse(response)) {
    throw new Error("Connection request was redirected and aborted.");
  }

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      if (!options.skipRevocationHandling) {
        await handleRevokedCredential(token, REVOKED_CREDENTIAL_NOTICE);
      }
      throw new Error(REVOKED_CREDENTIAL_NOTICE);
    }
    const detail = redactTokenText(
      data?.error || data?.message || `${response.status} ${response.statusText}`,
    );
    throw new Error(detail);
  }

  if (data && data.ok === false) {
    throw new Error(redactTokenText(data.error || "Aslan request failed."));
  }

  return data ?? { ok: true };
}

async function ensureUserScriptsWorld() {
  if (!isUserScriptsAvailable()) return false;
  if (typeof chrome.userScripts.configureWorld === "function") {
    try {
      await chrome.userScripts.configureWorld({ messaging: true });
    } catch {
      // Older Chrome builds may reject optional fields; continue cleanly.
    }
  }
  return true;
}

async function getRegisteredAslanScripts() {
  if (!isUserScriptsAvailable()) return [];
  try {
    const existing = await chrome.userScripts.getScripts();
    return existing.filter((item) => typeof item.id === "string" && item.id.startsWith(SCRIPT_ID_PREFIX));
  } catch {
    return [];
  }
}

async function unregisterAllAslanScripts() {
  if (!isUserScriptsAvailable()) return;
  try {
    const existing = await getRegisteredAslanScripts();
    if (existing.length > 0) {
      await chrome.userScripts.unregister({ ids: existing.map((item) => item.id) });
    }
  } catch {
    // Ignore errors when permission is disabled or no scripts exist.
  }
}

async function setBadgeCount(count) {
  cachedPendingCount = Math.max(0, Number(count) || 0);
  try {
    const {mode, allow} = await getPolicy();
    const auto = mode === "all" || (mode === "sites" && allow.length > 0);
    await chrome.action.setBadgeBackgroundColor({ color: auto ? "#b43c16" : "#6366f1" });
    await chrome.action.setBadgeText({
      text: auto ? "AUTO" : cachedPendingCount > 0 ? String(cachedPendingCount > 99 ? "99+" : cachedPendingCount) : "",
    });
  } catch {
    // Ignore badge API errors.
  }
}

async function markAndCheckNotified(eventId) {
  if (!eventId) return false;
  const data = await chrome.storage.local.get(STORAGE_KEYS.notifiedEventIds);
  const existing = Array.isArray(data[STORAGE_KEYS.notifiedEventIds])
    ? data[STORAGE_KEYS.notifiedEventIds]
    : [];
  if (existing.includes(eventId)) return true;
  const next = [...existing, eventId].slice(-MAX_NOTIFIED_IDS);
  await chrome.storage.local.set({ [STORAGE_KEYS.notifiedEventIds]: next });
  return false;
}

async function showPendingEventToast(eventRecord) {
  if (!eventRecord || eventRecord.status !== "pending") return;
  const alreadyNotified = await markAndCheckNotified(eventRecord.id);
  if (alreadyNotified) return;

  try {
    const scriptLabel = eventRecord.scriptName || eventRecord.scriptId || "Script";
    const eventLabel = eventRecord.event || "event";
    const context = eventRecord.title || eventRecord.url || "";
    const message = context ? `${eventLabel} — ${context}` : `${eventLabel} awaiting approval`;
    await chrome.notifications.create(`aslan-event:${eventRecord.id || Date.now()}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: `Aslan · ${scriptLabel}`,
      message,
      priority: 0,
    });
  } catch {
    // Notifications permission or OS toast may be suppressed.
  }
}

async function refreshEventsAndBadge(cfgOverride = null) {
  const cfg = cfgOverride || (await getConfig());
  if (!cfg.connected) {
    await setBadgeCount(0);
    return 0;
  }
  try {
    const res = await apiFetch("/api/ext/events", { config: cfg });
    const events = Array.isArray(res.events) ? res.events : [];
    const pending = events.filter((ev) => ev && ev.status === "pending");
    await setBadgeCount(pending.length);
    return pending.length;
  } catch {
    return cachedPendingCount;
  }
}

/**
 * Sync enabled user scripts from the local Aslan daemon into Chrome's `userScripts` registry.
 *
 * @param {{ force?: boolean }} [options]
 */
async function syncScriptsFromDaemon(options = {}) {
  const force = Boolean(options.force);
  if (syncInFlight) {
    return syncInFlight;
  }

  syncInFlight = (async () => {
    const cfg = await getConfig();
    if (!cfg.connected) {
      return { ok: false, skipped: true, reason: "disconnected" };
    }

    try {
      const res = await apiFetch("/api/ext/scripts", { config: cfg });
      const revision = typeof res.revision === "number" ? res.revision : null;
      const scripts = Array.isArray(res.scripts) ? res.scripts : [];
      const enabledScripts = (await approvedScripts(cfg, scripts)).filter(
        (s) => s && s.enabled && Array.isArray(s.matches) && s.matches.length > 0,
      );
      await pruneInactiveWatchedTabs(new Set(enabledScripts.map((s) => s.id)));

      if (!isUserScriptsAvailable()) {
        await chrome.storage.local.set({
          [STORAGE_KEYS.lastSyncAt]: new Date().toISOString(),
          [STORAGE_KEYS.lastSyncError]: "",
        });
        await refreshEventsAndBadge(cfg);
        return {
          ok: true,
          revision,
          registeredCount: 0,
          userScriptsAvailable: false,
        };
      }

      const existing = await getRegisteredAslanScripts();
      const hasMainScripts = enabledScripts.some((s) => s.world === "MAIN");
      const expectedIds = enabledScripts.map((s) => `${SCRIPT_ID_PREFIX}${s.id}`);
      if (hasMainScripts) {
        expectedIds.push(MAIN_PIPE_BRIDGE_ID);
      }
      expectedIds.sort();
      const existingIds = existing.map((s) => s.id).sort();
      const idsMatch =
        expectedIds.length === existingIds.length &&
        expectedIds.every((id, index) => id === existingIds[index]);

      if (!force && revision !== null && revision === cfg.lastRevision && idsMatch) {
        await refreshEventsAndBadge(cfg);
        return {
          ok: true,
          unchanged: true,
          revision,
          registeredCount: existing.length,
          userScriptsAvailable: true,
        };
      }

      await ensureUserScriptsWorld();
      await unregisterAllAslanScripts();

      const scriptErrors = {};
      let registeredCount = 0;
      const mainBridgeMatches = new Set();
      let mainBridgeAllFrames = false;

      for (const script of enabledScripts) {
        const regId = `${SCRIPT_ID_PREFIX}${script.id}`;
        const directives = parseScriptDirectives(script.code);
        const world = script.world === "MAIN" ? "MAIN" : "USER_SCRIPT";
        if (world === "MAIN") {
          for (const m of script.matches) mainBridgeMatches.add(m);
          if (directives.allFrames) mainBridgeAllFrames = true;
        }
        const registration = {
          id: regId,
          matches: script.matches,
          allFrames: directives.allFrames,
          world,
          runAt: directives.runAt,
          js: [{ code: buildUserScriptCode({ ...script, world }) }],
        };
        try {
          await chrome.userScripts.register([registration]);
          registeredCount += 1;
          // Opt-in for idempotent scripts that also need already-open pages.
          if (directives.openTabs && chrome.userScripts.execute) {
            const tabs = await chrome.tabs.query({ url: script.matches });
            for (const tab of tabs) {
              if (!tab.id || tab.status !== "complete") continue;
              await chrome.userScripts
                .execute({
                  target: { tabId: tab.id, allFrames: directives.allFrames },
                  world: registration.world,
                  js: registration.js,
                })
                .catch((err) => {
                  scriptErrors[script.id] = String(err);
                });
            }
          }
        } catch (err) {
          scriptErrors[script.id] = String(err?.message || err);
        }
      }

      // Auto-register the lightweight USER_SCRIPT localPipe bridge alongside MAIN-world scripts.
      if (mainBridgeMatches.size > 0) {
        try {
          await chrome.userScripts.register([
            {
              id: MAIN_PIPE_BRIDGE_ID,
              matches: Array.from(mainBridgeMatches),
              allFrames: mainBridgeAllFrames,
              world: "USER_SCRIPT",
              runAt: "document_start",
              js: [{ code: buildMainWorldPipeBridgeCode() }],
            },
          ]);
        } catch {
          // Non-fatal: MAIN scripts still run even if the optional pipe bridge fails.
        }
      }

      await chrome.storage.local.set({
        [STORAGE_KEYS.lastRevision]: revision,
        [STORAGE_KEYS.lastSyncAt]: new Date().toISOString(),
        [STORAGE_KEYS.lastSyncError]: "",
        [STORAGE_KEYS.scriptErrors]: scriptErrors,
      });

      await refreshEventsAndBadge(cfg);
      return {
        ok: true,
        revision,
        registeredCount,
        scriptErrors,
        userScriptsAvailable: true,
      };
    } catch (err) {
      const errorMsg = redactTokenText(err?.message || err);
      const latest = await chrome.storage.local.get(STORAGE_KEYS.connected);
      if (latest[STORAGE_KEYS.connected]) {
        await chrome.storage.local.set({
          [STORAGE_KEYS.lastSyncError]: errorMsg,
        });
      }
      return { ok: false, error: errorMsg };
    }
  })();

  try {
    return await syncInFlight;
  } finally {
    syncInFlight = null;
  }
}

async function buildStatusPayload({ verifyOverview = false } = {}) {
  let cfg = await getConfig();
  const userScriptsAvailable = isUserScriptsAvailable();
  let overview = cachedOverview;
  let reachabilityError = "";

  if (cfg.connected && (verifyOverview || !overview)) {
    try {
      overview = await apiFetch("/api/overview", { config: cfg });
      cachedOverview = overview;
    } catch (err) {
      reachabilityError = redactTokenText(err?.message || err);
      overview = null;
      cachedOverview = null;
      cfg = await getConfig();
    }
  }

  const registered = await getRegisteredAslanScripts();

  return {
    ok: true,
    connected: cfg.connected,
    reachable: Boolean(cfg.connected && (overview || rpcClient?.isConnected()) && !reachabilityError),
    wsConnected: Boolean(cfg.connected && rpcClient?.isConnected()),
    baseUrl: cfg.baseUrl,
    hasToken: Boolean(cfg.token),
    reconnectRequired: Boolean(!cfg.connected && cfg.reconnectNotice),
    reconnectNotice: cfg.reconnectNotice || "",
    userScriptsAvailable,
    overview,
    lastRevision: cfg.lastRevision,
    lastSyncAt: cfg.lastSyncAt,
    lastSyncError: cfg.connected ? reachabilityError || cfg.lastSyncError || "" : "",
    registeredCount: registered.length,
    scriptErrors: cfg.scriptErrors || {},
    pendingCount: cachedPendingCount,
  };
}

function ensurePollAlarm() {
  try {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  } catch {
    // Ignore if alarms unavailable.
  }
}

// --- Local Pipe (Direct Tab <-> Loopback WebSocket, independent of aslan-cli) ---

async function ensureOffscreenDocument() {
  if (!chrome?.offscreen || typeof chrome.offscreen.createDocument !== "function") {
    throw new Error("Chrome Offscreen API is unavailable in this browser.");
  }
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_URL);
  if (typeof chrome.runtime.getContexts === "function") {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }
  if (offscreenCreateInFlight) {
    await offscreenCreateInFlight;
    return;
  }
  offscreenCreateInFlight = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["USER_MEDIA"],
      justification: "Stream captured tab audio to a user-selected localhost WebSocket (localPipe).",
    })
    .catch((err) => {
      if (!String(err?.message || err).includes("single offscreen document")) {
        throw err;
      }
    });
  try {
    await offscreenCreateInFlight;
  } finally {
    offscreenCreateInFlight = null;
  }
}

function broadcastToTabPipePorts(tabId, message) {
  const ports = pipePortsByTab.get(tabId);
  if (!ports || ports.size === 0) return;
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(message);
    } catch {
      ports.delete(port);
    }
  }
}

function pushPipeRecent(tabId, entry) {
  const list = pipeRecentByTab.get(tabId) || [];
  list.push(entry);
  if (list.length > MAX_PIPE_RECENT_MESSAGES) {
    list.splice(0, list.length - MAX_PIPE_RECENT_MESSAGES);
  }
  pipeRecentByTab.set(tabId, list);
}

if (chrome?.runtime?.onUserScriptConnect) {
  chrome.runtime.onUserScriptConnect.addListener((port) => {
    if (!port || port.name !== LOCAL_PIPE_PORT_NAME) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== "number") return;
    let ports = pipePortsByTab.get(tabId);
    if (!ports) {
      ports = new Set();
      pipePortsByTab.set(tabId, ports);
    }
    ports.add(port);
    port.onDisconnect.addListener(() => {
      const current = pipePortsByTab.get(tabId);
      if (current) {
        current.delete(port);
        if (current.size === 0) pipePortsByTab.delete(tabId);
      }
    });
  });
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes[POLICY]) {
    reviews.cancelIf(() => true, "script_permission_changed");
    void setBadgeCount(cachedPendingCount);
  }
});

function invalidateTab(tabId) {
  reviews.cancelIf(item => item.reviewTab === tabId || item.tab.id === tabId, "review_closed_or_target_changed");
}
chrome.tabs?.onReplaced?.addListener((_added, removed) => {
  invalidateTab(removed);
  stopWatchedTab(removed, { syncIfEmpty: true }).catch(() => {});
});
chrome.tabs?.onUpdated?.addListener((tabId, delta) => {
  if (delta.url || delta.status === "loading") {
    reviews.cancelIf(item => item.tab.id === tabId || (item.reviewer && item.reviewTab === tabId), "navigation");
  }
  if (delta.url) {
    ensureWatchedTabsLoaded()
      .then(() => {
        const entry = watchedTabsByTab.get(tabId);
        if (entry && !urlMatchesOriginPattern(delta.url, entry.origin)) {
          return stopWatchedTab(tabId, { syncIfEmpty: true });
        }
      })
      .catch(() => {});
  }
});

if (chrome?.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener((removed) => {
    const origins = Array.isArray(removed?.origins) ? removed.origins : [];
    if (origins.length === 0) return;
    ensureWatchedTabsLoaded()
      .then(async () => {
        for (const entry of Array.from(watchedTabsByTab.values())) {
          if (!(await hasOriginPermission(entry.origin))) {
            await stopWatchedTab(entry.tabId, { syncIfEmpty: true });
          }
        }
      })
      .catch(() => {});
  });
}

if (chrome?.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    invalidateTab(tabId);
    if (pendingPair && !pendingPair.confirming && pendingPair.fallbackTabId === tabId) {
      clearPendingPair({ closeFallbackWindow: false, notify: false });
    }
    stopWatchedTab(tabId, { syncIfEmpty: true }).catch(() => {});
    pipePortsByTab.delete(tabId);
    pipeRecentByTab.delete(tabId);
    if (pipeStatesByTab.has(tabId)) {
      pipeStatesByTab.delete(tabId);
      chrome.runtime.sendMessage({ type: "lp:offscreen:stop", tabId, reason: "tab_closed" }).catch(() => {});
    }
  });
}

if (chrome?.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    if (pendingPair && !pendingPair.confirming && pendingPair.fallbackWindowId === windowId) {
      clearPendingPair({ closeFallbackWindow: false, notify: false });
    }
  });
}

// --- External Control-Panel Detection & Pairing Confirmation (`http://127.0.0.1/*` only) ---

if (chrome?.runtime?.onMessageExternal) {
  chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      sendResponse({ ok: false, error: "unsupported_message" });
      return false;
    }

    const validSender = validateExternalPanelSender(sender);
    if (!validSender.ok) {
      sendResponse({ ok: false, error: "unauthorized_sender" });
      return false;
    }

    if (msg.type === "aslan:detect") {
      (async () => {
        try {
          const cfg = await getConfig();
          let sameOriginConnected = false;
          if (cfg.connected && isChromeToken(cfg.token)) {
            try {
              sameOriginConnected = normalizeBaseUrl(cfg.baseUrl) === validSender.origin;
            } catch {
              sameOriginConnected = false;
            }
          }
          const request = getActivePendingPair();
          const pending = request?.senderOrigin === validSender.origin && request.senderTabId === validSender.tabId;
          sendResponse({ ok: true, connected: sameOriginConnected, ...(pending ? { pending: true } : {}) });
        } catch {
          sendResponse({ ok: false, error: "detect_failed" });
        }
      })();
      return true;
    }

    if (msg.type === "aslan:pair") {
      const parsedLink = validateExternalPairingLink(msg.link, validSender.origin);
      if (!parsedLink.ok) {
        sendResponse({ ok: false, error: "invalid_pairing_link" });
        return false;
      }

      if (pairOpenInFlight) {
        sendResponse({ ok: false, error: "pairing_in_progress" });
        return false;
      }

      const existing = getActivePendingPair();
      if (existing?.confirming) {
        sendResponse({ ok: false, error: "pairing_in_progress" });
        return false;
      }
      if (existing && existing.senderOrigin !== validSender.origin) {
        sendResponse({ ok: false, error: "pairing_already_pending" });
        return false;
      }

      pairOpenInFlight = true;
      (async () => {
        try {
          if (existing) {
            clearPendingPair({ closeFallbackWindow: true, notify: false });
          }

          const now = Date.now();
          const pair = {
            id: generatePairRequestId(),
            baseUrl: parsedLink.baseUrl,
            token: parsedLink.token,
            senderOrigin: validSender.origin,
            senderTabId: validSender.tabId,
            createdAt: now,
            expiresAt: now + PAIR_REQUEST_TTL_MS,
            shownEpoch: null,
            confirming: false,
            uiMode: null,
            fallbackWindowId: null,
            fallbackTabId: null,
            timer: null,
          };
          pair.timer = setTimeout(() => {
            if (pendingPair === pair && !pair.confirming) {
              clearPendingPair({ closeFallbackWindow: false, notify: true });
            }
          }, PAIR_REQUEST_TTL_MS);
          if (pair.timer && typeof pair.timer.unref === "function") {
            pair.timer.unref();
          }
          pendingPair = pair;

          const opened = await openPairConfirmationUi(validSender.windowId);
          if (pendingPair !== pair) {
            if (opened?.ok && opened.mode === "window" && typeof opened.windowId === "number") {
              closeWindowBestEffort(opened.windowId);
            }
            sendResponse({ ok: false, error: "pairing_cancelled" });
            return;
          }
          if (!opened?.ok) {
            clearPendingPair({ closeFallbackWindow: false, notify: false });
            sendResponse({ ok: false, error: opened?.error || "popup_unavailable" });
            return;
          }

          pair.uiMode = opened.mode;
          pair.fallbackWindowId = opened.windowId;
          pair.fallbackTabId = opened.tabId;
          chrome.runtime.sendMessage({ type: "aslan:pairPending" }).catch(() => {});
          sendResponse({ ok: true });
        } catch {
          clearPendingPair({ closeFallbackWindow: false, notify: false });
          sendResponse({ ok: false, error: "popup_unavailable" });
        } finally {
          pairOpenInFlight = false;
        }
      })();
      return true;
    }

    sendResponse({ ok: false, error: "unsupported_message" });
    return false;
  });
}

// --- User Script Messaging (`aslan.notify` + `localPipe.send` / `localPipe.status`) ---

if (chrome?.runtime?.onUserScriptMessage) {
  chrome.runtime.onUserScriptMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.__aslan !== true) {
      return false;
    }

    if (msg.kind === "localPipe:status") {
      const tabId = sender?.tab?.id;
      const active = typeof tabId === "number" ? pipeStatesByTab.get(tabId) || null : null;
      sendResponse(active ? { ok: true, ...active } : { ok: true, active: false, tabId: tabId ?? null });
      return false;
    }

    if (msg.kind === "localPipe:send") {
      const tabId = sender?.tab?.id;
      if (typeof tabId !== "number") {
        sendResponse({ ok: false, error: "Cannot determine tabId for localPipe.send." });
        return false;
      }
      if (!pipeStatesByTab.has(tabId)) {
        sendResponse({ ok: false, error: "No active localPipe on this tab." });
        return false;
      }
      chrome.runtime
        .sendMessage({ type: "lp:offscreen:send", tabId, data: msg.data })
        .then((res) => sendResponse(res ?? { ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.kind === "recipe:check") {
      const tabId = sender?.tab?.id;
      const scriptId = String(msg.scriptId || "");
      const tabUrl = String(sender?.tab?.url || sender?.url || "");
      isTabWatchedForScript(tabId, scriptId, tabUrl)
        .then((active) => sendResponse({ ok: true, active }))
        .catch(() => sendResponse({ ok: true, active: false }));
      return true;
    }

    if (msg.kind !== "notify") {
      return false;
    }

    (async () => {
      const cfg = await getConfig();
      if (!cfg.connected) {
        sendResponse({ ok: false, error: "Aslan extension is not connected." });
        return;
      }

      const scriptId = String(msg.scriptId || "");
      if (isBuiltinRecipeScriptId(scriptId)) {
        const active = await isTabWatchedForScript(
          sender?.tab?.id,
          scriptId,
          String(sender?.tab?.url || msg.url || sender?.url || ""),
        );
        if (!active) {
          sendResponse({ ok: false, error: "recipe_not_active_on_tab" });
          return;
        }
      }

      const payload = {
        scriptId,
        event: String(msg.event || "event"),
        url: String(sender?.tab?.url || msg.url || sender?.url || ""),
        title: String(sender?.tab?.title || msg.title || ""),
        payload: msg.payload ?? {},
      };

      try {
        const res = await apiFetch("/api/ext/notify", {
          method: "POST",
          body: payload,
          config: cfg,
        });
        const eventRecord = res.eventRecord || null;
        if (eventRecord && eventRecord.status === "pending") {
          await showPendingEventToast(eventRecord);
        }
        await refreshEventsAndBadge(cfg);
        sendResponse({ ok: true, eventRecord });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();

    return true;
  });
}

// --- Popup & Offscreen RPC Messaging ---

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;
  if (msg.type.startsWith("lp:offscreen:")) return false;

  if (msg.type === "lp:bg:state") {
    if (typeof msg.tabId === "number" && msg.state) {
      pipeStatesByTab.set(msg.tabId, msg.state);
    }
    return false;
  }

  if (msg.type === "lp:bg:stopped") {
    if (typeof msg.tabId === "number") {
      pipeStatesByTab.delete(msg.tabId);
      broadcastToTabPipePorts(msg.tabId, {
        kind: "localPipe:message",
        data: { type: "pipe_closed", reason: msg.reason || "" },
        meta: { encoding: "control", ts: Date.now() },
      });
    }
    return false;
  }

  if (msg.type === "lp:bg:message") {
    if (typeof msg.tabId === "number") {
      pushPipeRecent(msg.tabId, { data: msg.data, meta: msg.meta || {} });
      broadcastToTabPipePorts(msg.tabId, {
        kind: "localPipe:message",
        data: msg.data,
        meta: msg.meta || {},
      });
    }
    return false;
  }

  (async () => {
    try {
      switch (msg.type) {
        case "review:get":
        case "review:run":
        case "review:reject":
          sendResponse(await reviews.message(msg, _sender));
          return;

        case "scriptApprovals":
        case "approveScript": {
          if (_sender?.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL("popup.html")) {
            throw new Error("Open the Aslan popup to review a script.");
          }
          const cfg = await getConfig();
          if (msg.type === "scriptApprovals") {
            const allowed = await approvedScripts(cfg, msg.scripts);
            sendResponse({ok:true, approvedIds:allowed.map(script => script.id)});
            return;
          }
          const { scripts } = await apiFetch("/api/ext/scripts", { config: cfg });
          await approveScript(cfg, msg.script, scripts.find(s => s.id === msg.script.id));
          if (syncInFlight) await syncInFlight;
          await syncScriptsFromDaemon({ force: true });
          sendResponse({ok:true});
          return;
        }

        case "recipeGetTabState": {
          await ensureWatchedTabsLoaded();
          const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
          let active = tabId !== null ? watchedTabsByTab.get(tabId) || null : null;
          if (active && !(await hasOriginPermission(active.origin))) {
            await stopWatchedTab(tabId, { syncIfEmpty: true });
            active = null;
          }
          sendResponse({
            ok: true,
            active,
            watchedTabs: Array.from(watchedTabsByTab.values()),
          });
          return;
        }

        case "recipeActivateTab": {
          if (_sender?.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL("popup.html")) {
            throw new Error("Open the Aslan popup to start a tab watcher.");
          }
          const cfg = await getConfig();
          if (!cfg.connected) {
            throw new Error("Aslan extension is not connected.");
          }
          if (!isUserScriptsAvailable() || typeof chrome.userScripts.execute !== "function") {
            throw new Error("Enable Allow User Scripts in Chrome extension details first.");
          }
          const tabId = Number(msg.tabId);
          const scriptId = String(msg.scriptId || "").trim();
          const recipeId = String(msg.recipeId || "").trim();
          if (!Number.isInteger(tabId) || tabId < 0 || !scriptId) {
            throw new Error("Invalid tab or recipe.");
          }
          const tab = await chrome.tabs.get(tabId);
          if (!tab || typeof tab.id !== "number" || isRestrictedTabUrl(tab.url)) {
            throw new Error("Active tab is unavailable.");
          }
          const { scripts } = await apiFetch("/api/ext/scripts", { config: cfg });
          const current = (Array.isArray(scripts) ? scripts : []).find((s) => s && s.id === scriptId);
          const approved = current ? await approvedScripts(cfg, [current]) : [];
          if (!current || !current.enabled || approved.length === 0) {
            throw new Error("Script approval and site access are required.");
          }
          const origin = Array.isArray(current.matches) && current.matches[0] ? String(current.matches[0]) : "";
          if (!origin || !urlMatchesOriginPattern(tab.url, origin)) {
            throw new Error("Active tab URL does not match this recipe.");
          }
          if (!(await hasOriginPermission(origin))) {
            throw new Error("Site access is required for this tab.");
          }

          await ensureWatchedTabsLoaded();
          const entry = {
            tabId,
            tabTitle: String(tab.title || ""),
            tabUrl: String(tab.url || ""),
            scriptId: current.id,
            recipeId,
            origin,
            startedAt: Date.now(),
          };
          watchedTabsByTab.set(tabId, entry);
          await persistWatchedTabs();

          await ensureUserScriptsWorld();
          try {
            await chrome.userScripts.execute({
              target: { tabId },
              world: "USER_SCRIPT",
              js: [{ code: buildUserScriptCode({ ...current, world: "USER_SCRIPT" }) }],
            });
          } catch (err) {
            watchedTabsByTab.delete(tabId);
            await persistWatchedTabs();
            throw err;
          }

          sendResponse({ ok: true, active: entry });
          return;
        }

        case "recipeStopTab": {
          if (_sender?.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL("popup.html")) {
            throw new Error("Open the Aslan popup to stop a tab watcher.");
          }
          const tabId = Number(msg.tabId);
          if (Number.isInteger(tabId) && tabId >= 0) {
            await stopWatchedTab(tabId, { syncIfEmpty: true });
          }
          sendResponse({ ok: true, active: null });
          return;
        }

        case "pipeGetState": {
          const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
          const stored = await chrome.storage.local.get(STORAGE_KEYS.lastPipeWsUrl);
          sendResponse({
            ok: true,
            activePipe: tabId !== null ? pipeStatesByTab.get(tabId) || null : null,
            allPipes: Array.from(pipeStatesByTab.values()),
            recentMessages: tabId !== null ? pipeRecentByTab.get(tabId) || [] : [],
            lastWsUrl: stored[STORAGE_KEYS.lastPipeWsUrl] || DEFAULT_PIPE_WS_URL,
          });
          return;
        }

        case "pipeStart": {
          const tabId = Number(msg.tabId);
          if (!Number.isFinite(tabId)) {
            sendResponse({ ok: false, error: "No active web tab selected." });
            return;
          }
          const check = validateLoopbackWsUrl(msg.wsUrl);
          if (!check.ok) {
            sendResponse({ ok: false, error: check.error });
            return;
          }
          await chrome.storage.local.set({ [STORAGE_KEYS.lastPipeWsUrl]: check.url });
          await ensureOffscreenDocument();
          const res = await chrome.runtime.sendMessage({
            type: "lp:offscreen:start",
            tabId,
            tabTitle: msg.tabTitle || "",
            tabUrl: msg.tabUrl || "",
            wsUrl: check.url,
            captureAudio: msg.captureAudio !== false,
            includeMic: Boolean(msg.includeMic),
            streamId: msg.streamId || "",
          });
          if (!res?.ok) {
            sendResponse({ ok: false, error: res?.error || "Failed to start localPipe." });
            return;
          }
          pipeStatesByTab.set(tabId, res.state);
          pipeRecentByTab.set(tabId, []);
          sendResponse({ ok: true, state: res.state });
          return;
        }

        case "pipeStop": {
          const tabId = Number(msg.tabId);
          if (Number.isFinite(tabId)) {
            pipeStatesByTab.delete(tabId);
            await chrome.runtime
              .sendMessage({ type: "lp:offscreen:stop", tabId, reason: "user_stopped" })
              .catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }

        case "rpcCall": {
          const method = typeof msg.method === "string" ? msg.method.trim() : "";
          if (!ALLOWED_POPUP_RPC_METHODS.has(method)) {
            sendResponse({ ok: false, error: `Unsupported RPC method: ${method}` });
            return;
          }
          const params = msg.params && typeof msg.params === "object" ? msg.params : {};
          if (method === "turn.cancel") reviews.cancelIf(item => item.turnId === params.turnId, "turn_cancelled");
          try {
            const client = await ensureRpcClient();
            const result = await client.call(method, params);
            sendResponse({ ok: true, result });
          } catch (err) {
            if (err?.code === RPC_ERR_STALE_GENERATION) {
              closeRpcClient();
              const client = await ensureRpcClient();
              const result = await client.call(method, params);
              chrome.runtime
                .sendMessage({ type: "aslan:connectionChanged", connected: true })
                .catch(() => {});
              sendResponse({ ok: true, result });
              return;
            }
            sendResponse({
              ok: false,
              error: String(err?.message || err),
              code: typeof err?.code === "number" ? err.code : undefined,
            });
          }
          return;
        }

        case "getStatus": {
          const cur = await getConfig();
          if (!cur.connected) {
            await bootstrapViaNativeMessaging();
          } else if (!rpcClient || !rpcClient.isConnected()) {
            if (msg.verify) {
              await ensureRpcClient(cur).catch(() => {});
            } else {
              ensureRpcClient(cur).catch(() => {});
            }
          }
          const status = await buildStatusPayload({ verifyOverview: Boolean(msg.verify) });
          sendResponse(status);
          return;
        }

        case "authInvalid": {
          const current = await chrome.storage.local.get(STORAGE_KEYS.token);
          const storedToken = typeof current[STORAGE_KEYS.token] === "string" ? current[STORAGE_KEYS.token].trim() : "";
          await handleRevokedCredential(storedToken, REVOKED_CREDENTIAL_NOTICE);
          const status = await buildStatusPayload({ verifyOverview: false });
          sendResponse(status);
          return;
        }

        case "connect": {
          const parsed =
            typeof msg.input === "string"
              ? parseConnectionInput(msg.input)
              : validateManualPairingInput(msg.baseUrl || DEFAULT_BASE_URL, msg.token || "");
          if (!parsed.ok) {
            sendResponse({ ok: false, error: parsed.error });
            return;
          }

          clearPendingPair();
          const startEpoch = connectionEpoch;
          const result = await completePairingExchange({
            baseUrl: parsed.baseUrl,
            token: parsed.token,
            expectEpoch: startEpoch,
          });
          sendResponse(result);
          return;
        }

        case "pair:get": {
          if (!isPopupSender(_sender)) {
            sendResponse({ ok: false, error: "Open the Aslan popup to confirm pairing." });
            return;
          }
          const pair = getActivePendingPair();
          if (!pair) {
            sendResponse({ ok: true, pending: null });
            return;
          }
          const cfg = await getConfig();
          if (!pair.confirming) {
            pair.shownEpoch = connectionEpoch;
          }
          sendResponse({
            ok: true,
            pending: buildPublicPendingPair(pair, cfg, _sender?.tab?.id),
          });
          return;
        }

        case "pair:confirm": {
          if (!isPopupSender(_sender)) {
            sendResponse({ ok: false, error: "Open the Aslan popup to confirm pairing." });
            return;
          }
          const pair = getActivePendingPair();
          if (!pair || typeof msg.id !== "string" || msg.id !== pair.id) {
            sendResponse({
              ok: false,
              error: "This pairing request is no longer active. Click Connect Chrome in the control panel to try again.",
            });
            return;
          }
          if (pair.confirming) {
            sendResponse({ ok: false, error: "Pairing is already in progress." });
            return;
          }
          if (pair.shownEpoch === null) {
            sendResponse({
              ok: false,
              error: "Review the pairing prompt in the Aslan popup before connecting.",
            });
            return;
          }
          if (Date.now() >= pair.expiresAt) {
            clearPendingPair({ notify: true });
            sendResponse({
              ok: false,
              error: "This Chrome link has expired. Click Connect Chrome in the control panel for a new link.",
            });
            return;
          }
          if (connectionEpoch !== pair.shownEpoch) {
            clearPendingPair({ notify: true });
            sendResponse({
              ok: false,
              error: "Connection state changed before confirmation. Click Connect Chrome in the control panel to try again.",
            });
            return;
          }

          const startEpoch = pair.shownEpoch;
          const baseUrl = pair.baseUrl;
          const token = pair.token;
          pair.confirming = true;
          pair.token = "";

          try {
            const result = await completePairingExchange({
              baseUrl,
              token,
              expectEpoch: startEpoch,
              checkStillActive: () => pendingPair === pair,
            });
            if (pendingPair === pair) {
              clearPendingPair({ notify: false });
            }
            sendResponse(result);
          } catch (err) {
            if (pendingPair === pair) {
              clearPendingPair({ notify: true });
            }
            sendResponse({ ok: false, error: redactTokenText(err?.message || err) });
          }
          return;
        }

        case "pair:cancel": {
          if (!isPopupSender(_sender)) {
            sendResponse({ ok: false, error: "Open the Aslan popup to cancel pairing." });
            return;
          }
          if (pendingPair && (!msg.id || msg.id === pendingPair.id)) {
            clearPendingPair({ closeFallbackWindow: false, notify: false });
          }
          sendResponse({ ok: true });
          return;
        }

        case "disconnect": {
          connectionEpoch += 1;
          clearPendingPair();
          reviews.cancelIf(() => true, "disconnected");
          const stored = await chrome.storage.local.get([STORAGE_KEYS.baseUrl, STORAGE_KEYS.token]);
          const prevBaseUrl = stored?.[STORAGE_KEYS.baseUrl] || DEFAULT_BASE_URL;
          const prevToken = typeof stored?.[STORAGE_KEYS.token] === "string" ? stored[STORAGE_KEYS.token].trim() : "";
          await chrome.storage.local.set({ [STORAGE_KEYS.manualDisconnect]: true });
          closeRpcClient();
          await stopAllWatchedTabs({ sync: false });
          await revokeChromeTokenBestEffort(prevBaseUrl, prevToken);
          await unregisterAllAslanScripts();
          await clearConfig();
          await setBadgeCount(0);
          const status = await buildStatusPayload({ verifyOverview: false });
          sendResponse(status);
          return;
        }

        case "syncNow": {
          const result = await syncScriptsFromDaemon({ force: true });
          const status = await buildStatusPayload({ verifyOverview: true });
          sendResponse({ ...status, syncResult: result });
          return;
        }

        case "refreshBadge": {
          const pendingCount = await refreshEventsAndBadge();
          sendResponse({ ok: true, pendingCount });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: redactTokenText(err?.message || err) });
    }
  })();

  return true;
});

// --- Chrome Native Messaging (`dev.aslan.bridge`) Auto-Connect ---

let nativeBootstrapInFlight = null;

async function isManuallyDisconnected() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.manualDisconnect);
  return stored?.[STORAGE_KEYS.manualDisconnect] === true;
}

/**
 * Discovers the local `aslan --web` loopback URL & Chrome-scoped credential (`chrome_`)
 * directly via Chrome Native Messaging (`aslan ext install-host`). Never exchanges a
 * native bootstrap credential via `/api/ext/pair`.
 */
async function bootstrapViaNativeMessaging() {
  if (!chrome?.runtime || typeof chrome.runtime.sendNativeMessage !== "function") {
    return false;
  }
  if (await isManuallyDisconnected()) {
    return false;
  }
  if (getActivePendingPair()) {
    return false;
  }
  if (nativeBootstrapInFlight) {
    return nativeBootstrapInFlight;
  }
  const startEpoch = connectionEpoch;
  nativeBootstrapInFlight = (async () => {
    try {
      const resp = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { type: "bootstrap" });
      if (await isManuallyDisconnected() || getActivePendingPair() || connectionEpoch !== startEpoch) {
        return false;
      }
      if (!resp || resp.ok !== true || !resp.baseUrl || !resp.token) {
        return false;
      }
      let baseUrl;
      try {
        baseUrl = normalizeBaseUrl(resp.baseUrl);
      } catch {
        return false;
      }
      const token = String(resp.token).trim();
      if (!isChromeToken(token)) {
        const existingNotice = await chrome.storage.local.get(STORAGE_KEYS.reconnectNotice);
        if (!existingNotice?.[STORAGE_KEYS.reconnectNotice]) {
          await chrome.storage.local.set({
            [STORAGE_KEYS.reconnectNotice]: OUTDATED_NATIVE_HOST_NOTICE,
          });
        }
        return false;
      }
      const overview = await apiFetch("/api/overview", {
        config: { baseUrl, token },
        skipRevocationHandling: true,
      });
      if (await isManuallyDisconnected() || getActivePendingPair() || connectionEpoch !== startEpoch) {
        return false;
      }
      connectionEpoch += 1;
      cachedOverview = overview;
      await saveConfig({ connected: true, baseUrl, token });
      ensureRpcClient({ connected: true, baseUrl, token }).catch(() => {});
      ensurePollAlarm();
      await syncScriptsFromDaemon({ force: true });
      return true;
    } catch {
      return false;
    }
  })();
  try {
    return await nativeBootstrapInFlight;
  } finally {
    nativeBootstrapInFlight = null;
  }
}

// --- Lifecycle & Polling ---

chrome.runtime.onInstalled.addListener(() => {
  ensurePollAlarm();
  sanitizeStoredCredentials()
    .then(() => bootstrapViaNativeMessaging())
    .then(() => syncScriptsFromDaemon({ force: true }))
    .catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensurePollAlarm();
  sanitizeStoredCredentials()
    .then(() => bootstrapViaNativeMessaging())
    .then(() => syncScriptsFromDaemon({ force: true }))
    .catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_NAME) {
    getConfig()
      .then((cfg) => (cfg.connected ? syncScriptsFromDaemon() : bootstrapViaNativeMessaging()))
      .catch(() => {});
  }
});

if (chrome?.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    try {
      chrome.notifications.clear(notificationId);
    } catch {}
  });
}

// Poll for daemon changes. New and materially changed scripts await popup approval.
ensurePollAlarm();
sanitizeStoredCredentials()
  .then(() => bootstrapViaNativeMessaging())
  .then(() => syncScriptsFromDaemon())
  .catch(() => {});
setInterval(() => {
  getConfig()
    .then((cfg) => {
      if (!cfg.connected) {
        return bootstrapViaNativeMessaging();
      }
      if (!rpcClient || !rpcClient.isConnected()) {
        ensureRpcClient(cfg).catch(() => {});
      }
      return syncScriptsFromDaemon();
    })
    .catch(() => {});
}, ACTIVE_POLL_MS);
