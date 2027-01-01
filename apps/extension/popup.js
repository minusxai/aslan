/**
 * Aslan Chrome Extension — Popup Controller.
 *
 * Strict DOM construction via `document.createElement`. Provides three focused
 * views — Chat, Activity, and Permissions — with zero thread creation or model
 * selection in the extension. Communicates with Aslan via the background
 * service worker to message shared chats, manage saved scripts, recipes, local
 * tab streams, approvals, and browser permissions.
 */

import {
  DEFAULT_BASE_URL,
  DEFAULT_PIPE_WS_URL,
  isChromeToken,
  normalizeBaseUrl,
  parseMatchPatterns,
  redactTokenText,
  validateLoopbackWsUrl,
} from "./lib/shim.js";
import {
  buildRecipeScriptPayload,
  getRecipeById,
  getRecipeByScriptId,
  matchRecipeForUrl,
} from "./lib/recipes.js";

const PAIRING_HINT_TEXT =
  "In the Aslan control panel, click Copy Chrome link (single-use, valid for 5 minutes).";
const REVOKED_RECONNECT_TEXT =
  "Your Chrome connection expired or was revoked. In the Aslan control panel, click Copy Chrome link to reconnect (single-use, valid for 5 minutes).";

const POLL_INTERVAL_MS = 3000;
const MAX_LOCAL_HISTORY = 30;
const UI_STORAGE_KEYS = {
  selectedThread: "aslan_ui_selected_thread",
  lastReply: "aslan_ui_last_reply",
  activityHistory: "aslan_ui_activity_history",
};
let persistReplyTimer = null;
let bridgeRefreshTimer = null;

const state = {
  activeTab: "chat",
  activityFilter: "all",
  activityQuery: "",
  status: null,
  config: { baseUrl: DEFAULT_BASE_URL, token: "" },
  threads: [],
  scripts: [],
  approvedIds: [],
  events: [],
  localHistory: [],
  selectedThreadId: "",
  activeTurn: null,
  scriptThreadQuery: "",
  editingScriptId: null,
  reviewedScript: null,
  deleteConfirmId: null,
  expandedDetailIds: new Set(),
  busyEvents: new Set(),
  busyScripts: new Set(),
  connectOpen: false,
  pipeDrawerOpen: false,
  pendingPair: null,
  pairBusy: false,
  currentTab: null,
  recipeWatch: null,
  watchedTabs: [],
  recipeBusy: false,
  pipeState: null,
  allPipes: [],
  pipeRecent: [],
  pipeLastWsUrl: DEFAULT_PIPE_WS_URL,
  pipeBusy: false,
  stopRunningBusy: false,
};

const dom = {
  brandSubtitle: document.getElementById("brand-subtitle"),
  statusPill: document.getElementById("status-pill"),
  statusLabel: document.getElementById("status-label"),
  btnSync: document.getElementById("btn-sync"),

  runningBar: document.getElementById("running-bar"),
  runningLabel: document.getElementById("running-label"),
  btnStopRunning: document.getElementById("btn-stop-running"),

  pairConfirmBar: document.getElementById("pair-confirm-bar"),
  pairConfirmOrigin: document.getElementById("pair-confirm-origin"),
  pairConfirmWarning: document.getElementById("pair-confirm-warning"),
  pairConfirmFeedback: document.getElementById("pair-confirm-feedback"),
  btnPairCancel: document.getElementById("btn-pair-cancel"),
  btnPairConnect: document.getElementById("btn-pair-connect"),

  connectBar: document.getElementById("connect-bar"),
  btnCloseConnect: document.getElementById("btn-close-connect"),
  connectForm: document.getElementById("connect-form"),
  connectInput: document.getElementById("connect-input"),
  btnConnectSubmit: document.getElementById("btn-connect-submit"),
  connectHint: document.getElementById("connect-hint"),
  connectFeedback: document.getElementById("connect-feedback"),

  tabButtons: [
    document.getElementById("tab-btn-chat"),
    document.getElementById("tab-btn-activity"),
    document.getElementById("tab-btn-permissions"),
  ].filter(Boolean),
  countChat: document.getElementById("count-chat"),
  countActivity: document.getElementById("count-activity"),
  countPermissions: document.getElementById("count-permissions"),

  panelChat: document.getElementById("panel-chat"),
  panelActivity: document.getElementById("panel-activity"),
  panelPermissions: document.getElementById("panel-permissions"),

  recipeBar: document.getElementById("recipe-bar"),
  recipeTitle: document.getElementById("recipe-title"),
  recipeMeta: document.getElementById("recipe-meta"),
  recipeNote: document.getElementById("recipe-note"),
  recipeStatusPill: document.getElementById("recipe-status-pill"),
  btnRecipeAction: document.getElementById("btn-recipe-action"),
  recipeFeedback: document.getElementById("recipe-feedback"),

  chatDisconnected: document.getElementById("chat-disconnected"),
  btnChatConnect: document.getElementById("btn-chat-connect"),
  chatEmptySetup: document.getElementById("chat-empty-setup"),
  btnSetupAgent: document.getElementById("btn-setup-agent"),
  btnRefreshChats: document.getElementById("btn-refresh-chats"),
  chatActiveShell: document.getElementById("chat-active-shell"),
  chatSingleHeader: document.getElementById("chat-single-header"),
  chatActiveTitle: document.getElementById("chat-active-title"),
  chatActiveMeta: document.getElementById("chat-active-meta"),
  chatSwitcher: document.getElementById("chat-switcher"),
  chatSwitcherSelect: document.getElementById("chat-switcher-select"),
  chatSwitcherCount: document.getElementById("chat-switcher-count"),
  chatReadyHint: document.getElementById("chat-ready-hint"),
  chatReadyTitle: document.getElementById("chat-ready-title"),
  threadReplyBox: document.getElementById("thread-reply-box"),
  threadReplyMeta: document.getElementById("thread-reply-meta"),
  threadReplyBody: document.getElementById("thread-reply-body"),
  btnCancelTurn: document.getElementById("btn-cancel-turn"),
  btnCloseReply: document.getElementById("btn-close-reply"),
  threadComposer: document.getElementById("thread-composer"),
  composerTarget: document.getElementById("composer-target"),
  btnInsertPage: document.getElementById("btn-insert-page"),
  composerInput: document.getElementById("composer-input"),
  btnComposerStop: document.getElementById("btn-composer-stop"),
  btnSendThread: document.getElementById("btn-send-thread"),

  userScriptsBanner: document.getElementById("userscripts-banner"),
  btnOpenExtSettings: document.getElementById("btn-open-ext-settings"),
  activitySearch: document.getElementById("activity-search"),
  activityFilters: [
    document.getElementById("filter-activity-all"),
    document.getElementById("filter-activity-running"),
    document.getElementById("filter-activity-scripts"),
    document.getElementById("filter-activity-connections"),
    document.getElementById("filter-activity-approvals"),
  ].filter(Boolean),
  filterAll: document.getElementById("filter-activity-all"),
  filterRunning: document.getElementById("filter-activity-running"),
  filterScripts: document.getElementById("filter-activity-scripts"),
  filterConnections: document.getElementById("filter-activity-connections"),
  filterApprovals: document.getElementById("filter-activity-approvals"),
  btnNewScript: document.getElementById("btn-new-script"),
  btnTogglePipeForm: document.getElementById("btn-toggle-pipe-form"),
  btnRefreshEvents: document.getElementById("btn-refresh-events"),
  activityList: document.getElementById("activity-list"),

  scriptForm: document.getElementById("script-form"),
  scriptFormTitle: document.getElementById("script-form-title"),
  btnCancelScript: document.getElementById("btn-cancel-script"),
  btnCancelScriptFooter: document.getElementById("btn-cancel-script-footer"),
  scriptName: document.getElementById("script-name"),
  scriptMatches: document.getElementById("script-matches"),
  btnAddCurrentTab: document.getElementById("btn-add-current-tab"),
  scriptThreadFilter: document.getElementById("script-thread-filter"),
  scriptThreadSelect: document.getElementById("script-thread-select"),
  scriptWorld: document.getElementById("script-world"),
  scriptAutoSend: document.getElementById("script-autosend"),
  scriptEnabled: document.getElementById("script-enabled"),
  scriptCode: document.getElementById("script-code"),
  scriptDestination: document.getElementById("script-destination"),
  scriptFormError: document.getElementById("script-form-error"),
  btnSaveScript: document.getElementById("btn-save-script"),

  pipeCard: document.getElementById("pipe-card"),
  btnClosePipeCard: document.getElementById("btn-close-pipe-card"),
  pipeSummary: document.getElementById("pipe-summary"),
  pipeStatePill: document.getElementById("pipe-state-pill"),
  pipeTabLabel: document.getElementById("pipe-tab-label"),
  pipeForm: document.getElementById("pipe-form"),
  pipeWsUrl: document.getElementById("pipe-ws-url"),
  pipeCaptureAudio: document.getElementById("pipe-capture-audio"),
  pipeIncludeMic: document.getElementById("pipe-include-mic"),
  pipeFeedback: document.getElementById("pipe-feedback"),
  btnPipeStop: document.getElementById("btn-pipe-stop"),
  btnPipeStart: document.getElementById("btn-pipe-start"),
  pipeStatsCard: document.getElementById("pipe-stats-card"),
  pipeStatsMeta: document.getElementById("pipe-stats-meta"),
  pipeStatsDetail: document.getElementById("pipe-stats-detail"),
  pipeRecentList: document.getElementById("pipe-recent-list"),

  siteAccess: document.getElementById("site-access"),
  tabAccess: document.getElementById("tab-access"),
  permFeedback: document.getElementById("perm-feedback"),
  permConnectionPill: document.getElementById("perm-connection-pill"),
  permConnectionStatus: document.getElementById("perm-connection-status"),
  permConnectionOrigin: document.getElementById("perm-connection-origin"),
  btnOpenAslan: document.getElementById("btn-open-aslan"),
  btnToggleConnect: document.getElementById("btn-toggle-connect"),
  btnDisconnect: document.getElementById("btn-disconnect"),
};

/**
 * Safe DOM element builder using `document.createElement` and `textContent`.
 */
function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "className") {
        node.className = String(val);
      } else if (key === "text") {
        node.textContent = String(val);
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === "checked" || key === "disabled" || key === "selected" || key === "open") {
        node[key] = Boolean(val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else if (Array.isArray(child)) {
      for (const nested of child) {
        if (nested) node.appendChild(nested);
      }
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function formatRelativeTime(value) {
  if (!value) return "";
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function getPairedChatsUrl(rawBaseUrl) {
  const origin = normalizeBaseUrl(rawBaseUrl || DEFAULT_BASE_URL);
  return `${origin}/#chats`;
}

function openPairedChats() {
  const url = getPairedChatsUrl(state.status?.baseUrl || state.config.baseUrl || DEFAULT_BASE_URL);
  chrome.tabs.create({ url });
}

function sendBgMessage(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function rpcCall(method, params = {}) {
  const res = await sendBgMessage({ type: "rpcCall", method, params });
  if (!res?.ok) {
    const err = new Error(redactTokenText(res?.error || `Request ${method} failed.`));
    if (typeof res?.code === "number") {
      err.code = res.code;
    }
    throw err;
  }
  return res.result ?? {};
}

function generateRequestId(prefix) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeThread(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.threadId || raw.id || "");
  if (!id) return null;
  return {
    ...raw,
    id,
    threadId: id,
  };
}

function recordLocalHistory(entry) {
  if (!entry || !entry.title) return;
  const item = {
    id: generateRequestId("hist"),
    category: entry.category || "connections",
    title: String(entry.title),
    detail: String(entry.detail || ""),
    status: String(entry.status || "done"),
    technical: String(entry.technical || ""),
    ...(entry.threadId ? { threadId: String(entry.threadId) } : {}),
    at: Date.now(),
  };
  state.localHistory = [item, ...state.localHistory].slice(0, MAX_LOCAL_HISTORY);
  chrome.storage.local
    .set({ [UI_STORAGE_KEYS.activityHistory]: state.localHistory })
    .catch(() => {});
}

function pruneRevokedChatHistory() {
  const allowedIds = new Set(state.threads.map((t) => t.id));
  const next = state.localHistory.filter((item) => !item?.threadId || allowedIds.has(item.threadId));
  if (next.length !== state.localHistory.length) {
    state.localHistory = next;
    chrome.storage.local
      .set({ [UI_STORAGE_KEYS.activityHistory]: state.localHistory })
      .catch(() => {});
  }
}

async function loadStoredConfig() {
  const data = await chrome.storage.local.get(["aslan_baseUrl", "aslan_token"]);
  let baseUrl = DEFAULT_BASE_URL;
  if (data.aslan_baseUrl) {
    try {
      baseUrl = normalizeBaseUrl(data.aslan_baseUrl);
    } catch {
      baseUrl = DEFAULT_BASE_URL;
    }
  }
  const rawToken = typeof data.aslan_token === "string" ? data.aslan_token.trim() : "";
  state.config = {
    baseUrl,
    token: isChromeToken(rawToken) ? rawToken : "",
  };
}

function persistSelectedThread(threadId) {
  const value = typeof threadId === "string" ? threadId.trim() : "";
  if (value) {
    chrome.storage.local.set({ [UI_STORAGE_KEYS.selectedThread]: value }).catch(() => {});
  } else {
    chrome.storage.local.remove([UI_STORAGE_KEYS.selectedThread]).catch(() => {});
  }
}

function persistLastReply(turn, { immediate = false } = {}) {
  if (persistReplyTimer !== null) {
    clearTimeout(persistReplyTimer);
    persistReplyTimer = null;
  }
  const write = () => {
    if (!turn || !turn.threadId) {
      chrome.storage.local.remove([UI_STORAGE_KEYS.lastReply]).catch(() => {});
      return;
    }
    const snapshot = {
      threadId: String(turn.threadId),
      turnId: turn.turnId ? String(turn.turnId) : null,
      threadTitle: String(turn.threadTitle || turn.threadId),
      text: String(turn.text || ""),
      status: String(turn.status || "completed"),
      error: String(turn.error || ""),
      lastSeq: typeof turn.lastSeq === "number" ? turn.lastSeq : 0,
      updatedAt: Date.now(),
    };
    chrome.storage.local.set({ [UI_STORAGE_KEYS.lastReply]: snapshot }).catch(() => {});
  };

  if (immediate || !turn) {
    write();
  } else {
    persistReplyTimer = setTimeout(() => {
      persistReplyTimer = null;
      write();
    }, 150);
  }
}

async function loadPersistedUiState() {
  try {
    const data = await chrome.storage.local.get([
      UI_STORAGE_KEYS.selectedThread,
      UI_STORAGE_KEYS.lastReply,
      UI_STORAGE_KEYS.activityHistory,
    ]);
    const savedThread = data[UI_STORAGE_KEYS.selectedThread];
    if (typeof savedThread === "string" && savedThread.trim() && !state.selectedThreadId) {
      state.selectedThreadId = savedThread.trim();
    }
    if (Array.isArray(data[UI_STORAGE_KEYS.activityHistory])) {
      state.localHistory = data[UI_STORAGE_KEYS.activityHistory].slice(0, MAX_LOCAL_HISTORY);
    }
    const savedReply = data[UI_STORAGE_KEYS.lastReply];
    if (savedReply && typeof savedReply === "object" && savedReply.threadId && !state.activeTurn) {
      state.activeTurn = {
        threadId: String(savedReply.threadId),
        turnId: savedReply.turnId ? String(savedReply.turnId) : null,
        threadTitle: String(savedReply.threadTitle || savedReply.threadId),
        text: String(savedReply.text || ""),
        status: String(savedReply.status || "completed"),
        lastSeq: typeof savedReply.lastSeq === "number" ? savedReply.lastSeq : 0,
        error: String(savedReply.error || ""),
      };
      renderActiveTurnReply();
    }
  } catch {
    // Ignore storage restore errors.
  }
}

async function localApiFetch(path, { method = "GET", body } = {}) {
  const baseUrl = normalizeBaseUrl(state.config.baseUrl || DEFAULT_BASE_URL);
  const token = String(state.config.token || "").trim();
  if (!isChromeToken(token)) {
    const err = new Error(REVOKED_RECONNECT_TEXT);
    err.authRevoked = true;
    throw err;
  }
  const headers = { "X-Aslan-Token": token };
  const init = { method, headers, redirect: "error" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, init);
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/redirect/i.test(msg)) {
      throw new Error("Connection request was redirected and blocked.");
    }
    throw new Error(`Cannot reach Aslan at ${baseUrl}`);
  }
  if (res.redirected || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    throw new Error("Connection request was redirected and blocked.");
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      await sendBgMessage({ type: "authInvalid" }).catch(() => {});
      const err = new Error(REVOKED_RECONNECT_TEXT);
      err.authRevoked = true;
      throw err;
    }
    const msg = redactTokenText(data?.error || data?.message || `${res.status} ${res.statusText}`);
    throw new Error(msg);
  }
  if (data && data.ok === false) {
    throw new Error(redactTokenText(data.error || "Aslan returned an error."));
  }
  return data ?? { ok: true };
}

function setConnectFeedback(text, kind = "") {
  if (!dom.connectFeedback) return;
  if (!text) {
    dom.connectFeedback.hidden = true;
    dom.connectFeedback.textContent = "";
    dom.connectFeedback.className = "inline-feedback";
    return;
  }
  dom.connectFeedback.hidden = false;
  dom.connectFeedback.textContent = text;
  dom.connectFeedback.className = `inline-feedback${kind ? ` is-${kind}` : ""}`;
}

function setPermFeedback(text, kind = "") {
  if (!dom.permFeedback) return;
  if (!text) {
    dom.permFeedback.hidden = true;
    dom.permFeedback.textContent = "";
    dom.permFeedback.className = "inline-feedback";
    return;
  }
  dom.permFeedback.hidden = false;
  dom.permFeedback.textContent = text;
  dom.permFeedback.className = `inline-feedback${kind ? ` is-${kind}` : ""}`;
}

function setPairConfirmFeedback(text, kind = "") {
  if (!dom.pairConfirmFeedback) return;
  if (!text) {
    dom.pairConfirmFeedback.hidden = true;
    dom.pairConfirmFeedback.textContent = "";
    dom.pairConfirmFeedback.className = "inline-feedback";
    return;
  }
  dom.pairConfirmFeedback.hidden = false;
  dom.pairConfirmFeedback.textContent = text;
  dom.pairConfirmFeedback.className = `inline-feedback${kind ? ` is-${kind}` : ""}`;
}

function renderPendingPair() {
  if (!dom.pairConfirmBar) return;
  const pending = state.pendingPair;
  if (!pending || !pending.id) {
    dom.pairConfirmBar.hidden = true;
    setPairConfirmFeedback("");
    return;
  }
  dom.pairConfirmBar.hidden = false;
  dom.pairConfirmOrigin.textContent = pending.baseUrl || "";
  if (pending.alreadyConnected) {
    dom.pairConfirmWarning.hidden = false;
    dom.pairConfirmWarning.textContent =
      pending.currentBaseUrl && pending.currentBaseUrl !== pending.baseUrl
        ? `Currently connected to ${pending.currentBaseUrl}. Connecting will replace that connection.`
        : `Already connected to ${pending.baseUrl}. Connecting will replace the current session.`;
  } else {
    dom.pairConfirmWarning.hidden = true;
    dom.pairConfirmWarning.textContent = "";
  }
  const busy = state.pairBusy || Boolean(pending.confirming);
  dom.btnPairConnect.disabled = busy;
  dom.btnPairConnect.textContent = busy ? "Connecting…" : "Connect";
  dom.btnPairCancel.disabled = false;
}

async function refreshPendingPair() {
  try {
    const res = await sendBgMessage({ type: "pair:get" });
    state.pendingPair = res?.ok && res.pending ? res.pending : null;
  } catch {
    state.pendingPair = null;
  }
  renderPendingPair();
  if (state.pendingPair) {
    setConnectBarOpen(false);
  }
}

async function showPermissions() {
  if (!chrome?.permissions?.contains) return;
  const tab = await getActiveTab();
  const site = tab?.url?.startsWith("https://") ? new URL(tab.url).hostname : "";
  if (dom.siteAccess) dom.siteAccess.hidden = !site;

  async function bind(button, label, permission) {
    if (!button) return;
    const granted = await chrome.permissions.contains(permission);
    button.textContent = (granted ? "Remove " : "Allow ") + label;
    button.hidden = false;
    button.onclick = async () => {
      try {
        const changed = granted
          ? await chrome.permissions.remove(permission)
          : await chrome.permissions.request(permission);
        setPermFeedback(changed ? "" : "Permission unchanged.");
        await showPermissions();
        await refreshRecipeState();
      } catch (error) {
        setPermFeedback(error.message, "error");
      }
    };
  }

  if (site) await bind(dom.siteAccess, site, { origins: ["https://" + site + "/*"] });
  await bind(dom.tabAccess, "tab list", { permissions: ["tabs"] });
}

function setConnectBarOpen(open) {
  state.connectOpen = Boolean(open);
  dom.connectBar.hidden = !state.connectOpen;
  if (dom.btnCloseConnect) {
    dom.btnCloseConnect.hidden = !state.status?.connected;
  }
  if (dom.btnToggleConnect) {
    dom.btnToggleConnect.textContent = state.connectOpen ? "Hide link input" : "Pair with link";
  }
}

function setPipeDrawerOpen(open) {
  state.pipeDrawerOpen = Boolean(open);
  if (dom.pipeCard) {
    dom.pipeCard.hidden = !state.pipeDrawerOpen;
  }
  if (dom.btnTogglePipeForm) {
    dom.btnTogglePipeForm.classList.toggle("is-active", state.pipeDrawerOpen);
  }
  if (state.pipeDrawerOpen) {
    refreshPipeState().catch(() => {});
  }
}

function renderStatus() {
  const st = state.status;
  if (!st) return;

  dom.userScriptsBanner.hidden = Boolean(st.userScriptsAvailable);

  dom.statusPill.classList.remove("is-connected", "is-connecting", "is-disconnected", "is-error");
  const bridgeName = st.overview?.bridgeName;

  if (st.connected && st.wsConnected) {
    dom.statusPill.classList.add("is-connected");
    dom.statusLabel.textContent = "Connected";
    dom.statusPill.title = "Connected to Aslan on this computer";
    dom.brandSubtitle.textContent = bridgeName && bridgeName !== "Aslan" ? bridgeName : "This computer";
  } else if (st.connected && st.reachable) {
    dom.statusPill.classList.add("is-connecting");
    dom.statusLabel.textContent = "Connecting…";
    dom.statusPill.title = "Connecting to Aslan on this computer";
    dom.brandSubtitle.textContent = bridgeName && bridgeName !== "Aslan" ? bridgeName : "This computer";
  } else if (st.connected && !st.reachable) {
    dom.statusPill.classList.add("is-error");
    dom.statusLabel.textContent = "Offline";
    dom.statusPill.title = "Aslan is currently offline on this computer";
    dom.brandSubtitle.textContent = "Aslan offline";
  } else {
    dom.statusPill.classList.add("is-disconnected");
    dom.statusLabel.textContent = "Disconnected";
    dom.statusPill.title = "Not connected to Aslan";
    dom.brandSubtitle.textContent = "Browser companion";
  }

  dom.connectHint.textContent = st.connected
    ? `Connected to ${st.baseUrl}. Paste a new Chrome link to switch connections.`
    : PAIRING_HINT_TEXT;
  if (dom.btnCloseConnect) {
    dom.btnCloseConnect.hidden = !st.connected;
  }

  renderPermissionsConnection();

  if (!st.connected && st.reconnectNotice) {
    setConnectFeedback(st.reconnectNotice, "error");
  } else if (st.lastSyncError && st.connected && !st.reachable) {
    setConnectFeedback(st.lastSyncError, "error");
  }
}

function renderPermissionsConnection() {
  const st = state.status;
  if (!dom.permConnectionStatus) return;

  if (st?.connected && st.wsConnected) {
    dom.permConnectionPill.textContent = "Connected";
    dom.permConnectionPill.className = "pill pill-sent";
    dom.permConnectionStatus.textContent = `Connected to ${st.overview?.bridgeName || "Aslan"} on this computer.`;
  } else if (st?.connected && st.reachable) {
    dom.permConnectionPill.textContent = "Connecting…";
    dom.permConnectionPill.className = "pill pill-pending";
    dom.permConnectionStatus.textContent = "Reconnecting to Aslan on this computer…";
  } else if (st?.connected) {
    dom.permConnectionPill.textContent = "Offline";
    dom.permConnectionPill.className = "pill pill-failed";
    dom.permConnectionStatus.textContent = "Aslan is not reachable right now. Make sure Aslan is running.";
  } else {
    dom.permConnectionPill.textContent = "Disconnected";
    dom.permConnectionPill.className = "pill pill-dismissed";
    dom.permConnectionStatus.textContent = "Chrome is not connected to Aslan.";
  }

  dom.btnOpenAslan.hidden = !st?.connected;
  dom.btnDisconnect.hidden = !st?.connected;

  const techParts = [];
  if (st?.baseUrl) techParts.push(`Address: ${st.baseUrl}`);
  if (st?.connected) {
    techParts.push(`Active scripts: ${Number(st.registeredCount || 0)}`);
    if (st.lastSyncAt) techParts.push(`Last synced: ${formatRelativeTime(st.lastSyncAt)}`);
  }
  dom.permConnectionOrigin.textContent =
    techParts.length > 0 ? techParts.join(" · ") : "No active pairing.";
}

const TAB_NAME_BY_ID = {
  "tab-btn-chat": "chat",
  "tab-btn-activity": "activity",
  "tab-btn-permissions": "permissions",
};

const FILTER_NAME_BY_ID = {
  "filter-activity-all": "all",
  "filter-activity-running": "running",
  "filter-activity-scripts": "scripts",
  "filter-activity-connections": "connections",
  "filter-activity-approvals": "approvals",
};

function tabNameForButton(btn) {
  return btn?.dataset?.tab || TAB_NAME_BY_ID[btn?.id] || "chat";
}

function filterNameForChip(chip) {
  return chip?.dataset?.filter || FILTER_NAME_BY_ID[chip?.id] || "all";
}

function switchTab(tabName) {
  const next = ["chat", "activity", "permissions"].includes(tabName) ? tabName : "chat";
  state.activeTab = next;
  for (const btn of dom.tabButtons) {
    const active = tabNameForButton(btn) === next;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  dom.panelChat.hidden = next !== "chat";
  dom.panelActivity.hidden = next !== "activity";
  dom.panelPermissions.hidden = next !== "permissions";
  if (next === "activity") {
    refreshPipeState().catch(() => {});
    renderActivity();
  } else if (next === "permissions") {
    showPermissions().catch((error) => setPermFeedback(error.message, "error"));
    renderPermissionsConnection();
  }
}

function findThreadById(threadId) {
  return state.threads.find((t) => t.id === threadId) || null;
}

function getLiveWatchedTabs() {
  const map = new Map();
  for (const entry of Array.isArray(state.watchedTabs) ? state.watchedTabs : []) {
    if (entry && typeof entry.tabId === "number") {
      map.set(entry.tabId, entry);
    }
  }
  if (state.recipeWatch && typeof state.recipeWatch.tabId === "number") {
    map.set(state.recipeWatch.tabId, state.recipeWatch);
  }
  return Array.from(map.values());
}

function getLivePipes() {
  const map = new Map();
  for (const pipe of Array.isArray(state.allPipes) ? state.allPipes : []) {
    if (pipe && pipe.active) {
      map.set(pipe.tabId ?? pipe.wsUrl, pipe);
    }
  }
  if (state.pipeState && state.pipeState.active) {
    map.set(state.pipeState.tabId ?? state.pipeState.wsUrl, state.pipeState);
  }
  return Array.from(map.values());
}

function renderRunningBar() {
  const turnRunning = state.activeTurn?.status === "running";
  const watched = getLiveWatchedTabs();
  const pipes = getLivePipes();
  const totalRunning = (turnRunning ? 1 : 0) + watched.length + pipes.length;

  if (dom.countChat) {
    dom.countChat.hidden = !turnRunning;
  }

  if (!dom.runningBar) return;
  if (totalRunning === 0) {
    dom.runningBar.hidden = true;
    return;
  }

  dom.runningBar.hidden = false;
  if (totalRunning === 1) {
    if (turnRunning) {
      const label = state.activeTurn?.threadTitle || "your chat";
      dom.runningLabel.textContent = `Replying in ${label}…`;
    } else if (watched.length === 1) {
      const recipe =
        getRecipeById(watched[0].recipeId) || getRecipeByScriptId(watched[0].scriptId);
      dom.runningLabel.textContent = recipe ? `Watching · ${recipe.title}` : "Watching tab";
    } else {
      dom.runningLabel.textContent = "Streaming tab to local app";
    }
    dom.btnStopRunning.textContent = state.stopRunningBusy ? "Stopping…" : "Stop";
  } else {
    dom.runningLabel.textContent = `${totalRunning} active tasks running`;
    dom.btnStopRunning.textContent = state.stopRunningBusy ? "Stopping…" : "Stop all";
  }
  dom.btnStopRunning.disabled = state.stopRunningBusy;
}

async function stopActiveTurn() {
  const turn = state.activeTurn;
  if (!turn || turn.status !== "running") return;
  if (!turn.threadId || !turn.turnId) {
    turn.status = "cancelled";
    renderActiveTurnReply();
    persistLastReply(turn, { immediate: true });
    updateComposerState();
    renderRunningBar();
    renderActivity();
    return;
  }
  dom.btnCancelTurn.disabled = true;
  if (dom.btnComposerStop) dom.btnComposerStop.disabled = true;
  try {
    await rpcCall("turn.cancel", { threadId: turn.threadId, turnId: turn.turnId });
    recordLocalHistory({
      category: "running",
      title: `Stopped reply in ${turn.threadTitle || "chat"}`,
      status: "stopped",
      threadId: turn.threadId,
      technical: `Chat: ${turn.threadId}`,
    });
  } catch (err) {
    turn.status = "failed";
    turn.error = redactTokenText(err?.message || err);
    renderActiveTurnReply();
    persistLastReply(turn, { immediate: true });
    updateComposerState();
    renderRunningBar();
  }
}

async function stopAllRunning() {
  if (state.stopRunningBusy) return;
  state.stopRunningBusy = true;
  renderRunningBar();
  try {
    if (state.activeTurn?.status === "running") {
      await stopActiveTurn();
    }
    for (const entry of getLiveWatchedTabs()) {
      await sendBgMessage({ type: "recipeStopTab", tabId: entry.tabId }).catch(() => {});
      const recipe = getRecipeById(entry.recipeId) || getRecipeByScriptId(entry.scriptId);
      recordLocalHistory({
        category: "scripts",
        title: `Stopped ${recipe ? recipe.title : "tab watcher"}`,
        detail: entry.tabTitle || entry.tabUrl || "",
        status: "stopped",
        technical: `Tab ${entry.tabId}`,
      });
    }
    for (const pipe of getLivePipes()) {
      if (typeof pipe.tabId === "number") {
        await sendBgMessage({ type: "pipeStop", tabId: pipe.tabId }).catch(() => {});
        recordLocalHistory({
          category: "connections",
          title: "Stopped local tab stream",
          detail: pipe.tabTitle || pipe.tabUrl || "",
          status: "stopped",
          technical: pipe.wsUrl || "",
        });
      }
    }
    state.recipeWatch = null;
    state.watchedTabs = [];
    await refreshPipeState().catch(() => {});
    await refreshAllData({ silent: true }).catch(() => {});
  } finally {
    state.stopRunningBusy = false;
    renderRunningBar();
    renderActivity();
  }
}

function renderEmpty(container, title, bodyNodeOrText, actionNode = null) {
  clearNode(container);
  const body =
    typeof bodyNodeOrText === "string"
      ? el("div", { className: "empty-state-body", text: bodyNodeOrText })
      : el("div", { className: "empty-state-body" }, bodyNodeOrText);
  container.appendChild(
    el(
      "div",
      { className: "empty-state" },
      el("div", { className: "empty-state-title", text: title }),
      body,
      actionNode,
    ),
  );
}

// --- CHAT TAB ---

function renderActiveTurnReply() {
  const turn = state.activeTurn;
  const selected = findThreadById(state.selectedThreadId);
  const matchesSelected = Boolean(turn && (!selected || turn.threadId === selected.id));

  if (!turn || !matchesSelected) {
    dom.threadReplyBox.hidden = true;
    if (!turn) {
      dom.threadReplyBody.textContent = "";
    }
    if (dom.chatReadyHint) dom.chatReadyHint.hidden = false;
    renderRunningBar();
    return;
  }

  dom.threadReplyBox.hidden = false;
  if (dom.chatReadyHint) dom.chatReadyHint.hidden = true;

  const label = turn.threadTitle || turn.threadId;
  if (turn.status === "running") {
    dom.threadReplyMeta.textContent = `Replying · ${label}`;
    dom.btnCancelTurn.hidden = false;
    dom.btnCancelTurn.disabled = false;
    dom.threadReplyBody.textContent = turn.text || "Waiting for reply…";
  } else if (turn.status === "completed") {
    dom.threadReplyMeta.textContent = `Reply · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Completed with empty reply)";
  } else if (turn.status === "cancelled") {
    dom.threadReplyMeta.textContent = `Stopped · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Reply stopped)";
  } else if (turn.status === "interrupted") {
    dom.threadReplyMeta.textContent = `Interrupted · ${label}`;
    dom.btnCancelTurn.hidden = true;
    const notice = turn.error || "Reply interrupted (Aslan restarted)";
    dom.threadReplyBody.textContent = turn.text ? `${turn.text}\n\n[${notice}]` : notice;
  } else if (turn.status === "stale" || turn.status === "idle") {
    dom.threadReplyMeta.textContent = `Last reply · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Previous reply did not finish)";
  } else {
    dom.threadReplyMeta.textContent = `Could not complete · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.error || turn.text || "Could not get a reply.";
  }
  dom.threadReplyBody.scrollTop = dom.threadReplyBody.scrollHeight;
  renderRunningBar();
}

function handleTurnEvent(event) {
  if (!event || typeof event !== "object") return;
  const turn = state.activeTurn;
  if (!turn) return;

  if (event.threadId && event.threadId !== turn.threadId) return;
  if (turn.turnId && event.turnId && event.turnId !== turn.turnId) return;
  if (!turn.turnId && event.turnId) {
    turn.turnId = String(event.turnId);
  }
  if (typeof event.seq === "number") {
    if (event.seq <= turn.lastSeq) return;
    turn.lastSeq = event.seq;
  }

  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  switch (event.type) {
    case "turn.started":
      turn.status = "running";
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      renderActivity();
      break;
    case "text.delta":
      if (typeof payload.delta === "string" && payload.delta.length > 0) {
        turn.text += payload.delta;
        renderActiveTurnReply();
        persistLastReply(turn, { immediate: false });
      }
      break;
    case "turn.completed":
      turn.status = "completed";
      if (typeof payload.text === "string" && payload.text.length > 0 && !turn.text) {
        turn.text = payload.text;
      }
      recordLocalHistory({
        category: "running",
        title: `Reply in ${turn.threadTitle || "chat"}`,
        detail: turn.text.slice(0, 120),
        status: "sent",
        threadId: turn.threadId,
        technical: `Chat: ${turn.threadId}`,
      });
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      renderActivity();
      break;
    case "turn.failed":
      turn.status = "failed";
      turn.error = redactTokenText(payload.error || "Could not get a reply.");
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      renderActivity();
      break;
    case "turn.cancelled":
      turn.status = "cancelled";
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      renderActivity();
      break;
    case "turn.interrupted":
      turn.status = "interrupted";
      turn.error = "Reply interrupted (Aslan restarted)";
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      renderActivity();
      break;
    default:
      break;
  }
}

async function reconcileRestoredRunningTurn() {
  const restored = state.activeTurn;
  if (!restored || restored.status !== "running") return;

  if (state.status?.connected && restored.threadId) {
    try {
      const res = await rpcCall("thread.subscribe", {
        threadId: restored.threadId,
        afterSeq: typeof restored.lastSeq === "number" ? restored.lastSeq : 0,
      });
      const events = Array.isArray(res?.events) ? [...res.events] : [];
      events.sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
      if (!restored.turnId && events.length > 0) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i]?.turnId) {
            restored.turnId = String(events[i].turnId);
            break;
          }
        }
      }
      for (const ev of events) {
        if (state.activeTurn !== restored) return;
        handleTurnEvent(ev);
      }
    } catch {
      // Subscription failed; fall through to clear stale running state below.
    }
  }

  if (state.activeTurn === restored && restored.status === "running") {
    restored.status = "stale";
    renderActiveTurnReply();
    persistLastReply(restored, { immediate: true });
    updateComposerState();
    renderActivity();
  }
}

function updateComposerState() {
  const selected = findThreadById(state.selectedThreadId);
  const isTurnRunning = state.activeTurn?.status === "running";

  if (selected) {
    const label = selected.title || selected.id;
    dom.composerTarget.textContent = selected.projectTitle
      ? `To: ${label} · ${selected.projectTitle}`
      : `To: ${label}`;
  } else {
    dom.composerTarget.textContent = "";
  }

  const hasMessage = dom.composerInput.value.trim().length > 0;
  dom.btnSendThread.hidden = isTurnRunning;
  dom.btnSendThread.disabled = !selected || !hasMessage || !state.status?.connected || isTurnRunning;
  if (dom.btnComposerStop) {
    dom.btnComposerStop.hidden = !isTurnRunning;
    dom.btnComposerStop.disabled = !isTurnRunning;
  }
}

function renderChat() {
  const connected = Boolean(state.status?.connected);
  const total = state.threads.length;

  if (!connected) {
    dom.chatDisconnected.hidden = false;
    dom.chatEmptySetup.hidden = true;
    dom.chatActiveShell.hidden = true;
    updateComposerState();
    renderRecipeBar();
    renderRunningBar();
    return;
  }

  dom.chatDisconnected.hidden = true;

  if (total === 0) {
    dom.chatEmptySetup.hidden = false;
    dom.chatActiveShell.hidden = true;
    if (state.selectedThreadId) {
      state.selectedThreadId = "";
      persistSelectedThread("");
    }
    updateComposerState();
    renderRecipeBar();
    renderRunningBar();
    return;
  }

  dom.chatEmptySetup.hidden = true;
  dom.chatActiveShell.hidden = false;

  // Ensure an available shared chat is selected.
  if (!state.selectedThreadId || !findThreadById(state.selectedThreadId)) {
    state.selectedThreadId = state.threads[0].id;
    persistSelectedThread(state.selectedThreadId);
  }

  const selected = findThreadById(state.selectedThreadId) || state.threads[0];

  if (total === 1) {
    dom.chatSingleHeader.hidden = false;
    dom.chatSwitcher.hidden = true;
    dom.chatActiveTitle.textContent = selected.title || selected.id;
    const metaParts = [];
    if (selected.projectTitle) metaParts.push(selected.projectTitle);
    const rel = formatRelativeTime(selected.updatedAt);
    if (rel) metaParts.push(`Updated ${rel}`);
    dom.chatActiveMeta.textContent = metaParts.join(" · ") || "Shared chat";
  } else {
    dom.chatSingleHeader.hidden = true;
    dom.chatSwitcher.hidden = false;
    clearNode(dom.chatSwitcherSelect);
    for (const thread of state.threads) {
      const label = thread.projectTitle
        ? `${thread.title || thread.id} · ${thread.projectTitle}`
        : thread.title || thread.id;
      const opt = el("option", { value: thread.id, text: label });
      if (thread.id === selected.id) {
        opt.selected = true;
      }
      dom.chatSwitcherSelect.appendChild(opt);
    }
    dom.chatSwitcherSelect.value = selected.id;
    dom.chatSwitcherCount.textContent = `${total} shared`;
  }

  if (dom.chatReadyTitle) {
    dom.chatReadyTitle.textContent = selected.title || selected.id;
  }

  renderActiveTurnReply();
  updateComposerState();
  renderRecipeBar();
}

// --- ACTIVE-TAB BUILT-IN RECIPES ---

function setRecipeFeedback(text, kind = "") {
  if (!dom.recipeFeedback) return;
  if (!text) {
    dom.recipeFeedback.hidden = true;
    dom.recipeFeedback.textContent = "";
    dom.recipeFeedback.className = "inline-feedback";
    return;
  }
  dom.recipeFeedback.hidden = false;
  dom.recipeFeedback.textContent = text;
  dom.recipeFeedback.className = `inline-feedback${kind ? ` is-${kind}` : ""}`;
}

function getActiveTabRecipeContext() {
  const tab = state.currentTab;
  if (!state.status?.connected || !tab?.id || !tab?.url) {
    return null;
  }
  const recipe = matchRecipeForUrl(tab.url);
  if (!recipe) return null;
  const boundScript = state.scripts.find((s) => s && s.id === state.recipeWatch?.scriptId) || null;
  const isWatching = Boolean(
    state.recipeWatch &&
      state.recipeWatch.tabId === tab.id &&
      state.recipeWatch.recipeId === recipe.id,
  );
  return { tab, recipe, boundScript, isWatching };
}

function renderRecipeBar() {
  if (!dom.recipeBar) return;
  const ctx = getActiveTabRecipeContext();
  if (!ctx) {
    dom.recipeBar.hidden = true;
    return;
  }

  const { recipe, boundScript, isWatching } = ctx;
  const selectedThread = findThreadById(state.selectedThreadId);
  const boundThread = boundScript?.threadId ? findThreadById(boundScript.threadId) : null;
  const userScriptsAvailable = Boolean(state.status?.userScriptsAvailable);

  dom.recipeBar.hidden = false;
  dom.recipeTitle.textContent = recipe.title;
  dom.recipeNote.textContent = recipe.note;

  if (isWatching) {
    const targetName =
      boundThread?.title || boundScript?.threadId || selectedThread?.title || "shared chat";
    const modeLabel = boundScript?.autoSend
      ? "Auto-drafting in Aslan"
      : "Approve drafts in Activity";
    const switchHint =
      selectedThread && boundScript?.threadId && selectedThread.id !== boundScript.threadId
        ? ` · Stop to switch to ${selectedThread.title || selectedThread.id}`
        : "";
    dom.recipeStatusPill.textContent = "Watching";
    dom.recipeStatusPill.className = "pill pill-sent";
    dom.recipeMeta.textContent = `Target: ${targetName} · ${modeLabel}${switchHint}`;
    dom.btnRecipeAction.textContent = state.recipeBusy ? "Stopping…" : "Stop";
    dom.btnRecipeAction.className = "btn btn-danger-solid btn-xs";
    dom.btnRecipeAction.disabled = state.recipeBusy;
    return;
  }

  if (!userScriptsAvailable) {
    dom.recipeStatusPill.textContent = "Setup";
    dom.recipeStatusPill.className = "pill pill-pending";
    dom.recipeMeta.textContent = "Enable “Allow User Scripts” in Chrome extension details.";
    dom.btnRecipeAction.textContent = "Open Settings";
    dom.btnRecipeAction.className = "btn btn-warn btn-xs";
    dom.btnRecipeAction.disabled = state.recipeBusy;
    return;
  }

  dom.recipeStatusPill.textContent = "Off";
  dom.recipeStatusPill.className = "pill pill-dismissed";
  if (!selectedThread) {
    dom.recipeMeta.textContent = "Share a chat with Chrome first.";
    dom.btnRecipeAction.textContent = "Watch tab";
    dom.btnRecipeAction.className = "btn btn-primary btn-xs";
    dom.btnRecipeAction.disabled = true;
    return;
  }

  dom.recipeMeta.textContent = `Drafts to: ${selectedThread.title || selectedThread.id}`;
  dom.btnRecipeAction.textContent = state.recipeBusy ? "Starting…" : "Watch tab";
  dom.btnRecipeAction.className = "btn btn-primary btn-xs";
  dom.btnRecipeAction.disabled = state.recipeBusy;
}

async function refreshRecipeState() {
  const tab = await getActiveTab();
  state.currentTab = tab;
  if (!state.status?.connected || typeof tab?.id !== "number") {
    state.recipeWatch = null;
    state.watchedTabs = [];
    renderRecipeBar();
    renderRunningBar();
    return;
  }
  try {
    const res = await sendBgMessage({ type: "recipeGetTabState", tabId: tab.id });
    state.recipeWatch = res?.ok ? res.active || null : null;
    state.watchedTabs = res?.ok && Array.isArray(res.watchedTabs) ? res.watchedTabs : [];
  } catch {
    state.recipeWatch = null;
    state.watchedTabs = [];
  }
  renderRecipeBar();
  renderRunningBar();
  if (state.activeTab === "activity") {
    renderActivity();
  }
}

async function triggerRecipeAction() {
  const ctx = getActiveTabRecipeContext();
  if (!ctx || state.recipeBusy) return;
  const { tab, recipe, isWatching } = ctx;

  if (!isWatching && !state.status?.userScriptsAvailable) {
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
    return;
  }

  setRecipeFeedback("");
  if (isWatching) {
    state.recipeBusy = true;
    renderRecipeBar();
    try {
      const res = await sendBgMessage({ type: "recipeStopTab", tabId: tab.id });
      if (!res?.ok) {
        setRecipeFeedback(redactTokenText(res?.error || "Failed to stop watcher."), "error");
        return;
      }
      state.recipeWatch = null;
      recordLocalHistory({
        category: "scripts",
        title: `Stopped ${recipe.title}`,
        detail: tab.title || tab.url || "",
        status: "stopped",
        technical: `Tab ${tab.id}`,
      });
      setRecipeFeedback("Stopped watching this tab.");
      await refreshAllData({ silent: true });
    } catch (err) {
      setRecipeFeedback(redactTokenText(err?.message || err), "error");
    } finally {
      state.recipeBusy = false;
      renderRecipeBar();
      renderRunningBar();
      renderActivity();
    }
    return;
  }

  const selectedThread = findThreadById(state.selectedThreadId);
  if (!selectedThread) {
    setRecipeFeedback("Share a chat with Chrome first.", "error");
    return;
  }

  state.recipeBusy = true;
  renderRecipeBar();
  try {
    if (!chrome?.permissions || typeof chrome.permissions.request !== "function") {
      throw new Error("Site permission API is unavailable.");
    }
    const granted = await chrome.permissions.request({ origins: [recipe.origin] });
    if (!granted) {
      setRecipeFeedback(`Site access for ${recipe.hostname} was declined.`, "error");
      return;
    }

    const payload = await buildRecipeScriptPayload(recipe, selectedThread);
    const savedRes = await localApiFetch("/api/ext/scripts", { method: "POST", body: payload });
    const savedScript = savedRes?.script || payload;
    const approval = await sendBgMessage({
      type: "approveScript",
      script: { ...payload, id: savedScript.id || payload.id },
    });
    if (!approval?.ok) {
      throw new Error(approval?.error || "Script approval failed.");
    }

    const activated = await sendBgMessage({
      type: "recipeActivateTab",
      tabId: tab.id,
      scriptId: savedScript.id || payload.id,
      recipeId: recipe.id,
    });
    if (!activated?.ok) {
      throw new Error(activated?.error || "Failed to start watcher on this tab.");
    }

    state.recipeWatch = activated.active || null;
    recordLocalHistory({
      category: "scripts",
      title: `Started ${recipe.title}`,
      detail: `Target: ${selectedThread.title || selectedThread.id}`,
      status: "sent",
      technical: `Tab ${tab.id} · ${recipe.origin}`,
    });
    setRecipeFeedback(recipe.startedFeedback, "ok");
    await refreshAllData({ silent: true });
  } catch (err) {
    setRecipeFeedback(redactTokenText(err?.message || err), "error");
  } finally {
    state.recipeBusy = false;
    renderRecipeBar();
    renderRunningBar();
    renderActivity();
  }
}

// --- SCRIPT FORM (INSIDE ACTIVITY) ---

function populateScriptThreadSelect(selectedThreadId = "") {
  clearNode(dom.scriptThreadSelect);
  const q = state.scriptThreadQuery.trim().toLowerCase();

  dom.scriptThreadSelect.appendChild(
    el("option", { value: "__aslan__", text: "No chat (page only)" }),
  );

  let foundSelected = false;
  for (const thread of state.threads) {
    const hay = [thread.title, thread.projectTitle, thread.id]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q && !hay.includes(q) && thread.id !== selectedThreadId) continue;

    const parts = [thread.title || thread.id];
    if (thread.projectTitle) parts.push(thread.projectTitle);
    const opt = el("option", { value: thread.id, text: parts.join(" · ") });
    if (thread.id === selectedThreadId) {
      opt.selected = true;
      foundSelected = true;
    }
    dom.scriptThreadSelect.appendChild(opt);
  }

  if (selectedThreadId && !foundSelected) {
    const fallbackOpt = el("option", {
      value: selectedThreadId,
      text: "Chat no longer shared",
      selected: true,
    });
    dom.scriptThreadSelect.appendChild(fallbackOpt);
  } else if (!selectedThreadId) {
    dom.scriptThreadSelect.value = "__aslan__";
  }
}

function openScriptForm(script = null, prefillThread = null) {
  setPipeDrawerOpen(false);
  dom.scriptFormError.hidden = true;
  dom.scriptFormError.textContent = "";
  state.scriptThreadQuery = "";
  dom.scriptThreadFilter.value = "";

  state.reviewedScript = script;
  if (dom.scriptDestination) {
    dom.scriptDestination.textContent =
      script && !script.threadId && script.targetKind === "aslan"
        ? "Choose a shared chat to send events to your agent."
        : "";
  }

  if (script) {
    state.editingScriptId = script.id;
    dom.scriptFormTitle.textContent = state.approvedIds.includes(script.id)
      ? `Edit Script · ${script.name}`
      : `Review Script · ${script.name}`;
    dom.scriptName.value = script.name || "";
    dom.scriptMatches.value = Array.isArray(script.matches) ? script.matches.join("\n") : "";
    dom.scriptWorld.value = script.world === "MAIN" ? "MAIN" : "USER_SCRIPT";
    dom.scriptAutoSend.checked = Boolean(script.autoSend);
    dom.scriptEnabled.checked = script.enabled !== false;
    dom.scriptCode.value = script.code || "";
    populateScriptThreadSelect(script.threadId || "");
  } else {
    state.editingScriptId = null;
    dom.scriptFormTitle.textContent = "New Script";
    dom.scriptName.value = "";
    dom.scriptMatches.value = "";
    dom.scriptWorld.value = "USER_SCRIPT";
    dom.scriptAutoSend.checked = false;
    dom.scriptEnabled.checked = true;
    dom.scriptCode.value = "";
    const targetId = prefillThread?.id || state.selectedThreadId || "";
    populateScriptThreadSelect(targetId);
  }

  dom.scriptForm.hidden = false;
  dom.scriptName.focus();
}

function closeScriptForm() {
  state.editingScriptId = null;
  state.reviewedScript = null;
  dom.scriptForm.hidden = true;
  dom.scriptFormError.hidden = true;
}

// --- ACTIVITY TAB ---

function makeTechDetails(detailKey, summaryText, contentNodes) {
  const isOpen = state.expandedDetailIds.has(detailKey);
  return el(
    "details",
    {
      className: "tech-details",
      open: isOpen,
      onToggle: (ev) => {
        if (ev.currentTarget.open) {
          state.expandedDetailIds.add(detailKey);
        } else {
          state.expandedDetailIds.delete(detailKey);
        }
      },
    },
    el("summary", { text: summaryText }),
    ...contentNodes.filter(Boolean),
  );
}

function buildActivityItems() {
  const items = [];
  const connected = Boolean(state.status?.connected);
  const scriptErrors = state.status?.scriptErrors || {};
  const watchedTabs = getLiveWatchedTabs();
  const livePipes = getLivePipes();

  // 1. Live running chat turn
  if (state.activeTurn?.status === "running") {
    const turn = state.activeTurn;
    const label = turn.threadTitle || turn.threadId;
    items.push({
      id: `turn:${turn.threadId}`,
      categories: new Set(["all", "running"]),
      priority: 1,
      searchText: `reply running chat ${label} ${turn.text || ""}`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card card-running" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: `Replying in ${label}` }),
              el("div", { className: "muted-text", text: "Active chat turn" }),
            ),
            el("span", { className: "pill pill-failed", text: "Running" }),
          ),
          el(
            "div",
            { className: "card-footer" },
            el("button", {
              type: "button",
              className: "btn btn-ghost btn-2xs",
              text: "Open chat",
              onClick: () => switchTab("chat"),
            }),
            el("button", {
              type: "button",
              className: "btn btn-danger-solid btn-xs",
              text: "Stop",
              onClick: () => stopActiveTurn(),
            }),
          ),
          makeTechDetails(`turn:${turn.threadId}`, "Technical details", [
            el("div", {
              className: "tech-kv",
              text: `Chat ID: ${turn.threadId}${turn.turnId ? ` · Turn: ${turn.turnId}` : ""}`,
            }),
          ]),
        ),
    });
  }

  // 2. Active watched tabs (recipes) + current tab recipe if matched and not yet active
  const watchedTabIds = new Set();
  for (const entry of watchedTabs) {
    watchedTabIds.add(entry.tabId);
    const recipe = getRecipeById(entry.recipeId) || getRecipeByScriptId(entry.scriptId);
    const title = recipe ? recipe.title : "Tab watcher";
    const boundScript = state.scripts.find((s) => s && s.id === entry.scriptId) || null;
    const boundThread = boundScript?.threadId ? findThreadById(boundScript.threadId) : null;
    const targetName = boundThread?.title || boundScript?.threadId || "shared chat";
    items.push({
      id: `watch:${entry.tabId}`,
      categories: new Set(["all", "running", "scripts"]),
      priority: 2,
      searchText: `watch recipe running ${title} ${entry.tabTitle || ""} ${entry.tabUrl || ""} ${entry.origin || ""} ${targetName}`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card card-running" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: title }),
              el("div", {
                className: "card-sub",
                text: `Watching ${entry.tabTitle || `tab ${entry.tabId}`} · Drafts to ${targetName}`,
              }),
            ),
            el("span", { className: "pill pill-sent", text: "Watching" }),
          ),
          el(
            "div",
            { className: "card-footer" },
            el("span", {
              className: "muted-text",
              text: entry.startedAt ? `Started ${formatRelativeTime(entry.startedAt)}` : "Active on this tab",
            }),
            el("button", {
              type: "button",
              className: "btn btn-danger-solid btn-xs",
              text: "Stop",
              onClick: async () => {
                await sendBgMessage({ type: "recipeStopTab", tabId: entry.tabId });
                recordLocalHistory({
                  category: "scripts",
                  title: `Stopped ${title}`,
                  detail: entry.tabTitle || entry.tabUrl || "",
                  status: "stopped",
                  technical: `Tab ${entry.tabId}`,
                });
                await refreshAllData({ silent: true });
              },
            }),
          ),
          makeTechDetails(`watch:${entry.tabId}`, "Technical details", [
            el("div", {
              className: "tech-kv",
              text: `Origin: ${entry.origin || "—"} · Script: ${entry.scriptId} · Tab: ${entry.tabId}`,
            }),
          ]),
        ),
    });
  }

  const activeRecipeCtx = getActiveTabRecipeContext();
  if (activeRecipeCtx && !activeRecipeCtx.isWatching && !watchedTabIds.has(activeRecipeCtx.tab.id)) {
    const { recipe, tab } = activeRecipeCtx;
    const userScriptsAvailable = Boolean(state.status?.userScriptsAvailable);
    const hasChat = Boolean(findThreadById(state.selectedThreadId));
    items.push({
      id: `recipe-avail:${recipe.id}`,
      categories: new Set(["all", "scripts"]),
      priority: 3,
      searchText: `recipe watch tab ${recipe.title} ${recipe.note} ${recipe.hostname} ${tab.title || ""}`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: recipe.title }),
              el("div", { className: "card-sub", text: recipe.note }),
            ),
            el("span", {
              className: userScriptsAvailable ? "pill pill-dismissed" : "pill pill-pending",
              text: userScriptsAvailable ? "Available" : "Setup",
            }),
          ),
          el(
            "div",
            { className: "card-footer" },
            el("span", { className: "muted-text", text: "Current tab watcher" }),
            el("button", {
              type: "button",
              className: userScriptsAvailable ? "btn btn-primary btn-xs" : "btn btn-warn btn-xs",
              text: userScriptsAvailable ? "Watch tab" : "Open Settings",
              disabled: state.recipeBusy || (userScriptsAvailable && !hasChat),
              onClick: () => triggerRecipeAction(),
            }),
          ),
          makeTechDetails(`recipe-avail:${recipe.id}`, "Technical details", [
            el("div", {
              className: "tech-kv",
              text: `Site: ${recipe.origin} · Mode: Isolated script · Auto-send: Off`,
            }),
          ]),
        ),
    });
  }

  // 3. Active local tab streams (pipes)
  for (const pipe of livePipes) {
    const kb = (Number(pipe.bytesSent || 0) / 1024).toFixed(1);
    const tabTitle = pipe.tabTitle || `Tab ${pipe.tabId ?? ""}`.trim();
    const audioNote = pipe.captureAudio
      ? pipe.includeMic
        ? "Tab audio + mic"
        : "Tab audio"
      : "Data only";
    items.push({
      id: `pipe:${pipe.tabId ?? pipe.wsUrl}`,
      categories: new Set(["all", "running", "connections"]),
      priority: 2,
      searchText: `pipe stream connection running ${tabTitle} ${pipe.tabUrl || ""} ${pipe.wsUrl || ""} ${audioNote}`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card card-running" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: `Local stream · ${tabTitle}` }),
              el("div", {
                className: "card-sub",
                text: `${audioNote} · ${pipe.framesSent || 0} frames (${kb} KB)`,
              }),
            ),
            el("span", {
              className: pipe.wsState === "error" ? "pill pill-failed" : "pill pill-sent",
              text: pipe.wsState === "connected" ? "Live" : pipe.wsState || "Active",
            }),
          ),
          el(
            "div",
            { className: "card-footer" },
            el("button", {
              type: "button",
              className: "btn btn-ghost btn-2xs",
              text: "Configure",
              onClick: () => setPipeDrawerOpen(true),
            }),
            el("button", {
              type: "button",
              className: "btn btn-danger-solid btn-xs",
              text: "Stop",
              disabled: state.pipeBusy,
              onClick: async () => {
                if (typeof pipe.tabId !== "number") return;
                await sendBgMessage({ type: "pipeStop", tabId: pipe.tabId });
                recordLocalHistory({
                  category: "connections",
                  title: "Stopped local tab stream",
                  detail: tabTitle,
                  status: "stopped",
                  technical: pipe.wsUrl || "",
                });
                await refreshPipeState();
                renderActivity();
              },
            }),
          ),
          makeTechDetails(`pipe:${pipe.tabId ?? pipe.wsUrl}`, "Technical details", [
            el("div", {
              className: "tech-kv",
              text: `Address: ${pipe.wsUrl || "—"} · Messages: ${pipe.messagesReceived || 0}`,
            }),
            pipe.micWarning ? el("div", { className: "muted-text", text: pipe.micWarning }) : null,
          ]),
        ),
    });
  }

  // 4. Pending script events (Approvals)
  for (const ev of state.events) {
    const isPending = ev.status === "pending";
    const destination = findThreadById(ev.threadId)?.title || "shared chat";
    const snippet = ev.payload?.text || ev.payload?.message;
    const busy = state.busyEvents.has(ev.id);
    const statusClass = isPending
      ? "pill-pending"
      : ev.status === "sent"
        ? "pill-sent"
        : ev.status === "failed"
          ? "pill-failed"
          : "pill-dismissed";
    const statusLabel = isPending
      ? "Needs approval"
      : ev.status === "sent"
        ? "Approved"
        : ev.status === "failed"
          ? "Failed"
          : ev.status === "sending" ? "Sending…" : "Dismissed";
    const formattedPayload = (() => {
      try {
        return JSON.stringify(ev.payload ?? {}, null, 2);
      } catch {
        return String(ev.payload ?? "");
      }
    })();

    items.push({
      id: `event:${ev.id}`,
      categories: new Set(["all", "approvals"]),
      priority: isPending ? 3 : 7,
      searchText: `event approval ${destination} ${ev.scriptName || ""} ${ev.scriptId || ""} ${ev.event || ""} ${ev.title || ""} ${ev.url || ""} ${ev.status || ""} ${formattedPayload}`.toLowerCase(),
      render: () => {
        const urlNode = ev.url
          ? el("a", {
              className: "event-link",
              href: ev.url,
              text: ev.title ? `${ev.title} — ${ev.url}` : ev.url,
              onClick: (clickEv) => {
                clickEv.preventDefault();
                if (/^https?:\/\//i.test(ev.url)) {
                  chrome.tabs.create({ url: ev.url });
                }
              },
            })
          : null;

        const actionsFooter = isPending
          ? el(
              "div",
              { className: "card-footer" },
              el("span", { className: "muted-text", text: "Send to " + destination }),
              el(
                "div",
                { className: "card-footer-group" },
                el("button", {
                  type: "button",
                  className: "btn btn-ghost btn-2xs",
                  text: "Dismiss",
                  disabled: busy,
                  onClick: () => handleEventAction(ev.id, "dismiss"),
                }),
                el("button", {
                  type: "button",
                  className: "btn btn-ok btn-2xs",
                  text: busy ? "Sending…" : "Approve & Send",
                  disabled: busy,
                  onClick: () => handleEventAction(ev.id, "approve"),
                }),
              ),
            )
          : null;

        return el(
          "article",
          { className: `card${isPending ? " card-pending" : ""}` },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", {
                className: "card-title",
                text: `${ev.scriptName || ev.scriptId || "Script"} · ${ev.event || "event"}`,
              }),
              el("div", { className: "muted-text", text: formatRelativeTime(ev.createdAt) }),
            ),
            el("span", { className: `pill ${statusClass}`, text: statusLabel }),
          ),
          urlNode,
          isPending ? el("div", {
            className: "event-preview",
            text: typeof snippet === "string" ? snippet : formattedPayload,
          }) : null,
          ev.reply ? el("div", { className: "event-reply", text: String(ev.reply) }) : null,
          ev.error ? el("div", { className: "event-error", text: String(ev.error) }) : null,
          actionsFooter,
          makeTechDetails(`event:${ev.id}`, "Technical details", [
            el("pre", { className: "code-block", text: formattedPayload }),
          ]),
        );
      },
    });
  }

  // 5. Saved scripts (Scripts; also Running when enabled+approved; also Approvals when needing review)
  for (const script of state.scripts) {
    const busy = state.busyScripts.has(script.id);
    const isApproved = state.approvedIds.includes(script.id);
    const isRunning = Boolean(script.enabled && isApproved);
    const boundThread = script.threadId ? findThreadById(script.threadId) : null;
    const targetLabel =
      script.targetKind === "aslan" && !script.threadId
        ? "Page only"
        : boundThread
          ? `Chat: ${boundThread.title || boundThread.id}`
          : script.threadId
            ? "Chat no longer shared"
            : "Unbound";
    const matchesList = Array.isArray(script.matches) ? script.matches : [];
    const regError = scriptErrors[script.id];

    const cats = new Set(["all", "scripts"]);
    if (isRunning) cats.add("running");
    if (!isApproved) cats.add("approvals");

    items.push({
      id: `script:${script.id}`,
      categories: cats,
      priority: !isApproved ? 4 : isRunning ? 5 : 6,
      searchText: `script ${script.name || ""} ${script.id || ""} ${matchesList.join(" ")} ${targetLabel} ${script.world || ""} ${script.code || ""}`.toLowerCase(),
      render: () => {
        const enabledToggle = el(
          "label",
          { className: "toggle-label" },
          el("input", {
            type: "checkbox",
            checked: Boolean(script.enabled),
            disabled: busy,
            onChange: () => toggleScriptFlag(script, { enabled: !script.enabled }),
          }),
          el("span", { text: "Enabled" }),
        );

        const autoSendToggle = el(
          "label",
          { className: "toggle-label" },
          el("input", {
            type: "checkbox",
            checked: Boolean(script.autoSend),
            disabled: busy,
            onChange: () => {
              openScriptForm(script);
              dom.scriptAutoSend.checked = !script.autoSend;
            },
          }),
          el("span", { text: "Auto-send" }),
        );

        const editBtn = el("button", {
          type: "button",
          className: isApproved ? "btn btn-ghost btn-2xs" : "btn btn-warn btn-2xs",
          text: isApproved ? "View / Edit" : "Review",
          disabled: busy,
          onClick: () => openScriptForm(script),
        });

        const isConfirmingDelete = state.deleteConfirmId === script.id;
        const deleteBtn = el("button", {
          type: "button",
          className: isConfirmingDelete ? "btn btn-danger-confirm btn-2xs" : "btn btn-danger-soft btn-2xs",
          text: isConfirmingDelete ? "Confirm?" : "Delete",
          disabled: busy,
          onClick: () => {
            if (!isConfirmingDelete) {
              state.deleteConfirmId = script.id;
              renderActivity();
              return;
            }
            state.deleteConfirmId = null;
            deleteScript(script.id);
          },
        });

        const statusBadge = !isApproved
          ? el("span", { className: "pill pill-pending", text: "Needs review" })
          : isRunning
            ? el("span", { className: "pill pill-sent", text: "Active" })
            : el("span", { className: "pill pill-dismissed", text: "Paused" });

        return el(
          "article",
          { className: `card${!isApproved ? " card-pending" : ""}` },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: script.name || script.id }),
              el("div", {
                className: "card-sub",
                text: `${targetLabel}${matchesList.length ? ` · ${matchesList[0]}${matchesList.length > 1 ? ` (+${matchesList.length - 1})` : ""}` : ""}`,
              }),
            ),
            statusBadge,
          ),
          regError
            ? el("div", { className: "event-error", text: `Chrome: ${regError}` })
            : null,
          el(
            "div",
            { className: "card-footer" },
            el("div", { className: "card-footer-group" }, enabledToggle, autoSendToggle),
            el("div", { className: "card-footer-group" }, editBtn, deleteBtn),
          ),
          makeTechDetails(`script:${script.id}`, "Technical details", [
            el("div", {
              className: "tech-kv",
              text: `Environment: ${script.world || "USER_SCRIPT"} · ID: ${script.id}`,
            }),
            matchesList.length > 0
              ? el(
                  "div",
                  { className: "pills-row" },
                  matchesList.map((m) => el("span", { className: "pill pill-mono", text: m })),
                )
              : null,
            script.code
              ? el("pre", {
                  className: "code-block",
                  text: String(script.code).slice(0, 600),
                })
              : null,
          ]),
        );
      },
    });
  }

  // 6. Connections overview cards
  const bridgeName = state.status?.overview?.bridgeName || "Aslan";
  const connStatusLabel = state.status?.connected
    ? state.status.wsConnected
      ? "Connected"
      : state.status.reachable
        ? "Connecting…"
        : "Offline"
    : "Disconnected";
  const connPillClass =
    connStatusLabel === "Connected"
      ? "pill-sent"
      : connStatusLabel === "Connecting…"
        ? "pill-pending"
        : connStatusLabel === "Offline"
          ? "pill-failed"
          : "pill-dismissed";

  items.push({
    id: "conn:aslan",
    categories: new Set(["connections"]),
    priority: 5,
    searchText: `connection aslan ${bridgeName} ${connStatusLabel} ${state.status?.baseUrl || ""}`.toLowerCase(),
    render: () =>
      el(
        "article",
        { className: "card" },
        el(
          "div",
          { className: "card-top" },
          el(
            "div",
            null,
            el("div", { className: "card-title", text: bridgeName }),
            el("div", {
              className: "card-sub",
              text: connected
                ? `${state.threads.length} shared chat${state.threads.length === 1 ? "" : "s"}`
                : "Not paired with Aslan",
            }),
          ),
          el("span", { className: `pill ${connPillClass}`, text: connStatusLabel }),
        ),
        el(
          "div",
          { className: "card-footer" },
          el("button", {
            type: "button",
            className: "btn btn-ghost btn-2xs",
            text: "Manage in Permissions",
            onClick: () => switchTab("permissions"),
          }),
          connected
            ? el("button", {
                type: "button",
                className: "btn btn-ghost btn-2xs",
                text: "Open Aslan",
                onClick: () => openPairedChats(),
              })
            : el("button", {
                type: "button",
                className: "btn btn-primary btn-2xs",
                text: "Connect",
                onClick: () => {
                  setConnectBarOpen(true);
                  dom.connectInput.focus();
                },
              }),
        ),
        makeTechDetails("conn:aslan", "Technical details", [
          el("div", {
            className: "tech-kv",
            text: `Address: ${state.status?.baseUrl || DEFAULT_BASE_URL} · Synced scripts: ${Number(state.status?.registeredCount || 0)}`,
          }),
        ]),
      ),
  });

  if (livePipes.length === 0) {
    items.push({
      id: "conn:pipe-idle",
      categories: new Set(["connections"]),
      priority: 6,
      searchText: `local tab stream pipe audio localhost connection`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: "Local tab stream" }),
              el("div", {
                className: "card-sub",
                text: "Stream this tab’s script messages or audio to an app on this computer.",
              }),
            ),
            el("span", { className: "pill pill-dismissed", text: "Idle" }),
          ),
          el(
            "div",
            { className: "card-footer" },
            el("span", { className: "muted-text", text: "No active stream" }),
            el("button", {
              type: "button",
              className: "btn btn-primary btn-2xs",
              text: "Start stream",
              onClick: () => setPipeDrawerOpen(true),
            }),
          ),
        ),
    });
  }

  // 7. Recent local session history
  for (const h of state.localHistory) {
    const hCats = new Set(["all"]);
    if (h.category === "scripts") hCats.add("scripts");
    if (h.category === "connections") hCats.add("connections");
    if (h.category === "approvals") hCats.add("approvals");
    const pillClass =
      h.status === "sent"
        ? "pill-sent"
        : h.status === "stopped"
          ? "pill-dismissed"
          : "pill-dismissed";
    items.push({
      id: `hist:${h.id}`,
      categories: hCats,
      priority: 8,
      searchText: `history ${h.title} ${h.detail} ${h.technical}`.toLowerCase(),
      render: () =>
        el(
          "article",
          { className: "card" },
          el(
            "div",
            { className: "card-top" },
            el(
              "div",
              null,
              el("div", { className: "card-title", text: h.title }),
              el("div", { className: "muted-text", text: formatRelativeTime(h.at) }),
            ),
            el("span", { className: `pill ${pillClass}`, text: h.status || "History" }),
          ),
          h.detail ? el("div", { className: "card-sub", text: h.detail }) : null,
          h.technical
            ? makeTechDetails(`hist:${h.id}`, "Technical details", [
                el("div", { className: "tech-kv", text: h.technical }),
              ])
            : null,
        ),
    });
  }

  items.sort((a, b) => a.priority - b.priority);
  return items;
}

function updateFilterChipBadges(allItems) {
  const runningCount = allItems.filter((i) => i.categories.has("running")).length;
  const pendingEventCount = state.events.filter((e) => e.status === "pending").length;
  const unapprovedScriptCount = state.scripts.filter((s) => !state.approvedIds.includes(s.id)).length;
  const pendingApprovalsCount = pendingEventCount + unapprovedScriptCount;

  const chipLabels = [
    [dom.filterAll, "All", 0],
    [dom.filterRunning, "Running", runningCount],
    [dom.filterScripts, "Scripts", state.scripts.length],
    [dom.filterConnections, "Connections", getLivePipes().length],
    [dom.filterApprovals, "Approvals", pendingApprovalsCount],
  ];

  for (const [chip, label, count] of chipLabels) {
    if (!chip) continue;
    clearNode(chip);
    chip.appendChild(document.createTextNode(label));
    if (count > 0) {
      chip.appendChild(el("span", { className: "filter-chip-count", text: String(count) }));
    }
    const active = filterNameForChip(chip) === state.activityFilter;
    chip.classList.toggle("is-active", active);
    chip.setAttribute("aria-pressed", active ? "true" : "false");
  }

  const liveRunningTasks =
    (state.activeTurn?.status === "running" ? 1 : 0) +
    getLiveWatchedTabs().length +
    getLivePipes().length;

  if (dom.countActivity) {
    dom.countActivity.classList.remove("is-pending", "is-live");
    if (pendingApprovalsCount > 0) {
      dom.countActivity.textContent = String(pendingApprovalsCount);
      dom.countActivity.classList.add("is-pending");
      dom.countActivity.hidden = false;
    } else if (liveRunningTasks > 0) {
      dom.countActivity.textContent = String(liveRunningTasks);
      dom.countActivity.classList.add("is-live");
      dom.countActivity.hidden = false;
    } else {
      dom.countActivity.hidden = true;
    }
  }
}

function renderActivity() {
  if (dom.btnNewScript) {
    dom.btnNewScript.disabled = !state.status?.connected;
  }

  const allItems = buildActivityItems();
  updateFilterChipBadges(allItems);

  const q = state.activityQuery.trim().toLowerCase();
  const filtered = allItems.filter((item) => {
    if (!item.categories.has(state.activityFilter)) return false;
    if (q && !item.searchText.includes(q)) return false;
    return true;
  });

  if (filtered.length === 0) {
    if (q) {
      renderEmpty(
        dom.activityList,
        "No matching activity",
        "Try another search term or switch filters above.",
      );
      return;
    }
    if (!state.status?.connected && state.activityFilter !== "connections") {
      renderEmpty(
        dom.activityList,
        "Connect to view activity",
        "Connect Chrome to Aslan to manage scripts, tab watchers, and approvals.",
      );
      return;
    }
    const emptyMap = {
      all: ["No activity yet", "Scripts, tab watchers, local streams, and approvals will appear here."],
      running: ["Nothing running right now", "Active chat replies, tab watchers, local streams, and enabled scripts show up here."],
      scripts: [
        "No scripts yet",
        el("span", null, "Click + Script above or run ", el("code", { text: "aslan ext add" }), "."),
      ],
      connections: ["No active connections", "Start a local tab stream or manage your Aslan pairing in Permissions."],
      approvals: ["No approvals right now", "Script reviews and events waiting for approval appear here."],
    };
    const [title, body] = emptyMap[state.activityFilter] || emptyMap.all;
    renderEmpty(dom.activityList, title, body);
    return;
  }

  clearNode(dom.activityList);
  for (const item of filtered) {
    dom.activityList.appendChild(item.render());
  }
}

// --- DATA FETCHING & MUTATIONS ---

async function refreshAllData({ silent = false } = {}) {
  await loadStoredConfig();
  const status = await sendBgMessage({ type: "getStatus", verify: !silent });
  state.status = status;
  renderStatus();

  if (!status?.connected) {
    state.threads = [];
    state.scripts = [];
    state.approvedIds = [];
    state.events = [];
    state.recipeWatch = null;
    state.watchedTabs = [];
    setRecipeFeedback("");
    if (!state.pendingPair && (!silent || status?.reconnectRequired)) {
      setConnectBarOpen(true);
    }
    if (status?.reconnectNotice) {
      setConnectFeedback(status.reconnectNotice, "error");
    }
    renderChat();
    renderActivity();
    renderRecipeBar();
    renderRunningBar();
    return;
  }

  try {
    const [threadsRes, scriptsRes, eventsRes] = await Promise.all([
      rpcCall("thread.list", { includeExisting: true }),
      localApiFetch("/api/ext/scripts"),
      localApiFetch("/api/ext/events"),
    ]);

    state.threads = (Array.isArray(threadsRes.threads) ? threadsRes.threads : [])
      .map(normalizeThread)
      .filter(Boolean);
    state.scripts = Array.isArray(scriptsRes.scripts) ? scriptsRes.scripts : [];
    state.approvedIds = state.scripts.length
      ? (await sendBgMessage({ type: "scriptApprovals", scripts: state.scripts }))?.approvedIds || []
      : [];
    state.events = Array.isArray(eventsRes.events) ? eventsRes.events : [];

    // Keep events sorted newest first.
    state.events.sort((a, b) => {
      const ta = Date.parse(String(b.createdAt || "")) || Number(b.createdAt) || 0;
      const tb = Date.parse(String(a.createdAt || "")) || Number(a.createdAt) || 0;
      return ta - tb;
    });

    // Handle chat revocation cleanly (clear any cached reply/history for revoked chats).
    if (state.activeTurn && !findThreadById(state.activeTurn.threadId)) {
      state.activeTurn = null;
      persistLastReply(null, { immediate: true });
    }
    pruneRevokedChatHistory();
    if (state.selectedThreadId && !findThreadById(state.selectedThreadId)) {
      state.selectedThreadId = state.threads[0]?.id || "";
      persistSelectedThread(state.selectedThreadId);
    }

    if (state.status) {
      let statusChanged = false;
      if (!state.status.reachable) {
        state.status.reachable = true;
        statusChanged = true;
      }
      if (!state.status.wsConnected) {
        state.status.wsConnected = true;
        statusChanged = true;
      }
      if (statusChanged) {
        renderStatus();
      }
    }
  } catch (err) {
    if (err?.authRevoked || err?.code === -32001) {
      applyDisconnectedNotice(redactTokenText(err?.message || REVOKED_RECONNECT_TEXT));
      return;
    }
    if (!silent) {
      setConnectFeedback(redactTokenText(err?.message || err), "error");
    }
  }

  renderChat();
  renderActivity();
  await refreshRecipeState();
}

async function toggleScriptFlag(script, patch) {
  state.busyScripts.add(script.id);
  renderActivity();
  try {
    await localApiFetch("/api/ext/scripts/toggle", {
      method: "POST",
      body: { id: script.id, ...patch },
    });
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(redactTokenText(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyScripts.delete(script.id);
    renderActivity();
  }
}

async function deleteScript(scriptId) {
  state.busyScripts.add(scriptId);
  renderActivity();
  try {
    await localApiFetch("/api/ext/scripts/delete", {
      method: "POST",
      body: { id: scriptId },
    });
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(redactTokenText(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyScripts.delete(scriptId);
    renderActivity();
  }
}

async function handleEventAction(eventId, action) {
  state.busyEvents.add(eventId);
  renderActivity();
  try {
    const endpoint = action === "approve" ? "/api/ext/events/approve" : "/api/ext/events/dismiss";
    await localApiFetch(endpoint, {
      method: "POST",
      body: { id: eventId },
    });
    recordLocalHistory({
      category: "approvals",
      title: action === "approve" ? "Approved script event" : "Dismissed script event",
      status: action === "approve" ? "sent" : "dismissed",
      technical: `Event: ${eventId}`,
    });
    await sendBgMessage({ type: "refreshBadge" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(redactTokenText(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyEvents.delete(eventId);
    renderActivity();
  }
}

async function getActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  } catch {
    return null;
  }
}

// --- LOCAL PIPE DRAWER ---

function setPipeFeedback(text, kind = "") {
  if (!dom.pipeFeedback) return;
  if (!text) {
    dom.pipeFeedback.hidden = true;
    dom.pipeFeedback.textContent = "";
    dom.pipeFeedback.className = "inline-feedback";
    return;
  }
  dom.pipeFeedback.hidden = false;
  dom.pipeFeedback.textContent = text;
  dom.pipeFeedback.className = `inline-feedback${kind ? ` is-${kind}` : ""}`;
}

function renderPipe() {
  const tab = state.currentTab;
  const isWebTab = Boolean(tab?.id && tab?.url && /^https?:\/\//i.test(tab.url));
  dom.pipeTabLabel.textContent = tab?.url
    ? `${tab.title || "Untitled tab"} — ${tab.url}`
    : "No active web page tab detected.";

  if (!dom.pipeWsUrl.value && state.pipeLastWsUrl) {
    dom.pipeWsUrl.value = state.pipeLastWsUrl;
  }

  const active = state.pipeState;
  if (active && active.active) {
    dom.pipeStatePill.textContent = active.wsState === "connected" ? "Live" : active.wsState || "Active";
    dom.pipeStatePill.className =
      active.wsState === "error" ? "pill pill-failed" : "pill pill-sent";
    dom.pipeSummary.textContent = active.wsUrl;
    dom.btnPipeStop.hidden = false;
    dom.btnPipeStop.disabled = state.pipeBusy;
    dom.btnPipeStart.textContent = "Restart stream";
    dom.btnPipeStart.disabled = state.pipeBusy || !isWebTab;

    dom.pipeStatsCard.hidden = false;
    const kb = (Number(active.bytesSent || 0) / 1024).toFixed(1);
    dom.pipeStatsMeta.textContent = `${active.framesSent || 0} frames · ${kb} KB · ${active.messagesReceived || 0} msgs`;
    const parts = [
      active.captureAudio ? "Tab audio: on" : "Data only",
      active.includeMic ? "Mic: on" : "Mic: off",
    ];
    if (active.micWarning) parts.push(active.micWarning);
    dom.pipeStatsDetail.textContent = parts.join(" · ");

    clearNode(dom.pipeRecentList);
    for (const item of state.pipeRecent.slice(-8).reverse()) {
      let preview = "";
      try {
        if (item?.data?.type === "binary") {
          preview = `[binary ${item.data.byteLength || 0} bytes]`;
        } else {
          preview = JSON.stringify(item?.data ?? item);
        }
      } catch {
        preview = String(item?.data ?? "");
      }
      if (preview.length > 180) preview = `${preview.slice(0, 177)}…`;
      dom.pipeRecentList.appendChild(el("div", { className: "pipe-msg-row", text: preview }));
    }
  } else {
    dom.pipeStatePill.textContent = "Idle";
    dom.pipeStatePill.className = "pill pill-dismissed";
    dom.pipeSummary.textContent = "Direct connection between this tab and a local app";
    dom.btnPipeStop.hidden = true;
    dom.btnPipeStart.textContent = "Start stream";
    dom.btnPipeStart.disabled = state.pipeBusy || !isWebTab;
    dom.pipeStatsCard.hidden = true;
  }

  renderRunningBar();
}

async function refreshPipeState() {
  const tab = await getActiveTab();
  state.currentTab = tab;
  const res = await sendBgMessage({
    type: "pipeGetState",
    tabId: typeof tab?.id === "number" ? tab.id : null,
  });
  if (res?.ok) {
    state.pipeState = res.activePipe || null;
    state.allPipes = Array.isArray(res.allPipes) ? res.allPipes : [];
    state.pipeRecent = Array.isArray(res.recentMessages) ? res.recentMessages : [];
    if (res.lastWsUrl) state.pipeLastWsUrl = res.lastWsUrl;
  }
  renderPipe();
  if (state.activeTab === "activity") {
    renderActivity();
  }
}

// --- EVENT WIRING ---

for (const btn of dom.tabButtons) {
  btn.addEventListener("click", () => {
    switchTab(tabNameForButton(btn));
  });
}

for (const chip of dom.activityFilters) {
  chip.addEventListener("click", () => {
    state.activityFilter = filterNameForChip(chip);
    renderActivity();
  });
}

dom.statusPill.addEventListener("click", () => {
  if (state.status?.connected) {
    switchTab("permissions");
  } else {
    setConnectBarOpen(true);
    dom.connectInput.focus();
  }
});

dom.btnStopRunning.addEventListener("click", () => {
  stopAllRunning().catch(() => {});
});

dom.btnToggleConnect.addEventListener("click", () => {
  setConnectBarOpen(!state.connectOpen);
  if (state.connectOpen) {
    dom.connectInput.focus();
  }
});

dom.btnCloseConnect.addEventListener("click", () => {
  setConnectBarOpen(false);
});

dom.btnChatConnect.addEventListener("click", () => {
  setConnectBarOpen(true);
  dom.connectInput.focus();
});

dom.btnSetupAgent.addEventListener("click", () => {
  openPairedChats();
});

dom.btnOpenAslan.addEventListener("click", () => {
  openPairedChats();
});

dom.btnRefreshChats.addEventListener("click", () => {
  refreshAllData({ silent: false }).catch(() => {});
});

dom.chatSwitcherSelect.addEventListener("change", () => {
  state.selectedThreadId = dom.chatSwitcherSelect.value;
  persistSelectedThread(state.selectedThreadId);
  renderChat();
  dom.composerInput.focus();
});

dom.btnSync.addEventListener("click", async () => {
  dom.btnSync.disabled = true;
  try {
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: false });
    await refreshPipeState();
  } finally {
    dom.btnSync.disabled = false;
  }
});

function applyDisconnectedNotice(message) {
  state.config = { baseUrl: state.config.baseUrl || DEFAULT_BASE_URL, token: "" };
  state.status = {
    ...(state.status || {}),
    ok: true,
    connected: false,
    reachable: false,
    wsConnected: false,
    hasToken: false,
    reconnectRequired: true,
    reconnectNotice: message,
  };
  state.threads = [];
  state.scripts = [];
  state.approvedIds = [];
  state.events = [];
  state.recipeWatch = null;
  state.watchedTabs = [];
  setRecipeFeedback("");
  closeScriptForm();
  renderStatus();
  setConnectBarOpen(true);
  setConnectFeedback(message, "error");
  renderChat();
  renderActivity();
  renderRecipeBar();
  renderRunningBar();
}

dom.btnPairConnect.addEventListener("click", async () => {
  const pending = state.pendingPair;
  if (!pending || !pending.id || state.pairBusy) return;
  state.pairBusy = true;
  renderPendingPair();
  setPairConfirmFeedback("Connecting…");
  try {
    const res = await sendBgMessage({ type: "pair:confirm", id: pending.id });
    if (!res?.ok) {
      const errMsg = redactTokenText(res?.error || "Failed to connect.");
      state.pendingPair = null;
      renderPendingPair();
      setConnectFeedback(errMsg, "error");
      setConnectBarOpen(true);
      return;
    }
    state.pendingPair = null;
    state.status = res;
    renderPendingPair();
    const bridgeLabel = res.overview?.bridgeName || "Aslan";
    setConnectFeedback(`Connected to ${bridgeLabel}.`, "ok");
    await refreshAllData({ silent: true });
    setConnectBarOpen(false);
    setTimeout(() => {
      if (state.status?.connected && state.status?.reachable) {
        setConnectFeedback("");
      }
    }, 900);
  } catch (err) {
    state.pendingPair = null;
    renderPendingPair();
    setConnectFeedback(redactTokenText(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.pairBusy = false;
    renderPendingPair();
  }
});

dom.btnPairCancel.addEventListener("click", async () => {
  const pending = state.pendingPair;
  const wasFallbackWindow = Boolean(pending?.isFallbackWindow);
  state.pendingPair = null;
  state.pairBusy = false;
  renderPendingPair();
  try {
    await sendBgMessage({ type: "pair:cancel", id: pending?.id || "" });
  } catch {
    // Best-effort cancel.
  }
  if (wasFallbackWindow && typeof window !== "undefined" && typeof window.close === "function") {
    window.close();
    return;
  }
  if (!state.status?.connected) {
    setConnectBarOpen(true);
  }
});

dom.connectForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const raw = dom.connectInput.value.trim();
  if (!raw) {
    setConnectFeedback(PAIRING_HINT_TEXT, "error");
    return;
  }

  dom.btnConnectSubmit.disabled = true;
  setConnectFeedback("Connecting…");
  try {
    const res = await sendBgMessage({ type: "connect", input: raw });
    if (!res?.ok) {
      setConnectFeedback(redactTokenText(res?.error || "Failed to connect."), "error");
      return;
    }
    state.status = res;
    dom.connectInput.value = "";
    const bridgeLabel = res.overview?.bridgeName || "Aslan";
    setConnectFeedback(`Connected to ${bridgeLabel}.`, "ok");
    await refreshAllData({ silent: true });
    setTimeout(() => {
      if (state.status?.connected && state.status?.reachable) {
        setConnectBarOpen(false);
        setConnectFeedback("");
      }
    }, 900);
  } catch (err) {
    setConnectFeedback(redactTokenText(err?.message || err), "error");
  } finally {
    dom.btnConnectSubmit.disabled = false;
  }
});

dom.btnDisconnect.addEventListener("click", async () => {
  dom.btnDisconnect.disabled = true;
  try {
    const res = await sendBgMessage({ type: "disconnect" });
    state.status = res;
    state.config = { baseUrl: DEFAULT_BASE_URL, token: "" };
    dom.connectInput.value = "";
    state.threads = [];
    state.scripts = [];
    state.approvedIds = [];
    state.events = [];
    state.recipeWatch = null;
    state.watchedTabs = [];
    setRecipeFeedback("");
    state.selectedThreadId = "";
    state.activeTurn = null;
    state.localHistory = [];
    persistSelectedThread("");
    persistLastReply(null, { immediate: true });
    chrome.storage.local.remove([UI_STORAGE_KEYS.activityHistory]).catch(() => {});
    dom.threadReplyBox.hidden = true;
    dom.threadReplyBody.textContent = "";
    closeScriptForm();
    setConnectBarOpen(true);
    setConnectFeedback("Disconnected.");
    renderStatus();
    renderChat();
    renderActivity();
    renderRecipeBar();
    renderRunningBar();
  } finally {
    dom.btnDisconnect.disabled = false;
  }
});

dom.btnOpenExtSettings.addEventListener("click", () => {
  chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
});

dom.btnRecipeAction.addEventListener("click", () => {
  triggerRecipeAction().catch(() => {});
});

dom.composerInput.addEventListener("input", updateComposerState);

dom.composerInput.addEventListener("keydown", (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
    ev.preventDefault();
    if (!dom.btnSendThread.disabled) {
      dom.threadComposer.requestSubmit();
    }
  }
});

dom.btnInsertPage.addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.url) return;
  const snippet = tab.title ? `[${tab.title}](${tab.url})` : tab.url;
  const cur = dom.composerInput.value;
  dom.composerInput.value = cur ? `${cur}\n${snippet}` : snippet;
  dom.composerInput.focus();
  updateComposerState();
});

dom.btnCancelTurn.addEventListener("click", () => {
  stopActiveTurn().catch(() => {});
});

dom.btnComposerStop.addEventListener("click", () => {
  stopActiveTurn().catch(() => {});
});

dom.btnCloseReply.addEventListener("click", () => {
  dom.threadReplyBox.hidden = true;
  if (dom.chatReadyHint) dom.chatReadyHint.hidden = false;
  if (state.activeTurn?.status !== "running") {
    state.activeTurn = null;
  }
  persistLastReply(null, { immediate: true });
});

dom.threadComposer.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const thread = findThreadById(state.selectedThreadId);
  const message = dom.composerInput.value.trim();
  if (!thread || !message) return;

  const threadTitle = thread.title || thread.id;
  state.activeTurn = {
    threadId: thread.id,
    turnId: null,
    threadTitle,
    text: "",
    status: "running",
    lastSeq: 0,
    error: "",
  };
  renderActiveTurnReply();
  persistLastReply(state.activeTurn, { immediate: true });
  updateComposerState();

  dom.btnSendThread.disabled = true;
  dom.btnSendThread.textContent = "Sending…";
  try {
    const res = await rpcCall("turn.start", {
      threadId: thread.id,
      clientRequestId: generateRequestId("turn"),
      content: message,
    });
    dom.composerInput.value = "";
    if (state.activeTurn && state.activeTurn.threadId === thread.id) {
      if (!state.activeTurn.turnId && res?.turnId) {
        state.activeTurn.turnId = String(res.turnId);
      }
      renderActiveTurnReply();
      persistLastReply(state.activeTurn, { immediate: true });
    }
  } catch (err) {
    const errText = redactTokenText(err?.message || err);
    const revoked = err?.code === -32004 || /not_allowed|revoked|not_found/i.test(errText);
    state.activeTurn = {
      threadId: thread.id,
      turnId: null,
      threadTitle,
      text: "",
      status: "failed",
      lastSeq: 0,
      error: revoked ? "This chat is no longer shared with Chrome." : errText,
    };
    renderActiveTurnReply();
    persistLastReply(state.activeTurn, { immediate: true });
    if (revoked) {
      refreshAllData({ silent: true }).catch(() => {});
    }
  } finally {
    dom.btnSendThread.textContent = "Send";
    updateComposerState();
    renderActivity();
  }
});

dom.activitySearch.addEventListener("input", () => {
  state.activityQuery = dom.activitySearch.value;
  renderActivity();
});

dom.btnNewScript.addEventListener("click", () => {
  if (!dom.scriptForm.hidden && !state.editingScriptId) {
    closeScriptForm();
  } else {
    openScriptForm(null);
  }
});

dom.btnTogglePipeForm.addEventListener("click", () => {
  closeScriptForm();
  setPipeDrawerOpen(!state.pipeDrawerOpen);
});

dom.btnClosePipeCard.addEventListener("click", () => {
  setPipeDrawerOpen(false);
});

dom.btnCancelScript.addEventListener("click", closeScriptForm);
dom.btnCancelScriptFooter.addEventListener("click", closeScriptForm);

dom.scriptThreadFilter.addEventListener("input", () => {
  const prevValue = dom.scriptThreadSelect.value;
  state.scriptThreadQuery = dom.scriptThreadFilter.value;
  populateScriptThreadSelect(prevValue === "__aslan__" ? "" : prevValue);
});

dom.btnAddCurrentTab.addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.url) return;
  try {
    const parsed = new URL(tab.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    const pattern = `${parsed.origin}/*`;
    const existing = parseMatchPatterns(dom.scriptMatches.value);
    if (!existing.includes(pattern)) {
      existing.push(pattern);
      dom.scriptMatches.value = existing.join("\n");
    }
  } catch {
    // Ignore non-web pages.
  }
});

dom.scriptForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  dom.scriptFormError.hidden = true;

  const name = dom.scriptName.value.trim();
  const matches = parseMatchPatterns(dom.scriptMatches.value);
  const code = dom.scriptCode.value;
  const world = dom.scriptWorld.value === "MAIN" ? "MAIN" : "USER_SCRIPT";
  const autoSend = dom.scriptAutoSend.checked;
  const enabled = dom.scriptEnabled.checked;
  const selectedVal = dom.scriptThreadSelect.value;
  const isAslanDefault = !selectedVal || selectedVal === "__aslan__";
  const boundThread = isAslanDefault ? null : findThreadById(selectedVal);

  if (!name) {
    dom.scriptFormError.textContent = "Script name is required.";
    dom.scriptFormError.hidden = false;
    return;
  }
  if (matches.length === 0) {
    dom.scriptFormError.textContent = "Add at least one site match pattern (e.g. https://example.com/*).";
    dom.scriptFormError.hidden = false;
    return;
  }
  if (!code.trim()) {
    dom.scriptFormError.textContent = "Script JavaScript code cannot be empty.";
    dom.scriptFormError.hidden = false;
    return;
  }

  if (!boundThread && (autoSend || !isAslanDefault)) {
    dom.scriptFormError.textContent = "Choose a shared chat to send events to your agent.";
    dom.scriptFormError.hidden = false;
    return;
  }
  const existingScript = state.editingScriptId ? state.reviewedScript : null;
  const targetKind = isAslanDefault
    ? "aslan"
    : boundThread?.source === "aslan"
      ? "aslan"
      : "existing";

  const payload = {
    name,
    matches,
    world,
    code,
    enabled,
    autoSend,
    targetKind,
    threadId: isAslanDefault ? "" : selectedVal,
    providerId: isAslanDefault
      ? ""
      : boundThread?.providerId || existingScript?.providerId || "",
    model: isAslanDefault
      ? ""
      : boundThread?.model || existingScript?.model || "",
  };
  if (state.editingScriptId) {
    payload.id = state.editingScriptId;
  }

  dom.btnSaveScript.disabled = true;
  dom.btnSaveScript.textContent = "Saving…";
  try {
    const origins = [
      ...new Set(
        matches
          .filter((m) => m.startsWith("https://"))
          .map((m) => "https://" + m.split("/")[2] + "/*"),
      ),
    ];
    if (origins.length && !(await chrome.permissions.request({ origins }))) {
      throw new Error("Site access is required for these matches.");
    }
    const { script } = await localApiFetch("/api/ext/scripts", { method: "POST", body: payload });
    const review = await sendBgMessage({ type: "approveScript", script: { ...payload, id: script.id } });
    if (!review?.ok) throw new Error(review?.error || "Review required.");
    recordLocalHistory({
      category: "scripts",
      title: `Approved script · ${name}`,
      detail: matches.join(", "),
      status: "sent",
      technical: `Script: ${script.id}`,
    });
    closeScriptForm();
    await refreshAllData({ silent: true });
  } catch (err) {
    dom.scriptFormError.textContent = redactTokenText(err?.message || err);
    dom.scriptFormError.hidden = false;
  } finally {
    dom.btnSaveScript.disabled = false;
    dom.btnSaveScript.textContent = "Approve & save";
  }
});

dom.btnRefreshEvents.addEventListener("click", () => {
  refreshAllData({ silent: true }).catch(() => {});
  refreshPipeState().catch(() => {});
});

dom.pipeCaptureAudio.addEventListener("change", () => {
  dom.pipeIncludeMic.disabled = !dom.pipeCaptureAudio.checked;
  if (dom.pipeIncludeMic.disabled) dom.pipeIncludeMic.checked = false;
});

dom.pipeForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  setPipeFeedback("");
  const tab = await getActiveTab();
  state.currentTab = tab;
  if (!tab?.id || !tab?.url || !/^https?:\/\//i.test(tab.url)) {
    setPipeFeedback("Open a web page tab first.", "error");
    return;
  }

  const check = validateLoopbackWsUrl(dom.pipeWsUrl.value);
  if (!check.ok) {
    setPipeFeedback(check.error, "error");
    return;
  }

  const captureAudio = dom.pipeCaptureAudio.checked;
  const includeMic = captureAudio && dom.pipeIncludeMic.checked;

  state.pipeBusy = true;
  renderPipe();
  try {
    let streamId = "";
    if (captureAudio) {
      streamId = await new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message || "Tab audio permission was declined."));
            return;
          }
          if (!id) {
            reject(new Error("Could not capture tab audio."));
            return;
          }
          resolve(id);
        });
      });
    }

    const res = await sendBgMessage({
      type: "pipeStart",
      tabId: tab.id,
      tabTitle: tab.title || "",
      tabUrl: tab.url || "",
      wsUrl: check.url,
      captureAudio,
      includeMic,
      streamId,
    });
    if (!res?.ok) {
      setPipeFeedback(res?.error || "Failed to start local tab stream.", "error");
      return;
    }
    recordLocalHistory({
      category: "connections",
      title: `Started local tab stream`,
      detail: tab.title || tab.url,
      status: "sent",
      technical: check.url,
    });
    setPipeFeedback(`Streaming to ${check.url}`, "ok");
    await refreshPipeState();
    renderActivity();
  } catch (err) {
    setPipeFeedback(redactTokenText(err?.message || err), "error");
  } finally {
    state.pipeBusy = false;
    renderPipe();
  }
});

dom.btnPipeStop.addEventListener("click", async () => {
  const tab = state.currentTab || (await getActiveTab());
  if (!tab?.id) return;
  state.pipeBusy = true;
  renderPipe();
  try {
    await sendBgMessage({ type: "pipeStop", tabId: tab.id });
    recordLocalHistory({
      category: "connections",
      title: "Stopped local tab stream",
      detail: tab.title || tab.url || "",
      status: "stopped",
    });
    setPipeFeedback("Stopped local tab stream.");
    await refreshPipeState();
    renderActivity();
  } finally {
    state.pipeBusy = false;
    renderPipe();
  }
});

// --- LIVE STREAMING, SHARE/REVOKE REFRESH & BOOTSTRAP ---

function scheduleRefreshFromBridge() {
  if (bridgeRefreshTimer !== null) return;
  bridgeRefreshTimer = setTimeout(() => {
    bridgeRefreshTimer = null;
    if (state.status?.connected) {
      refreshAllData({ silent: true }).catch(() => {});
    }
  }, 300);
}

if (chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== "string") return false;
    if (msg.type === "aslan:turnEvent" && msg.event) {
      handleTurnEvent(msg.event);
    } else if (msg.type === "aslan:connectionChanged") {
      if (state.status?.connected) {
        refreshAllData({ silent: true }).catch(() => {});
      }
    } else if (msg.type === "aslan:bridgeStatus") {
      scheduleRefreshFromBridge();
    } else if (msg.type === "aslan:authRevoked") {
      applyDisconnectedNotice(redactTokenText(msg.message || REVOKED_RECONNECT_TEXT));
    } else if (msg.type === "aslan:pairPending") {
      refreshPendingPair().catch(() => {});
    } else if (msg.type === "aslan:pairCleared") {
      state.pendingPair = null;
      state.pairBusy = false;
      renderPendingPair();
    }
    return false;
  });
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("focus", () => {
    if (state.status?.connected) {
      refreshAllData({ silent: true }).catch(() => {});
    }
  });
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.status?.connected) {
      refreshAllData({ silent: true }).catch(() => {});
    }
  });
}

loadPersistedUiState()
  .then(() => refreshPendingPair())
  .then(() => refreshAllData({ silent: false }))
  .then(async () => {
    if (state.pendingPair || (state.status?.connected && state.status?.reachable)) {
      setConnectBarOpen(false);
    }
    await showPermissions().catch(() => {});
    await reconcileRestoredRunningTurn();
  })
  .catch(() => {
    reconcileRestoredRunningTurn().catch(() => {});
  });
refreshPipeState().catch(() => {});

setInterval(() => {
  if (state.status?.connected) {
    refreshAllData({ silent: true }).catch(() => {});
  }
  refreshPipeState().catch(() => {});
}, POLL_INTERVAL_MS);
