/**
 * Aslan Chrome Extension — Popup Controller.
 *
 * Strict DOM construction via `document.createElement`. Speaks the standard
 * Aslan JSON-RPC 2.0 WebSocket protocol (via the background service worker) to
 * create, search, and message agent threads with live streaming replies, manage
 * generic user scripts, and approve/dismiss live `aslan.notify(...)` events.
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
import { buildRecipeScriptPayload, matchRecipeForUrl } from "./lib/recipes.js";

const PAIRING_HINT_TEXT =
  "In the Aslan control panel, click Copy Chrome link (single-use, valid for 5 minutes).";
const REVOKED_RECONNECT_TEXT =
  "Your Chrome connection expired or was revoked. In the Aslan control panel, click Copy Chrome link to reconnect (single-use, valid for 5 minutes).";

const POLL_INTERVAL_MS = 3000;
const UI_STORAGE_KEYS = {
  selectedThread: "aslan_ui_selected_thread",
  lastReply: "aslan_ui_last_reply",
};
let persistReplyTimer = null;

const state = {
  activeTab: "threads",
  status: null,
  config: { baseUrl: DEFAULT_BASE_URL, token: "" },
  threads: [],
  providers: [],
  scripts: [],
  events: [],
  selectedThreadId: "",
  threadQuery: "",
  activeTurn: null,
  scriptThreadQuery: "",
  editingScriptId: null,
  deleteConfirmId: null,
  expandedEventIds: new Set(),
  busyEvents: new Set(),
  busyScripts: new Set(),
  connectOpen: false,
  pendingPair: null,
  pairBusy: false,
  currentTab: null,
  recipeWatch: null,
  recipeBusy: false,
  pipeState: null,
  allPipes: [],
  pipeRecent: [],
  pipeLastWsUrl: DEFAULT_PIPE_WS_URL,
  pipeBusy: false,
};

const dom = {
  brandSubtitle: document.getElementById("brand-subtitle"),
  statusPill: document.getElementById("status-pill"),
  statusLabel: document.getElementById("status-label"),
  btnSync: document.getElementById("btn-sync"),
  btnToggleConnect: document.getElementById("btn-toggle-connect"),

  pairConfirmBar: document.getElementById("pair-confirm-bar"),
  pairConfirmOrigin: document.getElementById("pair-confirm-origin"),
  pairConfirmWarning: document.getElementById("pair-confirm-warning"),
  pairConfirmFeedback: document.getElementById("pair-confirm-feedback"),
  btnPairCancel: document.getElementById("btn-pair-cancel"),
  btnPairConnect: document.getElementById("btn-pair-connect"),

  connectBar: document.getElementById("connect-bar"),
  connectForm: document.getElementById("connect-form"),
  connectInput: document.getElementById("connect-input"),
  btnConnectSubmit: document.getElementById("btn-connect-submit"),
  connectHint: document.getElementById("connect-hint"),
  btnDisconnect: document.getElementById("btn-disconnect"),
  connectFeedback: document.getElementById("connect-feedback"),

  recipeBar: document.getElementById("recipe-bar"),
  recipeTitle: document.getElementById("recipe-title"),
  recipeMeta: document.getElementById("recipe-meta"),
  recipeNote: document.getElementById("recipe-note"),
  recipeStatusPill: document.getElementById("recipe-status-pill"),
  btnRecipeAction: document.getElementById("btn-recipe-action"),
  recipeFeedback: document.getElementById("recipe-feedback"),

  userScriptsBanner: document.getElementById("userscripts-banner"),
  btnOpenExtSettings: document.getElementById("btn-open-ext-settings"),

  tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
  countThreads: document.getElementById("count-threads"),
  countScripts: document.getElementById("count-scripts"),
  countEvents: document.getElementById("count-events"),
  countPipe: document.getElementById("count-pipe"),

  panelThreads: document.getElementById("panel-threads"),
  panelScripts: document.getElementById("panel-scripts"),
  panelEvents: document.getElementById("panel-events"),
  panelPipe: document.getElementById("panel-pipe"),

  threadSearch: document.getElementById("thread-search"),
  btnNewThread: document.getElementById("btn-new-thread"),
  newThreadForm: document.getElementById("new-thread-form"),
  btnCancelNewThread: document.getElementById("btn-cancel-new-thread"),
  btnCancelNewThreadFooter: document.getElementById("btn-cancel-new-thread-footer"),
  newThreadProvider: document.getElementById("new-thread-provider"),
  newThreadModel: document.getElementById("new-thread-model"),
  newThreadFolder: document.getElementById("new-thread-folder"),
  newThreadFolderField: document.getElementById("new-thread-folder-field"),
  newThreadTitle: document.getElementById("new-thread-title"),
  newThreadError: document.getElementById("new-thread-error"),
  btnCreateThread: document.getElementById("btn-create-thread"),
  threadsList: document.getElementById("threads-list"),
  threadReplyBox: document.getElementById("thread-reply-box"),
  threadReplyMeta: document.getElementById("thread-reply-meta"),
  threadReplyBody: document.getElementById("thread-reply-body"),
  btnCancelTurn: document.getElementById("btn-cancel-turn"),
  btnCloseReply: document.getElementById("btn-close-reply"),
  threadComposer: document.getElementById("thread-composer"),
  composerTarget: document.getElementById("composer-target"),
  btnInsertPage: document.getElementById("btn-insert-page"),
  composerInput: document.getElementById("composer-input"),
  btnSendThread: document.getElementById("btn-send-thread"),

  scriptsSummary: document.getElementById("scripts-summary"),
  btnNewScript: document.getElementById("btn-new-script"),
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
  scriptFormError: document.getElementById("script-form-error"),
  btnSaveScript: document.getElementById("btn-save-script"),
  scriptsList: document.getElementById("scripts-list"),

  eventsSummary: document.getElementById("events-summary"),
  btnRefreshEvents: document.getElementById("btn-refresh-events"),
  eventsList: document.getElementById("events-list"),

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

function sendBgMessage(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function rpcCall(method, params = {}) {
  const res = await sendBgMessage({ type: "rpcCall", method, params });
  if (!res?.ok) {
    const err = new Error(redactTokenText(res?.error || `RPC ${method} failed.`));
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
    ]);
    const savedThread = data[UI_STORAGE_KEYS.selectedThread];
    if (typeof savedThread === "string" && savedThread.trim() && !state.selectedThreadId) {
      state.selectedThreadId = savedThread.trim();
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

async function daemonFetch(path, { method = "GET", body } = {}) {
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
      throw new Error("Daemon request was redirected and aborted.");
    }
    throw new Error(`Cannot reach Aslan daemon at ${baseUrl}`);
  }
  if (res.redirected || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    throw new Error("Daemon request was redirected and aborted.");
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
    throw new Error(redactTokenText(data.error || "Daemon returned an error."));
  }
  return data ?? { ok: true };
}

function setConnectFeedback(text, kind = "") {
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
  if (!chrome.permissions) return;
  const tab = await getActiveTab();
  const site = tab?.url?.startsWith("https://") ? new URL(tab.url).hostname : "";
  const siteButton = document.getElementById("site-access");
  siteButton.hidden = !site;
  async function bind(button, label, permission) {
    const granted = await chrome.permissions.contains(permission);
    button.textContent = (granted ? "Remove " : "Allow ") + label;
    button.hidden = false;
    button.onclick = async () => {
      try {
        const changed = granted ? await chrome.permissions.remove(permission)
          : await chrome.permissions.request(permission);
        setConnectFeedback(changed ? "" : "Permission unchanged.");
        await showPermissions();
        await refreshRecipeState();
      } catch (error) { setConnectFeedback(error.message, "error"); }
    };
  }
  if (site) await bind(siteButton, site, { origins: ["https://" + site + "/*"] });
  await bind(document.getElementById("tab-access"), "tab list", { permissions: ["tabs"] });
}

dom.pipeCaptureAudio.addEventListener("change", () => {
  dom.pipeIncludeMic.disabled = !dom.pipeCaptureAudio.checked;
  if (dom.pipeIncludeMic.disabled) dom.pipeIncludeMic.checked = false;
});

function setConnectBarOpen(open) {
  if (open) showPermissions().catch(error => setConnectFeedback(error.message, "error"));
  state.connectOpen = Boolean(open);
  dom.connectBar.hidden = !state.connectOpen;
  dom.btnToggleConnect.textContent = state.connectOpen
    ? "Hide"
    : state.status?.connected
      ? "Connection"
      : "Connect";
}

function renderStatus() {
  const st = state.status;
  if (!st) return;

  dom.userScriptsBanner.hidden = Boolean(st.userScriptsAvailable);

  dom.statusPill.classList.remove("is-connected", "is-http-only", "is-disconnected", "is-error");
  if (st.connected && st.wsConnected) {
    dom.statusPill.classList.add("is-connected");
    dom.statusLabel.textContent = "WS connected";
    dom.statusPill.title = "Connected to local Aslan daemon over WebSocket (/aslan/ws)";
    const bridgeName = st.overview?.bridgeName || "Aslan daemon";
    dom.brandSubtitle.textContent = st.overview?.pid
      ? `${bridgeName} · pid ${st.overview.pid}`
      : bridgeName;
  } else if (st.connected && st.reachable) {
    dom.statusPill.classList.add("is-http-only");
    dom.statusLabel.textContent = "HTTP only";
    dom.statusPill.title = "HTTP daemon reachable; WebSocket (/aslan/ws) is not connected";
    const bridgeName = st.overview?.bridgeName || "Aslan daemon";
    dom.brandSubtitle.textContent = `${bridgeName} · HTTP only`;
  } else if (st.connected && !st.reachable) {
    dom.statusPill.classList.add("is-error");
    dom.statusLabel.textContent = "Offline";
    dom.statusPill.title = "Local Aslan daemon is currently unreachable";
    dom.brandSubtitle.textContent = st.baseUrl || DEFAULT_BASE_URL;
  } else {
    dom.statusPill.classList.add("is-disconnected");
    dom.statusLabel.textContent = "Disconnected";
    dom.statusPill.title = "Not connected to a local Aslan daemon";
    dom.brandSubtitle.textContent = "Local companion";
  }

  const transportLabel = st.wsConnected ? "WS" : st.reachable ? "HTTP only" : "offline";
  dom.connectHint.textContent = st.connected
    ? `Daemon: ${st.baseUrl} · ${transportLabel}${st.lastRevision !== null ? ` · rev ${st.lastRevision}` : ""}`
    : PAIRING_HINT_TEXT;
  dom.btnDisconnect.hidden = !st.connected;

  if (!st.connected && st.reconnectNotice) {
    setConnectFeedback(st.reconnectNotice, "error");
  } else if (st.lastSyncError && st.connected && !st.reachable) {
    setConnectFeedback(st.lastSyncError, "error");
  }
}

function switchTab(tabName) {
  state.activeTab = tabName;
  for (const btn of dom.tabButtons) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  dom.panelThreads.hidden = tabName !== "threads";
  dom.panelScripts.hidden = tabName !== "scripts";
  dom.panelEvents.hidden = tabName !== "events";
  dom.panelPipe.hidden = tabName !== "pipe";
  if (tabName === "pipe") {
    refreshPipeState().catch(() => {});
  }
}

function findThreadById(threadId) {
  return state.threads.find((t) => t.id === threadId) || null;
}

function renderEmpty(container, title, bodyNodeOrText) {
  clearNode(container);
  const body =
    typeof bodyNodeOrText === "string"
      ? el("div", { className: "empty-state-body", text: bodyNodeOrText })
      : el("div", { className: "empty-state-body" }, bodyNodeOrText);
  container.appendChild(
    el("div", { className: "empty-state" }, el("div", { className: "empty-state-title", text: title }), body),
  );
}

// --- THREADS TAB ---

function populateNewThreadModels(providerId, preferredModel = "") {
  clearNode(dom.newThreadModel);
  const provider = state.providers.find((p) => p && p.id === providerId) || null;
  dom.newThreadFolderField.hidden = !provider?.supportsStartingFolder;
  const models = Array.isArray(provider?.models) ? provider.models : [];

  for (const model of models) {
    const opt = el("option", {
      value: model.id,
      text: model.label || model.id,
    });
    if (model.id === preferredModel) {
      opt.selected = true;
    }
    dom.newThreadModel.appendChild(opt);
  }

  dom.btnCreateThread.disabled = !provider || models.length === 0;
}

function populateNewThreadProviders() {
  const prevProvider = dom.newThreadProvider.value;
  const prevModel = dom.newThreadModel.value;
  dom.newThreadFolderField.hidden = true;
  clearNode(dom.newThreadProvider);

  const readyProviders = state.providers.filter(
    (p) => p && p.id && Array.isArray(p.models) && p.models.length > 0,
  );

  if (readyProviders.length === 0) {
    dom.newThreadProvider.appendChild(el("option", { value: "", text: "No allowed providers" }));
    clearNode(dom.newThreadModel);
    dom.newThreadModel.appendChild(el("option", { value: "", text: "—" }));
    dom.newThreadError.textContent = "Run aslan providers. None ready? ";
    dom.newThreadError.appendChild(el("a", {
      href: "https://ollama.com/download", target: "_blank", rel: "noreferrer", text: "Install Ollama",
    }));
    dom.newThreadError.appendChild(el("span", {
      text: ", start it and run ollama pull llama3.2. Click Refresh in the control panel and reopen Aslan. Already ready? Check Aslan Browser Companion → Configure for allowed providers, models and isolation tier.",
    }));
    dom.newThreadError.hidden = false;
    dom.btnCreateThread.disabled = true;
    return;
  }

  dom.newThreadError.hidden = true;
  dom.newThreadError.textContent = "";

  let selectedProviderId = readyProviders[0].id;
  for (const provider of readyProviders) {
    const opt = el("option", {
      value: provider.id,
      text: provider.displayName || provider.id,
    });
    if (provider.id === prevProvider) {
      opt.selected = true;
      selectedProviderId = provider.id;
    }
    dom.newThreadProvider.appendChild(opt);
  }

  dom.newThreadProvider.value = selectedProviderId;
  populateNewThreadModels(selectedProviderId, prevModel);
}

function openNewThreadForm() {
  dom.newThreadError.hidden = true;
  dom.newThreadError.textContent = "";
  populateNewThreadProviders();
  dom.newThreadForm.hidden = false;
  dom.newThreadTitle.focus();
}

function closeNewThreadForm() {
  dom.newThreadFolder.value = "";
  dom.newThreadForm.hidden = true;
  dom.newThreadError.hidden = true;
  dom.newThreadError.textContent = "";
}

function renderActiveTurnReply() {
  const turn = state.activeTurn;
  if (!turn) return;

  dom.threadReplyBox.hidden = false;
  const label = turn.threadTitle || turn.threadId;
  if (turn.status === "running") {
    dom.threadReplyMeta.textContent = `Streaming · ${label}`;
    dom.btnCancelTurn.hidden = !turn.turnId;
    dom.btnCancelTurn.disabled = false;
    dom.threadReplyBody.textContent = turn.text || "Waiting for reply…";
  } else if (turn.status === "completed") {
    dom.threadReplyMeta.textContent = `Reply · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Completed with empty reply)";
  } else if (turn.status === "cancelled") {
    dom.threadReplyMeta.textContent = `Cancelled · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Turn cancelled)";
  } else if (turn.status === "interrupted") {
    dom.threadReplyMeta.textContent = `Interrupted · ${label}`;
    dom.btnCancelTurn.hidden = true;
    const notice = turn.error || "Turn interrupted (daemon restarted)";
    dom.threadReplyBody.textContent = turn.text ? `${turn.text}\n\n[${notice}]` : notice;
  } else if (turn.status === "stale" || turn.status === "idle") {
    dom.threadReplyMeta.textContent = `Last reply · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.text || "(Previous turn did not finish)";
  } else {
    dom.threadReplyMeta.textContent = `Turn failed · ${label}`;
    dom.btnCancelTurn.hidden = true;
    dom.threadReplyBody.textContent = turn.error || turn.text || "Turn failed.";
  }
  dom.threadReplyBody.scrollTop = dom.threadReplyBody.scrollHeight;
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
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      break;
    case "turn.failed":
      turn.status = "failed";
      turn.error = String(payload.error || "Turn failed.");
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      break;
    case "turn.cancelled":
      turn.status = "cancelled";
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
      break;
    case "turn.interrupted":
      turn.status = "interrupted";
      turn.error = "Turn interrupted (daemon restarted)";
      renderActiveTurnReply();
      persistLastReply(turn, { immediate: true });
      updateComposerState();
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
  }
}

function updateComposerState() {
  const selected = findThreadById(state.selectedThreadId);
  if (selected) {
    const label = selected.title || selected.id;
    dom.composerTarget.textContent = selected.projectTitle
      ? `To: ${label} (${selected.projectTitle})`
      : `To: ${label}`;
  } else {
    dom.composerTarget.textContent = "Select a thread above to send a message";
  }
  const hasMessage = dom.composerInput.value.trim().length > 0;
  const isTurnRunning = state.activeTurn?.status === "running";
  dom.btnSendThread.disabled = !selected || !hasMessage || !state.status?.connected || isTurnRunning;
}

function renderThreads() {
  const total = state.threads.length;
  dom.countThreads.textContent = String(total);
  dom.countThreads.hidden = total === 0;
  dom.btnNewThread.disabled = !state.status?.connected;

  if (!state.status?.connected) {
    closeNewThreadForm();
    renderEmpty(
      dom.threadsList,
      "Connect to your local Aslan daemon",
      `${PAIRING_HINT_TEXT} Paste the link above to create or message agent threads.`,
    );
    updateComposerState();
    return;
  }

  const q = state.threadQuery.trim().toLowerCase();
  const filtered = q
    ? state.threads.filter((t) => {
        const hay = [t.title, t.projectTitle, t.providerId, t.model, t.workspaceRoot, t.id]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
    : state.threads;

  if (filtered.length === 0) {
    renderEmpty(
      dom.threadsList,
      q ? "No matching threads" : "No threads yet",
      q
        ? "Try a different title, project, provider, or model filter."
        : "Click + New Thread above to start a conversation, or expose existing threads in the Aslan control panel.",
    );
    updateComposerState();
    return;
  }

  // Auto-select when exactly one thread is present.
  if (!state.selectedThreadId && filtered.length === 1) {
    state.selectedThreadId = filtered[0].id;
    persistSelectedThread(state.selectedThreadId);
  }

  clearNode(dom.threadsList);
  for (const thread of filtered) {
    const isSelected = thread.id === state.selectedThreadId;
    const pills = [];
    if (thread.projectTitle) {
      pills.push(el("span", { className: "pill pill-accent", text: thread.projectTitle }));
    }
    if (thread.source === "existing") {
      pills.push(el("span", { className: "pill pill-accent", text: thread.providerId || "existing" }));
    } else if (thread.providerId) {
      pills.push(el("span", { className: "pill pill-accent", text: thread.providerId }));
    }
    if (thread.model) {
      pills.push(el("span", { className: "pill pill-mono", text: thread.model }));
    }
    if (thread.source === "aslan" && thread.workspaceRoot) {
      pills.push(el("span", { className: "pill", title: thread.workspaceRoot, text: thread.workspaceRoot.split("/").pop() || "/" }));
    }
    const rel = formatRelativeTime(thread.updatedAt);
    if (rel) {
      pills.push(el("span", { className: "pill", text: rel }));
    }

    const bindBtn = el("button", {
      type: "button",
      className: "btn btn-ghost btn-2xs",
      text: "Bind to new script",
      onClick: (ev) => {
        ev.stopPropagation();
        openNewScriptFormForThread(thread);
      },
    });

    const card = el(
      "article",
      {
        className: `card card-clickable${isSelected ? " is-selected" : ""}`,
        onClick: () => {
          state.selectedThreadId = thread.id;
          persistSelectedThread(thread.id);
          renderThreads();
          dom.composerInput.focus();
        },
      },
      el(
        "div",
        { className: "card-top" },
        el("div", { className: "card-title", text: thread.title || thread.id }),
        bindBtn,
      ),
      pills.length > 0 ? el("div", { className: "pills-row" }, pills) : null,
    );

    dom.threadsList.appendChild(card);
  }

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
      boundThread?.title || boundScript?.threadId || selectedThread?.title || "selected thread";
    const modeLabel = boundScript?.autoSend ? "Auto-drafting in Aslan" : "Approve drafts in Events";
    const switchHint =
      selectedThread && boundScript?.threadId && selectedThread.id !== boundScript.threadId
        ? ` · Stop to switch to ${selectedThread.title || selectedThread.id}`
        : "";
    dom.recipeStatusPill.textContent = "Watching";
    dom.recipeStatusPill.className = "pill pill-sent";
    dom.recipeMeta.textContent = `Target: ${targetName} · ${modeLabel}${switchHint}`;
    dom.btnRecipeAction.textContent = state.recipeBusy ? "Stopping…" : "Stop";
    dom.btnRecipeAction.className = "btn btn-danger-soft btn-xs";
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
    dom.recipeMeta.textContent = "Select a thread below first.";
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
    renderRecipeBar();
    return;
  }
  try {
    const res = await sendBgMessage({ type: "recipeGetTabState", tabId: tab.id });
    state.recipeWatch = res?.ok ? res.active || null : null;
  } catch {
    state.recipeWatch = null;
  }
  renderRecipeBar();
}

// --- SCRIPTS TAB ---

function populateScriptThreadSelect(selectedThreadId = "") {
  clearNode(dom.scriptThreadSelect);
  const q = state.scriptThreadQuery.trim().toLowerCase();

  dom.scriptThreadSelect.appendChild(
    el("option", { value: "__aslan__", text: "Aslan default (unbound)" }),
  );

  let foundSelected = false;
  for (const thread of state.threads) {
    const hay = [thread.title, thread.projectTitle, thread.providerId, thread.model, thread.id]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q && !hay.includes(q) && thread.id !== selectedThreadId) continue;

    const parts = [thread.title || thread.id];
    if (thread.projectTitle) parts.push(thread.projectTitle);
    if (thread.providerId) parts.push(thread.providerId);
    if (thread.model) parts.push(thread.model);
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
      text: `Thread ${selectedThreadId}`,
      selected: true,
    });
    dom.scriptThreadSelect.appendChild(fallbackOpt);
  } else if (!selectedThreadId) {
    dom.scriptThreadSelect.value = "__aslan__";
  }
}

function openScriptForm(script = null, prefillThread = null) {
  dom.scriptFormError.hidden = true;
  dom.scriptFormError.textContent = "";
  state.scriptThreadQuery = "";
  dom.scriptThreadFilter.value = "";

  state.reviewedScript = script;
  document.getElementById("script-destination").textContent =
    script && !script.threadId ? [script.providerId, script.model].filter(Boolean).join(" · ") : "";
  if (script) {
    state.editingScriptId = script.id;
    dom.scriptFormTitle.textContent = `Edit Script · ${script.name}`;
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
  dom.scriptForm.hidden = true;
  dom.scriptFormError.hidden = true;
}

function openNewScriptFormForThread(thread) {
  switchTab("scripts");
  openScriptForm(null, thread);
}

function renderScripts() {
  const total = state.scripts.length;
  const enabledCount = state.scripts.filter((s) => s.enabled && state.approvedIds?.includes(s.id)).length;
  dom.countScripts.textContent = String(total);
  dom.countScripts.hidden = total === 0;
  dom.scriptsSummary.textContent =
    total === 0 ? "0 scripts" : `${total} script${total === 1 ? "" : "s"} · ${enabledCount} enabled`;
  dom.btnNewScript.disabled = !state.status?.connected;

  if (!state.status?.connected) {
    renderEmpty(
      dom.scriptsList,
      "Connect to manage scripts",
      "Connect to your local Aslan daemon to view, add, or sync generic user scripts.",
    );
    return;
  }

  if (total === 0) {
    renderEmpty(
      dom.scriptsList,
      "No scripts yet",
      el(
        "span",
        null,
        "Add one here or let any agent run ",
        el("code", { text: "aslan ext add" }),
        ".",
      ),
    );
    return;
  }

  const scriptErrors = state.status?.scriptErrors || {};
  clearNode(dom.scriptsList);

  for (const script of state.scripts) {
    const busy = state.busyScripts.has(script.id);
    const boundThread = script.threadId ? findThreadById(script.threadId) : null;
    const threadLabel =
      script.targetKind === "aslan" && !script.threadId
        ? "Target: Aslan"
        : boundThread
          ? `Thread: ${boundThread.title || boundThread.id}`
          : script.threadId
            ? `Thread: ${script.threadId}`
            : "Unbound";

    const matchPills = (Array.isArray(script.matches) ? script.matches : []).map((pattern) =>
      el("span", { className: "pill pill-mono", text: pattern }),
    );

    const regError = scriptErrors[script.id];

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
        onChange: () => { openScriptForm(script); dom.scriptAutoSend.checked = !script.autoSend; },
      }),
      el("span", { text: "Auto-send" }),
    );

    const editBtn = el("button", {
      type: "button",
      className: "btn btn-ghost btn-2xs",
      text: state.approvedIds?.includes(script.id) ? "View / Edit" : "Review",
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
          renderScripts();
          return;
        }
        state.deleteConfirmId = null;
        deleteScript(script.id);
      },
    });

    const card = el(
      "article",
      { className: "card" },
      el(
        "div",
        { className: "card-top" },
        el("div", { className: "card-title", text: script.name || script.id }),
        el("span", { className: "pill pill-mono", text: script.world || "USER_SCRIPT" }),
      ),
      matchPills.length > 0 ? el("div", { className: "pills-row" }, matchPills) : null,
      el(
        "div",
        { className: "pills-row" },
        el("span", { className: "pill pill-accent", text: threadLabel }),
        regError ? el("span", { className: "pill pill-failed", text: `Chrome: ${regError}` }) : null,
      ),
      el(
        "div",
        { className: "card-footer" },
        el("div", { className: "card-footer-group" }, enabledToggle, autoSendToggle),
        el("div", { className: "card-footer-group" }, editBtn, deleteBtn),
      ),
    );

    dom.scriptsList.appendChild(card);
  }
}

// --- EVENTS TAB ---

function renderEvents() {
  const total = state.events.length;
  const pendingCount = state.events.filter((e) => e.status === "pending").length;

  dom.countEvents.textContent = String(pendingCount);
  dom.countEvents.hidden = pendingCount === 0;
  dom.eventsSummary.textContent =
    pendingCount > 0
      ? `${total} event${total === 1 ? "" : "s"} · ${pendingCount} pending`
      : `${total} event${total === 1 ? "" : "s"}`;

  if (!state.status?.connected) {
    renderEmpty(
      dom.eventsList,
      "Connect to view live events",
      "Events triggered by aslan.notify(event, payload) will appear here.",
    );
    return;
  }

  if (total === 0) {
    renderEmpty(
      dom.eventsList,
      "No events yet",
      el(
        "span",
        null,
        "User scripts trigger events by calling ",
        el("code", { text: "aslan.notify(event, payload)" }),
        ".",
      ),
    );
    return;
  }

  clearNode(dom.eventsList);

  for (const ev of state.events) {
    const busy = state.busyEvents.has(ev.id);
    const statusClass =
      ev.status === "pending"
        ? "pill-pending"
        : ev.status === "sent"
          ? "pill-sent"
          : ev.status === "failed"
            ? "pill-failed"
            : "pill-dismissed";

    const detailsOpen = state.expandedEventIds.has(ev.id);
    const formattedPayload = (() => {
      try {
        return JSON.stringify(ev.payload ?? {}, null, 2);
      } catch {
        return String(ev.payload ?? "");
      }
    })();

    const detailsNode = el(
      "details",
      {
        className: "event-details",
        open: detailsOpen,
        onToggle: (e) => {
          if (e.currentTarget.open) {
            state.expandedEventIds.add(ev.id);
          } else {
            state.expandedEventIds.delete(ev.id);
          }
        },
      },
      el("summary", { text: ev.reply ? "Payload & reply" : "Payload JSON" }),
      el("pre", { className: "code-block", text: formattedPayload }),
      ev.reply ? el("div", { className: "event-reply", text: String(ev.reply) }) : null,
      ev.error ? el("div", { className: "event-error", text: String(ev.error) }) : null,
    );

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

    const actionsFooter =
      ev.status === "pending"
        ? el(
            "div",
            { className: "card-footer" },
            el("span", { className: "muted-text", text: "Awaiting approval" }),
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

    const card = el(
      "article",
      { className: "card" },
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
        el("span", { className: `pill ${statusClass}`, text: ev.status || "pending" }),
      ),
      urlNode,
      detailsNode,
      actionsFooter,
    );

    dom.eventsList.appendChild(card);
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
    state.providers = [];
    state.scripts = [];
    state.events = [];
    state.recipeWatch = null;
    setRecipeFeedback("");
    if (!state.pendingPair && (!silent || status?.reconnectRequired)) {
      setConnectBarOpen(true);
    }
    if (status?.reconnectNotice) {
      setConnectFeedback(status.reconnectNotice, "error");
    }
    renderThreads();
    renderScripts();
    renderEvents();
    renderRecipeBar();
    return;
  }

  try {
    const [threadsRes, providersRes, scriptsRes, eventsRes] = await Promise.all([
      rpcCall("thread.list", { includeExisting: true }),
      rpcCall("bridge.providers", {}),
      daemonFetch("/api/ext/scripts"),
      daemonFetch("/api/ext/events"),
    ]);

    state.threads = (Array.isArray(threadsRes.threads) ? threadsRes.threads : [])
      .map(normalizeThread)
      .filter(Boolean);
    state.providers = Array.isArray(providersRes.providers) ? providersRes.providers : [];
    state.scripts = Array.isArray(scriptsRes.scripts) ? scriptsRes.scripts : [];
    state.approvedIds = state.scripts.length
      ? (await sendBgMessage({ type: "scriptApprovals", scripts: state.scripts }))?.approvedIds || [] : [];
    state.events = Array.isArray(eventsRes.events) ? eventsRes.events : [];

    // Keep events sorted newest first.
    state.events.sort((a, b) => {
      const ta = Date.parse(String(b.createdAt || "")) || Number(b.createdAt) || 0;
      const tb = Date.parse(String(a.createdAt || "")) || Number(a.createdAt) || 0;
      return ta - tb;
    });

    if (state.selectedThreadId && !findThreadById(state.selectedThreadId)) {
      state.selectedThreadId = "";
      persistSelectedThread("");
    }

    if (!dom.newThreadForm.hidden) {
      populateNewThreadProviders();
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

  renderThreads();
  renderScripts();
  renderEvents();
  await refreshRecipeState();
}

async function toggleScriptFlag(script, patch) {
  state.busyScripts.add(script.id);
  renderScripts();
  try {
    await daemonFetch("/api/ext/scripts/toggle", {
      method: "POST",
      body: { id: script.id, ...patch },
    });
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(String(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyScripts.delete(script.id);
    renderScripts();
  }
}

async function deleteScript(scriptId) {
  state.busyScripts.add(scriptId);
  renderScripts();
  try {
    await daemonFetch("/api/ext/scripts/delete", {
      method: "POST",
      body: { id: scriptId },
    });
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(String(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyScripts.delete(scriptId);
    renderScripts();
  }
}

async function handleEventAction(eventId, action) {
  state.busyEvents.add(eventId);
  renderEvents();
  try {
    const endpoint = action === "approve" ? "/api/ext/events/approve" : "/api/ext/events/dismiss";
    await daemonFetch(endpoint, {
      method: "POST",
      body: { id: eventId },
    });
    await sendBgMessage({ type: "refreshBadge" });
    await refreshAllData({ silent: true });
  } catch (err) {
    setConnectFeedback(String(err?.message || err), "error");
    setConnectBarOpen(true);
  } finally {
    state.busyEvents.delete(eventId);
    renderEvents();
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

// --- EVENT WIRING ---

for (const btn of dom.tabButtons) {
  btn.addEventListener("click", () => {
    switchTab(btn.dataset.tab);
  });
}

dom.btnToggleConnect.addEventListener("click", () => {
  setConnectBarOpen(!state.connectOpen);
  if (state.connectOpen) {
    dom.connectInput.focus();
  }
});

dom.btnSync.addEventListener("click", async () => {
  dom.btnSync.disabled = true;
  try {
    await sendBgMessage({ type: "syncNow" });
    await refreshAllData({ silent: false });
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
  state.providers = [];
  state.scripts = [];
  state.events = [];
  state.recipeWatch = null;
  setRecipeFeedback("");
  closeNewThreadForm();
  renderStatus();
  setConnectBarOpen(true);
  setConnectFeedback(message, "error");
  renderThreads();
  renderScripts();
  renderEvents();
  renderRecipeBar();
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
  setConnectFeedback("Pairing…");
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
    state.providers = [];
    state.scripts = [];
    state.events = [];
    state.recipeWatch = null;
    setRecipeFeedback("");
    state.selectedThreadId = "";
    state.activeTurn = null;
    persistSelectedThread("");
    persistLastReply(null, { immediate: true });
    dom.threadReplyBox.hidden = true;
    closeNewThreadForm();
    setConnectFeedback("Disconnected.");
    renderStatus();
    renderThreads();
    renderScripts();
    renderEvents();
    renderRecipeBar();
  } finally {
    dom.btnDisconnect.disabled = false;
  }
});

dom.btnOpenExtSettings.addEventListener("click", () => {
  chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
});

dom.btnRecipeAction.addEventListener("click", async () => {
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
      setRecipeFeedback("Stopped watching this tab.");
      await refreshAllData({ silent: true });
    } catch (err) {
      setRecipeFeedback(redactTokenText(err?.message || err), "error");
    } finally {
      state.recipeBusy = false;
      renderRecipeBar();
    }
    return;
  }

  const selectedThread = findThreadById(state.selectedThreadId);
  if (!selectedThread) {
    setRecipeFeedback("Select a thread first.", "error");
    return;
  }

  state.recipeBusy = true;
  renderRecipeBar();
  try {
    // Request single-origin Chrome host permission directly inside the click gesture.
    if (!chrome?.permissions || typeof chrome.permissions.request !== "function") {
      throw new Error("Site permission API is unavailable.");
    }
    const granted = await chrome.permissions.request({ origins: [recipe.origin] });
    if (!granted) {
      setRecipeFeedback(`Site access for ${recipe.hostname} was declined.`, "error");
      return;
    }

    const payload = await buildRecipeScriptPayload(recipe, selectedThread);
    const savedRes = await daemonFetch("/api/ext/scripts", { method: "POST", body: payload });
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
    setRecipeFeedback(recipe.startedFeedback, "ok");
    await refreshAllData({ silent: true });
  } catch (err) {
    setRecipeFeedback(redactTokenText(err?.message || err), "error");
  } finally {
    state.recipeBusy = false;
    renderRecipeBar();
  }
});

dom.threadSearch.addEventListener("input", () => {
  state.threadQuery = dom.threadSearch.value;
  renderThreads();
});

dom.btnNewThread.addEventListener("click", () => {
  if (!dom.newThreadForm.hidden) {
    closeNewThreadForm();
  } else {
    openNewThreadForm();
  }
});

dom.btnCancelNewThread.addEventListener("click", closeNewThreadForm);
dom.btnCancelNewThreadFooter.addEventListener("click", closeNewThreadForm);

dom.newThreadProvider.addEventListener("change", () => {
  populateNewThreadModels(dom.newThreadProvider.value);
});

dom.newThreadFolder.addEventListener("input", () => {
  if (!dom.newThreadError.hidden) {
    dom.newThreadError.hidden = true;
    dom.newThreadError.textContent = "";
  }
});

dom.newThreadForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  dom.newThreadError.hidden = true;

  const providerId = dom.newThreadProvider.value;
  const model = dom.newThreadModel.value;
  const title = dom.newThreadTitle.value.trim() || "Chat";

  if (!providerId || !model) {
    dom.newThreadError.textContent = "Select an allowed provider and model.";
    dom.newThreadError.hidden = false;
    return;
  }

  dom.btnCreateThread.disabled = true;
  dom.btnCreateThread.textContent = "Creating…";
  try {
    const workspaceRoot = dom.newThreadFolderField.hidden ? "" : dom.newThreadFolder.value.trim();
    const created = await rpcCall("thread.create", {
      clientRequestId: generateRequestId("thr"),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      providerId,
      model,
      title,
    });
    const normalized = normalizeThread({
      ...created,
      source: "aslan",
      updatedAt: Date.now(),
    });
    dom.newThreadTitle.value = "";
    closeNewThreadForm();
    if (normalized) {
      state.selectedThreadId = normalized.id;
      persistSelectedThread(normalized.id);
      if (!findThreadById(normalized.id)) {
        state.threads.unshift(normalized);
      }
    }
    renderThreads();
    dom.composerInput.focus();
    await refreshAllData({ silent: true });
  } catch (err) {
    dom.newThreadError.textContent = String(err?.message || err);
    dom.newThreadError.hidden = false;
  } finally {
    dom.btnCreateThread.disabled = false;
    dom.btnCreateThread.textContent = "Create Thread";
  }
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

dom.btnCancelTurn.addEventListener("click", async () => {
  const turn = state.activeTurn;
  if (!turn || !turn.threadId || !turn.turnId) return;
  dom.btnCancelTurn.disabled = true;
  try {
    await rpcCall("turn.cancel", { threadId: turn.threadId, turnId: turn.turnId });
  } catch (err) {
    turn.status = "failed";
    turn.error = String(err?.message || err);
    renderActiveTurnReply();
  }
});

dom.btnCloseReply.addEventListener("click", () => {
  dom.threadReplyBox.hidden = true;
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
    state.activeTurn = {
      threadId: thread.id,
      turnId: null,
      threadTitle,
      text: "",
      status: "failed",
      lastSeq: 0,
      error: String(err?.message || err),
    };
    renderActiveTurnReply();
    persistLastReply(state.activeTurn, { immediate: true });
  } finally {
    dom.btnSendThread.textContent = "Send";
    updateComposerState();
  }
});

dom.btnNewScript.addEventListener("click", () => {
  if (!dom.scriptForm.hidden && !state.editingScriptId) {
    closeScriptForm();
  } else {
    openScriptForm(null);
  }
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
    // Ignore non-web pages such as chrome:// tabs.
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
    dom.scriptFormError.textContent = "Add at least one URL match pattern (e.g. https://example.com/*).";
    dom.scriptFormError.hidden = false;
    return;
  }
  if (!code.trim()) {
    dom.scriptFormError.textContent = "Script JavaScript code cannot be empty.";
    dom.scriptFormError.hidden = false;
    return;
  }

  const existingScript = state.editingScriptId
    ? state.reviewedScript
    : null;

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
      ? existingScript?.providerId || ""
      : boundThread?.providerId || existingScript?.providerId || "",
    model: isAslanDefault
      ? existingScript?.model || ""
      : boundThread?.model || existingScript?.model || "",
  };
  if (state.editingScriptId) {
    payload.id = state.editingScriptId;
  }

  dom.btnSaveScript.disabled = true;
  dom.btnSaveScript.textContent = "Saving…";
  try {
    const origins = [...new Set(matches.filter(m => m.startsWith("https://"))
      .map(m => "https://" + m.split("/")[2] + "/*"))];
    if (origins.length && !await chrome.permissions.request({ origins })) {
      throw new Error("Site access is required for these matches.");
    }
    const { script } = await daemonFetch("/api/ext/scripts", { method: "POST", body: payload });
    const review = await sendBgMessage({ type: "approveScript", script: { ...payload, id: script.id } });
    if (!review?.ok) throw new Error(review?.error || "Review required.");
    closeScriptForm();
    await refreshAllData({ silent: true });
  } catch (err) {
    dom.scriptFormError.textContent = String(err?.message || err);
    dom.scriptFormError.hidden = false;
  } finally {
    dom.btnSaveScript.disabled = false;
    dom.btnSaveScript.textContent = "Approve & save";
  }
});

dom.btnRefreshEvents.addEventListener("click", () => {
  refreshAllData({ silent: true });
});

// --- LOCAL PIPE TAB ---

function setPipeFeedback(text, kind = "") {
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
  const totalActive = state.allPipes.length;
  dom.countPipe.textContent = String(totalActive);
  dom.countPipe.hidden = totalActive === 0;

  const tab = state.currentTab;
  const isWebTab = Boolean(tab?.id && tab?.url && /^https?:\/\//i.test(tab.url));
  dom.pipeTabLabel.textContent = tab?.url
    ? `${tab.title || "Untitled tab"} — ${tab.url}`
    : "No active http(s) tab detected.";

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
    dom.btnPipeStart.textContent = "Restart Pipe";
    dom.btnPipeStart.disabled = state.pipeBusy || !isWebTab;

    dom.pipeStatsCard.hidden = false;
    const kb = (Number(active.bytesSent || 0) / 1024).toFixed(1);
    dom.pipeStatsMeta.textContent = `${active.framesSent || 0} frames · ${kb} KB · ${active.messagesReceived || 0} msgs`;
    const parts = [
      active.captureAudio ? "Tab audio: 16 kHz PCM" : "Data-only WS pipe",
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
    dom.pipeSummary.textContent = "Direct tab ↔ localhost pipe";
    dom.btnPipeStop.hidden = true;
    dom.btnPipeStart.textContent = "Start Pipe";
    dom.btnPipeStart.disabled = state.pipeBusy || !isWebTab;
    dom.pipeStatsCard.hidden = true;
  }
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
}

dom.pipeForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  setPipeFeedback("");
  const tab = await getActiveTab();
  state.currentTab = tab;
  if (!tab?.id || !tab?.url || !/^https?:\/\//i.test(tab.url)) {
    setPipeFeedback("Open an http:// or https:// tab first.", "error");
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
            reject(new Error(err.message || "tabCapture permission denied"));
            return;
          }
          if (!id) {
            reject(new Error("Could not obtain tab audio stream ID."));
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
      setPipeFeedback(res?.error || "Failed to start localPipe.", "error");
      return;
    }
    setPipeFeedback(`Streaming to ${check.url}`, "ok");
    await refreshPipeState();
  } catch (err) {
    setPipeFeedback(String(err?.message || err), "error");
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
    setPipeFeedback("Stopped localPipe.");
    await refreshPipeState();
  } finally {
    state.pipeBusy = false;
    renderPipe();
  }
});

// --- LIVE TURN EVENT STREAMING & BOOTSTRAP ---

if (chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== "string") return false;
    if (msg.type === "aslan:turnEvent" && msg.event) {
      handleTurnEvent(msg.event);
    } else if (msg.type === "aslan:bridgeStatus" && Array.isArray(msg.status?.providers)) {
      state.providers = msg.status.providers;
      if (!dom.newThreadForm.hidden) {
        populateNewThreadProviders();
      }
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

loadPersistedUiState()
  .then(() => refreshPendingPair())
  .then(() => refreshAllData({ silent: false }))
  .then(async () => {
    if (state.pendingPair || (state.status?.connected && state.status?.reachable)) {
      setConnectBarOpen(false);
    }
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
