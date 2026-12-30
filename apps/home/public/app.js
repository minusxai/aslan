// Aslan Home & Live Playground client.


const ALLOWED_THEMES = new Set(["slate", "amber", "forest", "paper", "midnight"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const STARTER_PROMPTS = [
  "Switch this page to the amber theme, rewrite the hero for a terminal hacker vibe, and add a live clock widget.",
  "Switch to forest theme and replace the cards with 3 cards explaining why local-first AI bridges matter.",
  "What tools do you have, and can you read any files on my laptop?",
  "Reset the page back to defaults.",
];

const PROVIDER_ALIASES = {
  antigravity: "agy google gemini",
  codex: "openai gpt",
  claude: "anthropic",
  ollama: "local",
  pi: "pi-coding",
  t3: "t3code workspace",
};

const state = {
  origin: window.location.origin,
  connectionTtlMs: null,
  maxSessionTtlSeconds: null,
  page: null,
  connections: [],
  pendingPairings: [],
  threads: [],
  wireLog: [],
  tools: [],
  selectedConnectionId: "",
  selectedModelKey: "", // `${providerId}::${modelId}`
  activeThreadId: "",
  wireFilter: "all",
  wireDrawerOpen: false,
  sending: false,
  pendingTurn: null, // { content, providerName, modelLabel, threadId }
  pickerOpen: false,
  pickerQuery: "",
  pickerProviderFilter: "all",
  pickerHighlightIndex: 0,
  pickerVisibleOptions: [],
  clearingOffline: false,
  lastRevision: 0,
};

let toastTimer = null;
let clockTimer = null;
let ttlTimer = null;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    if (key === "className") {
      node.className = String(val);
    } else if (key === "text") {
      node.textContent = String(val);
    } else if (key.startsWith("data-")) {
      node.setAttribute(key, String(val));
    } else if (key === "type" || key === "value" || key === "title" || key === "ariaLabel") {
      if (key === "ariaLabel") node.setAttribute("aria-label", String(val));
      else node[key] = val;
    } else {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function $(id) {
  return document.getElementById(id);
}

function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function safeJsonStringify(obj) {
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return String(obj);
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/* ==========================================================================
   Page Canvas Rendering (Themes, Hero, Widgets, Live Clock, Cards)
   ========================================================================== */

function updateClocks() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const dateStr = now.toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
  document.querySelectorAll("[data-live-clock-time]").forEach((node) => {
    node.textContent = timeStr;
  });
  document.querySelectorAll("[data-live-clock-date]").forEach((node) => {
    const caption = node.getAttribute("data-clock-caption") || "";
    node.textContent = caption ? `${caption} · ${dateStr} (${tz})` : `${dateStr} · ${tz}`;
  });
}

function ensureClockTimer() {
  const hasClock = Boolean(state.page?.widgets?.some((w) => w.kind === "clock"));
  if (hasClock && !clockTimer) {
    updateClocks();
    clockTimer = setInterval(updateClocks, 1000);
  } else if (!hasClock && clockTimer) {
    clearInterval(clockTimer);
    clockTimer = null;
  }
}

function flashCanvasUpdate(rev) {
  const stage = $("live-canvas");
  stage.classList.remove("canvas-flash");
  void stage.offsetWidth;
  stage.classList.add("canvas-flash");

  const details = $("canvas-details");
  if (details) {
    details.classList.remove("canvas-flash");
    void details.offsetWidth;
    details.classList.add("canvas-flash");
  }

  const toast = $("canvas-update-toast");
  toast.textContent = `Canvas updated · rev #${rev}`;
  toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add("hidden");
  }, 3200);
}

function renderPage(animate = false) {
  const page = state.page;
  if (!page) return;

  const theme = ALLOWED_THEMES.has(page.theme) ? page.theme : "slate";
  document.documentElement.setAttribute("data-theme", theme);
  if (typeof page.accentColor === "string" && HEX_COLOR_RE.test(page.accentColor)) {
    document.documentElement.style.setProperty("--accent", page.accentColor);
  }

  $("canvas-theme-label").textContent = `${theme} · ${page.accentColor}`;
  $("canvas-rev-chip").textContent = `rev #${page.revision}`;
  $("hero-badge").textContent = page.badge;
  $("hero-title").textContent = page.heroTitle;
  $("hero-subtitle").textContent = page.heroSubtitle;

  // Widgets
  const widgetsGrid = $("widgets-grid");
  clear(widgetsGrid);
  for (const w of page.widgets || []) {
    const card = el("div", { className: `widget-card widget-kind-${w.kind}` });
    card.appendChild(
      el("div", { className: "widget-label" }, [
        el("span", { text: w.label }),
        el("span", { className: "widget-kind-tag", text: w.kind }),
      ]),
    );

    if (w.kind === "clock") {
      card.appendChild(
        el("div", { className: "widget-clock-time", "data-live-clock-time": "true", text: "--:--:--" }),
      );
      card.appendChild(
        el("div", {
          className: "widget-clock-meta",
          "data-live-clock-date": "true",
          "data-clock-caption": w.value || "",
          text: w.value || "Local Time",
        }),
      );
    } else if (w.kind === "status") {
      card.appendChild(
        el("div", { className: "widget-status-row" }, [
          el("span", { className: "widget-status-dot" }),
          el("span", { className: "widget-value", text: w.value }),
        ]),
      );
    } else if (w.kind === "quote") {
      card.appendChild(el("div", { className: "widget-value", text: `“${w.value}”` }));
    } else {
      card.appendChild(el("div", { className: "widget-value", text: w.value }));
    }
    widgetsGrid.appendChild(card);
  }

  ensureClockTimer();
  if (page.widgets?.some((w) => w.kind === "clock")) {
    updateClocks();
  }

  // Cards
  const cardsGrid = $("cards-grid");
  clear(cardsGrid);
  for (const c of page.cards || []) {
    const topChildren = [el("span", { className: "feature-tag", text: c.tag })];
    if (c.metric) {
      topChildren.push(el("span", { className: "feature-metric", text: c.metric }));
    }
    const card = el("article", { className: "feature-card" }, [
      el("div", { className: "feature-card-top" }, topChildren),
      el("h3", { className: "feature-title", text: c.title }),
      el("p", { className: "feature-body", text: c.body }),
    ]);
    cardsGrid.appendChild(card);
  }

  if (animate && state.lastRevision > 0 && page.revision !== state.lastRevision) {
    flashCanvasUpdate(page.revision);
  }
  state.lastRevision = page.revision;
}

/* ==========================================================================
   Connections, Pairing, & Guided Connect Strip
   ========================================================================== */

function activeConnections() {
  return state.connections.filter((c) => c.status === "active");
}

function countModels(conn) {
  return (conn.providers || []).reduce((sum, p) => sum + (p.models?.length || 0), 0);
}

function formatTtlLabel(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "1 hour";
  if (seconds % 3600 === 0) {
    const hrs = seconds / 3600;
    return hrs === 1 ? "1 hour" : `${hrs} hours`;
  }
  if (seconds % 60 === 0) {
    const mins = seconds / 60;
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

function formatRemainingTtl(expiresAt) {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return "";
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) return "expired";
  if (remainingMs < 60_000) {
    const secs = Math.max(1, Math.ceil(remainingMs / 1000));
    return `${secs}s left`;
  }
  const totalMins = Math.ceil(remainingMs / 60_000);
  if (totalMins < 60) return `${totalMins}m left`;
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins > 0 ? `${hrs}h ${mins}m left` : `${hrs}h left`;
}

function ensureTtlTimer() {
  const hasExpiring = activeConnections().some((c) => typeof c.expiresAt === "number");
  if (hasExpiring && !ttlTimer) {
    ttlTimer = setInterval(() => {
      renderTopbarAndConnectStrip();
    }, 15_000);
  } else if (!hasExpiring && ttlTimer) {
    clearInterval(ttlTimer);
    ttlTimer = null;
  }
}

function renderTopbarAndConnectStrip() {
  $("cmd-add").textContent = `aslan add ${state.origin}`;

  const active = activeConnections();
  const online = active.filter((c) => c.online);
  const pending = state.pendingPairings || [];

  // Demo TTL notice in pairing card
  const ttlNotice = $("demo-ttl-notice");
  if (ttlNotice) {
    const ttlSeconds = state.maxSessionTtlSeconds;
    const baseNotice =
      typeof ttlSeconds === "number" && ttlSeconds > 0
        ? `Demo connections auto-expire after ${formatTtlLabel(ttlSeconds)} (unilaterally revoked by this site).`
        : "Demo connections auto-expire after 1 hour (unilaterally revoked by this site).";
    const primaryOnline = online[0];
    const remainingText = primaryOnline?.expiresAt ? formatRemainingTtl(primaryOnline.expiresAt) : "";
    ttlNotice.textContent = remainingText ? `${baseNotice} Active bridge: ${remainingText}.` : baseNotice;
  }
  ensureTtlTimer();

  // Topbar status pill
  const pill = $("bridge-status-pill");
  const statusText = $("bridge-status-text");
  pill.classList.remove("status-online", "status-paused", "status-offline");

  if (online.length > 0) {
    const primary = online[0];
    const totalModels = countModels(primary);
    const isPaused = primary.bridgeState === "paused";
    pill.classList.add(isPaused ? "status-paused" : "status-online");
    statusText.textContent = `${isPaused ? "Paused" : "Online"} · ${primary.bridgeName} · ${totalModels} ${
      totalModels === 1 ? "model" : "models"
    }`;
  } else {
    pill.classList.add("status-offline");
    statusText.textContent = active.length > 0 ? "Bridge Offline" : "Not Connected";
  }

  // Pending badge in Topbar
  const badge = $("pending-badge");
  if (pending.length > 0) {
    badge.textContent = String(pending.length);
    badge.classList.remove("hidden");
    $("btn-connect-label").textContent = "Approve Code";
  } else {
    badge.classList.add("hidden");
    $("btn-connect-label").textContent = online.length > 0 ? "Bridges" : "Connect agent";
  }

  // Step indicators
  const s1 = $("step-1");
  const s2 = $("step-2");
  const s3 = $("step-3");
  for (const s of [s1, s2, s3]) s.classList.remove("step-done", "step-active");

  if (online.length > 0) {
    s1.classList.add("step-done");
    s2.classList.add("step-done");
    s3.classList.add("step-done");
    $("connect-progress-pill").textContent = "Connected & Ready";
  } else if (pending.length > 0) {
    s1.classList.add("step-done");
    s2.classList.add("step-active");
    $("connect-progress-pill").textContent = "Step 2 of 3 · Enter Code";
  } else if (active.length > 0) {
    s1.classList.add("step-done");
    s2.classList.add("step-done");
    s3.classList.add("step-active");
    $("connect-progress-pill").textContent = "Step 3 of 3 · Run `aslan --web`";
  } else {
    s1.classList.add("step-active");
    $("connect-progress-pill").textContent = "Step 1 of 3";
  }

  // Pending pairings notification banner (NEVER reveal or auto-fill userCode — anti-phishing!)
  const pendingBanner = $("pending-pairings-banner");
  clear(pendingBanner);
  if (pending.length > 0) {
    pendingBanner.classList.remove("hidden");
    const latest = pending[0];
    const providerCount =
      typeof latest.providerCount === "number"
        ? latest.providerCount
        : Array.isArray(latest.proposedProviders)
          ? latest.proposedProviders.length
          : 0;
    const providerSummary =
      Array.isArray(latest.proposedProviders) && latest.proposedProviders.length > 0
        ? `${providerCount} ${providerCount === 1 ? "provider" : "providers"}: ${latest.proposedProviders
            .map((p) => `${p.displayName || p.id} (${p.models?.length || 0} models)`)
            .join(", ")}`
        : providerCount > 0
          ? `${providerCount} ${providerCount === 1 ? "provider" : "providers"} proposed`
          : "Providers reported after bridge connects";
    pendingBanner.appendChild(
      el("div", {
        className: "pending-banner-title",
        text: `Pairing request waiting from "${latest.bridgeName}" (${latest.platform})`,
      }),
    );
    pendingBanner.appendChild(
      el("div", {
        className: "pending-banner-meta",
        text: `Enter the 6-character code shown in your terminal. ${providerSummary}.`,
      }),
    );
  } else {
    pendingBanner.classList.add("hidden");
  }

  // Paired bridges list
  const strip = $("connections-strip");
  const list = $("connections-list");
  const clearOfflineBtn = $("btn-clear-offline");
  clear(list);
  if (active.length > 0) {
    strip.classList.remove("hidden");
    const offline = active.filter((c) => !c.online);
    if (clearOfflineBtn) {
      if (offline.length > 0) {
        clearOfflineBtn.classList.remove("hidden");
        clearOfflineBtn.disabled = state.clearingOffline;
        clearOfflineBtn.textContent = state.clearingOffline
          ? "Clearing..."
          : `Clear offline (${offline.length})`;
      } else {
        clearOfflineBtn.classList.add("hidden");
      }
    }

    const sortedActive = [...active].sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)));
    const nameCounts = new Map();
    for (const c of sortedActive) nameCounts.set(c.bridgeName, (nameCounts.get(c.bridgeName) || 0) + 1);

    for (const conn of sortedActive) {
      const mCount = countModels(conn);
      const disambig = nameCounts.get(conn.bridgeName) > 1 ? ` · ${conn.connectionId.slice(-4)}` : "";
      const remaining = typeof conn.expiresAt === "number" ? formatRemainingTtl(conn.expiresAt) : "";
      const metaParts = [
        conn.online ? conn.bridgeState : "offline",
        `${mCount} ${mCount === 1 ? "model" : "models"}`,
        conn.accountSubject,
      ];
      if (remaining) metaParts.push(remaining);
      const chip = el("div", { className: "conn-chip" }, [
        el("span", {
          className: `status-dot`,
          style: conn.online ? "background: var(--ok);" : "background: var(--text-muted);",
        }),
        el("div", {}, [
          el("div", { className: "conn-chip-name", text: `${conn.bridgeName}${disambig}` }),
          el("div", {
            className: "conn-chip-meta",
            text: metaParts.join(" · "),
          }),
        ]),
      ]);
      const revokeBtn = el("button", {
        type: "button",
        className: "btn btn-danger-ghost btn-sm",
        text: "Revoke",
      });
      revokeBtn.addEventListener("click", () => handleRevokeConnection(conn.connectionId));
      chip.appendChild(revokeBtn);
      list.appendChild(chip);
    }
  } else {
    strip.classList.add("hidden");
    if (clearOfflineBtn) clearOfflineBtn.classList.add("hidden");
  }
}

/* ==========================================================================
   Playground: Bridge/Model Selectors, Isolation Disclosures, Threads, Chat
   ========================================================================== */

function getSelectedConnection() {
  const active = activeConnections();
  if (!active.length) return null;
  const current = active.find((c) => c.connectionId === state.selectedConnectionId);
  if (current && current.online) return current;
  return active.find((c) => c.online) || current || active[0];
}

function getSelectedProviderAndModel() {
  const conn = getSelectedConnection();
  if (!conn) return { conn: null, provider: null, model: null };
  const [providerId, modelId] = state.selectedModelKey.split("::");
  for (const p of conn.providers || []) {
    if (p.id === providerId) {
      const m = (p.models || []).find((x) => x.id === modelId);
      if (m) return { conn, provider: p, model: m };
    }
  }
  const firstProvider = (conn.providers || []).find((p) => (p.models || []).length > 0) || null;
  const firstModel = firstProvider?.models?.[0] || null;
  return { conn, provider: firstProvider, model: firstModel };
}

function tierClassFor(tier) {
  if (tier === "controls_host") return "tier-controls-host";
  if (tier === "reads_host") return "tier-reads-host";
  return "tier-tools-only";
}

function isT3Provider(provider) {
  if (!provider) return false;
  const id = String(provider.id || "").toLowerCase();
  const driver = String(provider.driver || "").toLowerCase();
  const display = String(provider.displayName || "").toLowerCase();
  return id.startsWith("t3") || driver === "t3" || display.includes("t3");
}

function buildOptionSearchData(provider, model) {
  const providerId = String(provider.id || "").toLowerCase();
  const providerName = String(provider.displayName || provider.id || "").toLowerCase();
  const providerDriver = String(provider.driver || "").toLowerCase();
  const tier = String(provider.isolationTier || "tools_only").toLowerCase();
  const modelId = String(model.id || "").toLowerCase();
  const modelLabel = String(model.label || model.id || "").toLowerCase();

  const providerBlob = `${providerId} ${providerName} ${providerDriver} ${tier}`;
  const aliasParts = [];
  for (const [needle, alias] of Object.entries(PROVIDER_ALIASES)) {
    if (providerBlob.includes(needle) || modelId.includes(needle) || modelLabel.includes(needle)) {
      aliasParts.push(alias);
    }
  }
  const aliasBlob = aliasParts.join(" ");
  const fullBlob = `${providerBlob} ${modelId} ${modelLabel} ${aliasBlob}`;
  const words = fullBlob.split(/[\s·/_\-.:()]+/).filter(Boolean);

  return {
    providerBlob,
    aliasBlob,
    modelId,
    modelLabel,
    words,
  };
}

function matchesWordStartSubsequence(word, query) {
  if (query.length < 2 || word.length < query.length) return false;
  if (word[0] !== query[0]) return false;
  let qi = 1;
  for (let wi = 1; wi < word.length && qi < query.length; wi++) {
    if (word[wi] === query[qi]) qi++;
  }
  return qi === query.length;
}

function scoreModelOption(option, queryTokens) {
  if (!queryTokens.length) return 1;
  const s = option.search;
  let total = 0;
  for (const tok of queryTokens) {
    if (s.modelId === tok || s.modelLabel === tok) {
      total += 24;
    } else if (s.modelLabel.includes(tok) || s.modelId.includes(tok)) {
      total += 14;
    } else if (s.providerBlob.includes(tok)) {
      total += 10;
    } else if (s.aliasBlob.includes(tok)) {
      total += 7;
    } else if (s.words.some((w) => matchesWordStartSubsequence(w, tok))) {
      total += 4;
    } else {
      return 0;
    }
  }
  return total;
}

function getAvailableModelOptions(conn) {
  const providers = conn?.providers || [];
  const allOptions = [];
  for (const p of providers) {
    for (const m of p.models || []) {
      allOptions.push({
        provider: p,
        model: m,
        key: `${p.id}::${m.id}`,
        search: buildOptionSearchData(p, m),
      });
    }
  }
  return allOptions;
}

function resolveThreadDisplayNames(thread) {
  if (!thread) return { providerName: "", modelLabel: "" };
  const conn =
    state.connections.find((c) => c.connectionId === thread.connectionId) ||
    getSelectedConnection();
  const provider = conn?.providers?.find((p) => p.id === thread.providerId) || null;
  const model = provider?.models?.find((m) => m.id === thread.model) || null;
  return {
    providerName: provider?.displayName || thread.providerId || "Provider",
    modelLabel: model?.label || thread.model || "Model",
  };
}

function updatePickerHighlightDom(scrollIntoView = false) {
  const listEl = $("model-picker-list");
  const searchInput = $("model-picker-search");
  if (!listEl) return;

  const visible = state.pickerVisibleOptions;
  const idx = visible.length
    ? Math.max(0, Math.min(state.pickerHighlightIndex, visible.length - 1))
    : -1;
  state.pickerHighlightIndex = idx >= 0 ? idx : 0;

  let activeNode = null;
  listEl.querySelectorAll(".picker-option").forEach((node) => {
    const nodeIdx = Number(node.dataset.optionIndex);
    const isHit = nodeIdx === idx;
    node.classList.toggle("highlighted", isHit);
    if (isHit) activeNode = node;
  });

  if (searchInput) {
    if (activeNode && activeNode.id) {
      searchInput.setAttribute("aria-activedescendant", activeNode.id);
    } else {
      searchInput.removeAttribute("aria-activedescendant");
    }
  }

  if (scrollIntoView && activeNode) {
    activeNode.scrollIntoView({ block: "nearest" });
  }
}

function renderModelPickerTrigger(conn, allOptions) {
  const trigger = $("model-picker-trigger");
  const providerBadge = $("picker-trigger-provider");
  const tierPill = $("picker-trigger-tier");
  const countChip = $("picker-trigger-count");
  const modelEl = $("picker-trigger-model");
  const slugEl = $("picker-trigger-slug");

  countChip.textContent = `${allOptions.length} ${allOptions.length === 1 ? "model" : "models"}`;

  if (!allOptions.length) {
    trigger.disabled = true;
    providerBadge.textContent = conn ? "No models" : "No bridge";
    tierPill.classList.add("hidden");
    modelEl.textContent = conn ? "No allowlisted models yet" : "Connect a bridge first";
    slugEl.textContent = "";
    slugEl.classList.add("hidden");
    if (state.pickerOpen) closeModelPicker(false);
    return;
  }

  trigger.disabled = false;
  if (!allOptions.some((o) => o.key === state.selectedModelKey)) {
    state.selectedModelKey = allOptions[0].key;
  }

  const activeOpt = allOptions.find((o) => o.key === state.selectedModelKey) || allOptions[0];
  const provider = activeOpt.provider;
  const model = activeOpt.model;
  const tier = provider.isolationTier || "tools_only";

  providerBadge.textContent = provider.displayName || provider.id;
  tierPill.className = `tier-pill tier-pill-xs ${tierClassFor(tier)}`;
  tierPill.textContent = tier;
  tierPill.classList.remove("hidden");

  const label = model.label || model.id;
  modelEl.textContent = label;
  modelEl.title = `${provider.displayName || provider.id} / ${label} (${model.id})`;

  if (model.label && model.label !== model.id) {
    slugEl.textContent = model.id;
    slugEl.title = model.id;
    slugEl.classList.remove("hidden");
  } else {
    slugEl.textContent = "";
    slugEl.classList.add("hidden");
  }
}

function renderModelPickerDropdown(conn, allOptions) {
  const pillsEl = $("model-picker-pills");
  const listEl = $("model-picker-list");
  const statusEl = $("model-picker-status");
  const clearBtn = $("model-picker-clear");

  if (clearBtn) {
    clearBtn.classList.toggle("hidden", !state.pickerQuery);
  }

  const providersWithModels = (conn?.providers || []).filter((p) => (p.models || []).length > 0);
  if (
    state.pickerProviderFilter !== "all" &&
    !providersWithModels.some((p) => p.id === state.pickerProviderFilter)
  ) {
    state.pickerProviderFilter = "all";
  }

  // Provider filter pills
  clear(pillsEl);
  const allPill = el(
    "button",
    {
      type: "button",
      role: "tab",
      className: `picker-pill${state.pickerProviderFilter === "all" ? " active" : ""}`,
      "aria-selected": String(state.pickerProviderFilter === "all"),
    },
    [
      el("span", { text: "All" }),
      el("span", { className: "picker-pill-count", text: `(${allOptions.length})` }),
    ],
  );
  allPill.addEventListener("click", () => {
    state.pickerProviderFilter = "all";
    state.pickerHighlightIndex = 0;
    renderModelPickerDropdown(getSelectedConnection(), getAvailableModelOptions(getSelectedConnection()));
    $("model-picker-search").focus();
  });
  pillsEl.appendChild(allPill);

  for (const p of providersWithModels) {
    const isActive = state.pickerProviderFilter === p.id;
    const tier = p.isolationTier || "tools_only";
    const pillBtn = el(
      "button",
      {
        type: "button",
        role: "tab",
        className: `picker-pill${isActive ? " active" : ""}`,
        "aria-selected": String(isActive),
        title: `${p.displayName || p.id} · ${tier}`,
      },
      [
        el("span", { className: `picker-pill-dot ${tierClassFor(tier)}`, "aria-hidden": "true" }),
        el("span", { text: p.displayName || p.id }),
        el("span", { className: "picker-pill-count", text: `(${p.models.length})` }),
      ],
    );
    pillBtn.addEventListener("click", () => {
      state.pickerProviderFilter = isActive ? "all" : p.id;
      state.pickerHighlightIndex = 0;
      renderModelPickerDropdown(getSelectedConnection(), getAvailableModelOptions(getSelectedConnection()));
      $("model-picker-search").focus();
    });
    pillsEl.appendChild(pillBtn);
  }

  // Filter & group options
  const queryTokens = state.pickerQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const grouped = [];
  const flatVisible = [];

  for (const p of providersWithModels) {
    if (state.pickerProviderFilter !== "all" && p.id !== state.pickerProviderFilter) continue;
    const pOptions = allOptions.filter((o) => o.provider.id === p.id);
    const matched = [];
    for (const o of pOptions) {
      const score = scoreModelOption(o, queryTokens);
      if (score > 0) matched.push({ option: o, score });
    }
    if (!matched.length) continue;
    if (queryTokens.length > 0) {
      matched.sort((a, b) => b.score - a.score);
    }
    grouped.push({ provider: p, items: matched.map((m) => m.option) });
  }

  clear(listEl);

  if (!grouped.length) {
    state.pickerVisibleOptions = [];
    state.pickerHighlightIndex = 0;
    statusEl.textContent = `0 of ${allOptions.length} models`;
    listEl.appendChild(
      el("div", {
        className: "picker-empty",
        text: `No models match "${state.pickerQuery.trim()}". Try clearing the filter or searching another harness (e.g. codex, claude, neon, deepseek, qwen, t3).`,
      }),
    );
    updatePickerHighlightDom(false);
    return;
  }

  for (const group of grouped) {
    const p = group.provider;
    const tier = p.isolationTier || "tools_only";
    const groupNode = el("div", { className: "picker-group", role: "group", "aria-label": p.displayName || p.id });

    const titleChildren = [el("span", { className: "picker-group-name", text: p.displayName || p.id })];
    if (p.driver && p.driver !== p.id) {
      titleChildren.push(el("span", { className: "picker-group-driver", text: p.driver }));
    }

    groupNode.appendChild(
      el("div", { className: "picker-group-head" }, [
        el("div", { className: "picker-group-title-wrap" }, titleChildren),
        el("div", { className: "picker-group-meta" }, [
          el("span", { className: `tier-pill tier-pill-xs ${tierClassFor(tier)}`, text: tier }),
          el("span", { className: "picker-group-count", text: `${group.items.length}` }),
        ]),
      ]),
    );

    for (const opt of group.items) {
      const idx = flatVisible.length;
      const optionId = `picker-opt-${idx}`;
      const isSelected = opt.key === state.selectedModelKey;
      flatVisible.push({ ...opt, optionId });

      const labelText = opt.model.label || opt.model.id;
      const optMain = el("div", { className: "picker-option-main" }, [
        el("span", { className: "picker-option-label", text: labelText }),
        el("span", { className: "picker-option-slug", text: opt.model.id }),
      ]);

      const optBtn = el(
        "button",
        {
          id: optionId,
          type: "button",
          role: "option",
          className: `picker-option${isSelected ? " selected" : ""}`,
          "aria-selected": String(isSelected),
          "data-option-key": opt.key,
          "data-option-index": String(idx),
          title: `${p.displayName || p.id} / ${labelText}\n${opt.model.id}`,
        },
        isSelected
          ? [optMain, el("span", { className: "picker-option-check", "aria-hidden": "true", text: "✓" })]
          : [optMain],
      );

      optBtn.addEventListener("mouseenter", () => {
        state.pickerHighlightIndex = idx;
        updatePickerHighlightDom(false);
      });
      optBtn.addEventListener("click", () => {
        selectModelKey(opt.key);
      });
      groupNode.appendChild(optBtn);
    }

    listEl.appendChild(groupNode);
  }

  state.pickerVisibleOptions = flatVisible;
  if (state.pickerHighlightIndex >= flatVisible.length) {
    state.pickerHighlightIndex = 0;
  }

  if (queryTokens.length > 0 || state.pickerProviderFilter !== "all") {
    statusEl.textContent = `Showing ${flatVisible.length} of ${allOptions.length} models`;
  } else {
    statusEl.textContent = `${allOptions.length} ${allOptions.length === 1 ? "model" : "models"} across ${grouped.length} ${
      grouped.length === 1 ? "provider" : "providers"
    }`;
  }

  updatePickerHighlightDom(false);
}

function openModelPicker() {
  const conn = getSelectedConnection();
  const allOptions = getAvailableModelOptions(conn);
  if (!allOptions.length) return;

  state.pickerOpen = true;
  const panel = $("model-picker-panel");
  const trigger = $("model-picker-trigger");
  const searchInput = $("model-picker-search");

  panel.classList.remove("hidden");
  trigger.setAttribute("aria-expanded", "true");

  renderModelPickerDropdown(conn, allOptions);

  const selectedIdx = state.pickerVisibleOptions.findIndex((o) => o.key === state.selectedModelKey);
  state.pickerHighlightIndex = selectedIdx >= 0 ? selectedIdx : 0;
  updatePickerHighlightDom(true);

  searchInput.value = state.pickerQuery;
  searchInput.focus();
  searchInput.select();
}

function closeModelPicker(restoreFocus = false) {
  if (!state.pickerOpen) return;
  state.pickerOpen = false;
  const panel = $("model-picker-panel");
  const trigger = $("model-picker-trigger");
  const searchInput = $("model-picker-search");

  panel.classList.add("hidden");
  trigger.setAttribute("aria-expanded", "false");
  searchInput.removeAttribute("aria-activedescendant");

  if (restoreFocus && !trigger.disabled) {
    trigger.focus();
  }
}

function selectModelKey(key) {
  state.selectedModelKey = key;
  state.pickerQuery = "";
  state.pickerProviderFilter = "all";
  const searchInput = $("model-picker-search");
  if (searchInput) searchInput.value = "";
  const conn = getSelectedConnection();
  const allOptions = getAvailableModelOptions(conn);
  renderModelPickerTrigger(conn, allOptions);
  renderIsolationBox();
  renderChat();
  closeModelPicker(true);
}

function renderBridgeAndModelSelectors() {
  const connSelect = $("select-connection");
  const active = activeConnections();

  const chosen = getSelectedConnection();
  state.selectedConnectionId = chosen ? chosen.connectionId : "";

  clear(connSelect);
  if (!active.length) {
    connSelect.appendChild(el("option", { value: "", text: "No bridge connected" }));
    connSelect.disabled = true;
  } else {
    connSelect.disabled = false;
    const sorted = [...active].sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)));
    const nameCounts = new Map();
    for (const c of sorted) nameCounts.set(c.bridgeName, (nameCounts.get(c.bridgeName) || 0) + 1);
    for (const c of sorted) {
      const disambig = nameCounts.get(c.bridgeName) > 1 ? ` · ${c.connectionId.slice(-4)}` : "";
      const label = `${c.online ? "●" : "○"} ${c.bridgeName}${disambig} (${c.online ? c.bridgeState : "offline"})`;
      const opt = el("option", { value: c.connectionId, text: label });
      if (c.connectionId === state.selectedConnectionId) opt.selected = true;
      connSelect.appendChild(opt);
    }
  }

  const allOptions = getAvailableModelOptions(chosen);
  if (!allOptions.length) {
    state.selectedModelKey = "";
  } else if (!allOptions.some((o) => o.key === state.selectedModelKey)) {
    state.selectedModelKey = allOptions[0].key;
  }

  renderModelPickerTrigger(chosen, allOptions);
  if (state.pickerOpen) {
    renderModelPickerDropdown(chosen, allOptions);
  }
  renderIsolationBox();
}

function renderIsolationBox() {
  const { conn, provider } = getSelectedProviderAndModel();
  const pill = $("isolation-pill");
  const note = $("isolation-note");
  const disclosuresEl = $("disclosures-list");
  clear(disclosuresEl);

  pill.classList.remove("tier-tools-only", "tier-reads-host", "tier-controls-host");

  if (!conn || !provider) {
    pill.classList.add("tier-tools-only");
    pill.textContent = "Not paired";
    note.textContent =
      "Choose a provider when pairing. Safe Mode limits the agent to this page’s tools. Full Agent Mode can allow local file and shell access.";
    disclosuresEl.classList.add("hidden");
    return;
  }

  const tier = provider.isolationTier || "tools_only";
  const name = provider.displayName || provider.id;
  pill.textContent = tier;
  pill.classList.add(tierClassFor(tier));

  if (tier === "controls_host") {
    if (isT3Provider(provider)) {
      note.textContent = `${name} runs at controls_host tier via your local T3 Code workspace alongside this page's 6 typed tools.`;
    } else {
      note.textContent = `${name} runs at controls_host tier on your local machine. Review disclosures below.`;
    }
  } else if (tier === "reads_host") {
    note.textContent = `${name} runs at reads_host tier — it may inspect local host context alongside this page's 6 typed tools.`;
  } else {
    note.textContent = `${name} runs isolated in tools_only mode — only this page's 6 typed tools are exposed, with no local filesystem or shell access.`;
  }

  const disclosures = Array.isArray(provider.disclosures) ? provider.disclosures : [];
  if (disclosures.length > 0) {
    disclosuresEl.classList.remove("hidden");
    for (const d of disclosures) {
      disclosuresEl.appendChild(el("li", { text: String(d) }));
    }
  } else {
    disclosuresEl.classList.add("hidden");
  }
}

function renderToolsList() {
  const container = $("tools-list");
  clear(container);
  $("tools-count").textContent = String(state.tools.length);
  for (const t of state.tools) {
    container.appendChild(
      el("div", { className: "tool-spec-item", title: t.description }, [
        el("span", { className: "tool-spec-name", text: t.name }),
        el("span", { className: `access-pill access-${t.access}`, text: t.access }),
      ]),
    );
  }
}

function getActiveThread() {
  return state.threads.find((t) => t.threadId === state.activeThreadId) || null;
}

function renderThreadsList() {
  const list = $("threads-list");
  clear(list);
  $("threads-count").textContent = String(state.threads.length);

  if (!state.threads.length) {
    list.appendChild(el("p", { className: "empty-note", text: "No threads yet. Click New Thread or send a prompt." }));
  } else {
    if (!state.activeThreadId || !state.threads.some((t) => t.threadId === state.activeThreadId)) {
      state.activeThreadId = state.threads[0].threadId;
    }
    for (const t of state.threads) {
      const btn = el(
        "button",
        {
          type: "button",
          className: `thread-item${t.threadId === state.activeThreadId ? " active" : ""}`,
        },
        [
          el("span", { className: "thread-item-title", text: t.title || `${t.providerId}/${t.model}` }),
          el("span", {
            className: "thread-item-sub",
            text: `${t.providerId}/${t.model} · ${t.messages?.length || 0} msgs`,
          }),
        ],
      );
      btn.addEventListener("click", () => {
        state.activeThreadId = t.threadId;
        const conn = getSelectedConnection();
        const candidateKey = `${t.providerId}::${t.model}`;
        if (conn && getAvailableModelOptions(conn).some((o) => o.key === candidateKey)) {
          state.selectedModelKey = candidateKey;
          renderBridgeAndModelSelectors();
        }
        renderThreadsList();
        renderChat();
      });
      list.appendChild(btn);
    }
  }

  const activeThread = getActiveThread();
  $("btn-sync-thread").disabled = !activeThread;
}

function renderToolCallCard(tc) {
  const argsPreview = safeJsonStringify(tc.arguments || {}).replace(/\s+/g, " ").slice(0, 80);
  const details = el("details", { className: "tool-card" });
  if (tc.status === "running" || tc.status === "error") {
    details.open = true;
  }

  const summary = el("summary", {}, [
    el("span", { className: "tool-card-left" }, [
      el("span", { className: "tool-card-name", text: tc.tool }),
      el("span", { className: "tool-card-args-preview", text: argsPreview }),
    ]),
    el("span", { className: `tool-status tool-status-${tc.status}`, text: tc.status }),
  ]);
  details.appendChild(summary);

  const body = el("div", { className: "tool-card-body" }, [
    el("div", { className: "tool-json-label", text: "Arguments" }),
    el("pre", { className: "tool-json-pre", text: safeJsonStringify(tc.arguments || {}) }),
  ]);

  if (tc.error) {
    body.appendChild(el("div", { className: "tool-json-label", text: "Error" }));
    body.appendChild(el("pre", { className: "tool-json-pre", text: tc.error }));
  } else if (tc.result !== undefined) {
    body.appendChild(el("div", { className: "tool-json-label", text: "Result" }));
    body.appendChild(el("pre", { className: "tool-json-pre", text: safeJsonStringify(tc.result) }));
  }

  details.appendChild(body);
  return details;
}

function renderRunningStatusNode(providerName, modelLabel) {
  return el("div", { className: "msg-running-status" }, [
    el("span", { className: "running-pulse-dot", "aria-hidden": "true" }),
    el("span", { text: `Running on ${providerName} / ${modelLabel}...` }),
  ]);
}

function renderChat() {
  const thread = getActiveThread();
  const messagesEl = $("chat-messages");
  const titleEl = $("active-thread-title");
  const metaEl = $("active-thread-meta");
  const cancelBtn = $("btn-cancel-turn");

  const wasNearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;

  clear(messagesEl);

  const pending = state.pendingTurn;
  const pendingMatchesThread = Boolean(pending && (!pending.threadId || (thread && pending.threadId === thread.threadId)));

  if (!thread) {
    titleEl.textContent = pending ? `${pending.providerName} · ${pending.modelLabel}` : "Ready to chat";
    const { conn, provider, model } = getSelectedProviderAndModel();
    metaEl.textContent =
      conn && conn.online && provider && model
        ? `Connected to ${conn.bridgeName} · ${provider.displayName || provider.id} / ${model.label || model.id}`
        : "Select Connect agent to pair your local bridge.";
    cancelBtn.classList.add("hidden");

    if (pending) {
      messagesEl.appendChild(
        el("div", { className: "msg-row msg-user" }, [
          el("span", { className: "msg-role", text: "You" }),
          el("div", { className: "msg-bubble", text: pending.content }),
        ]),
      );
      messagesEl.appendChild(
        el("div", { className: "msg-row msg-assistant" }, [
          el("span", { className: "msg-role", text: `${pending.modelLabel} · running` }),
          el("div", { className: "msg-bubble" }, [renderRunningStatusNode(pending.providerName, pending.modelLabel)]),
        ]),
      );
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return;
    }

    messagesEl.appendChild(
      el("div", { className: "chat-empty" }, [
        el("h3", { className: "chat-empty-title", text: "Try changing the theme" }),
        el("p", {
          className: "chat-empty-sub",
          text: "Choose a starter prompt below or write your own. Your agent can use six tools to read and update this page.",
        }),
      ]),
    );
    return;
  }

  const { providerName, modelLabel } = resolveThreadDisplayNames(thread);
  titleEl.textContent = thread.title || `${providerName} · ${modelLabel}`;
  metaEl.textContent = `${providerName} / ${thread.model} · thread ${thread.threadId} · seq ${thread.lastSeq}`;

  // Detect active running turn for cancel button
  const runningMsg = [...(thread.messages || [])]
    .reverse()
    .find((m) => m.role === "assistant" && m.status === "running" && m.turnId);
  if (runningMsg) {
    cancelBtn.classList.remove("hidden");
    cancelBtn.dataset.turnId = runningMsg.turnId;
  } else {
    cancelBtn.classList.add("hidden");
    delete cancelBtn.dataset.turnId;
  }

  const messages = thread.messages || [];
  if (messages.length === 0 && !pendingMatchesThread) {
    messagesEl.appendChild(
      el("div", { className: "chat-empty" }, [
        el("h3", { className: "chat-empty-title", text: "Thread created" }),
        el("p", {
          className: "chat-empty-sub",
          text: "Send a message or click one of the starter prompt chips below.",
        }),
      ]),
    );
    return;
  }

  for (const msg of messages) {
    const isUser = msg.role === "user";
    const row = el("div", { className: `msg-row ${isUser ? "msg-user" : "msg-assistant"}` });
    const statusSuffix = !isUser && msg.status && msg.status !== "completed" ? ` · ${msg.status}` : "";
    row.appendChild(el("span", { className: "msg-role", text: `${isUser ? "You" : modelLabel}${statusSuffix}` }));

    if (!isUser && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const stack = el("div", { className: "tool-calls-stack" });
      for (const tc of msg.toolCalls) {
        stack.appendChild(renderToolCallCard(tc));
      }
      row.appendChild(stack);
    }

    if (msg.content || msg.status === "running" || isUser) {
      const bubble = el("div", { className: "msg-bubble" });
      if (!isUser && msg.status === "running" && !msg.content) {
        bubble.appendChild(renderRunningStatusNode(providerName, modelLabel));
      } else {
        bubble.appendChild(document.createTextNode(msg.content || ""));
        if (!isUser && msg.status === "running") {
          bubble.appendChild(el("span", { className: "streaming-cursor", "aria-hidden": "true" }));
        }
      }
      row.appendChild(bubble);
    }

    messagesEl.appendChild(row);
  }

  if (pendingMatchesThread && !runningMsg) {
    const lastMsg = messages[messages.length - 1];
    const userAlreadyRendered = lastMsg && lastMsg.role === "user" && lastMsg.content === pending.content;
    if (!userAlreadyRendered) {
      messagesEl.appendChild(
        el("div", { className: "msg-row msg-user" }, [
          el("span", { className: "msg-role", text: "You" }),
          el("div", { className: "msg-bubble", text: pending.content }),
        ]),
      );
    }
    messagesEl.appendChild(
      el("div", { className: "msg-row msg-assistant" }, [
        el("span", { className: "msg-role", text: `${pending.modelLabel} · running` }),
        el("div", { className: "msg-bubble" }, [renderRunningStatusNode(pending.providerName, pending.modelLabel)]),
      ]),
    );
  }

  if (wasNearBottom || pendingMatchesThread) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function renderStarterChips() {
  const container = $("starter-chips");
  clear(container);
  for (const prompt of STARTER_PROMPTS) {
    const btn = el("button", { type: "button", className: "prompt-chip", text: prompt });
    btn.addEventListener("click", () => handleStarterPrompt(prompt));
    container.appendChild(btn);
  }
}

/* ==========================================================================
   Redacted Protocol Inspector Drawer
   ========================================================================== */

function matchesWireFilter(frame, filter) {
  if (filter === "all") return true;
  const m = String(frame.method || "");
  if (filter === "auth") {
    return (
      m.startsWith("well_known") ||
      m.startsWith("pair.") ||
      m.startsWith("auth.") ||
      m.startsWith("ws.")
    );
  }
  if (filter === "tools") {
    return m.includes("tool");
  }
  if (filter === "turns") {
    return m.startsWith("thread.") || m.startsWith("turn.");
  }
  return true;
}

function renderWireInspector() {
  $("wire-count-pill").textContent = String(state.wireLog.length);
  const mobileWireCount = $("wire-count-pill-mobile");
  if (mobileWireCount) mobileWireCount.textContent = String(state.wireLog.length);

  const list = $("wire-frames");
  clear(list);

  const filtered = state.wireLog.filter((f) => matchesWireFilter(f, state.wireFilter));
  if (!filtered.length) {
    list.appendChild(
      el("p", {
        className: "empty-note",
        text: "No wire frames captured for this filter yet. Pair a bridge or send a turn to watch live redacted JSON-RPC frames.",
      }),
    );
    return;
  }

  // Show newest first for immediate inspection.
  for (let i = filtered.length - 1; i >= 0; i--) {
    const f = filtered[i];
    const isInbound = f.direction === "bridge->consumer";
    const card = el("div", { className: "wire-frame-card" }, [
      el("div", { className: "wire-frame-head" }, [
        el("span", {
          className: `wire-dir ${isInbound ? "wire-dir-in" : "wire-dir-out"}`,
          text: isInbound ? "BRIDGE → CONSUMER" : "CONSUMER → BRIDGE",
        }),
        el("span", { className: "wire-method", text: f.method || "frame" }),
        el("span", { className: "wire-ts", text: formatTime(f.ts) }),
      ]),
      el("pre", { className: "wire-json", text: safeJsonStringify(f.summary || {}) }),
    ]);
    list.appendChild(card);
  }
}

function setWireDrawerOpen(open) {
  state.wireDrawerOpen = open;
  const drawer = $("wire-drawer");
  const backdrop = $("wire-backdrop");
  const toggleBtn = $("btn-wire-toggle");
  drawer.inert = !open;
  drawer.classList.toggle("open", open);
  drawer.setAttribute("aria-hidden", String(!open));
  if (open) $("btn-wire-close").focus();
  else (toggleBtn.offsetWidth ? toggleBtn : $("topbar-more-menu").querySelector("summary")).focus();
  backdrop.classList.toggle("hidden", !open);
  toggleBtn.setAttribute("aria-expanded", String(open));
}

/* ==========================================================================
   User Actions
   ========================================================================== */

function showPairFeedback(message, isError = false) {
  const fb = $("pair-feedback");
  fb.textContent = message;
  fb.classList.remove("hidden", "ok", "err");
  fb.classList.add(isError ? "err" : "ok");
}

async function handleApprovePairing(ev) {
  ev.preventDefault();
  const codeInput = $("input-user-code");
  const userCode = codeInput.value.trim().toUpperCase();
  if (!userCode) {
    showPairFeedback("Enter the 6-character pairing code displayed in your terminal.", true);
    return;
  }
  try {
    const res = await apiJson("./api/pair/approve", {
      method: "POST",
      body: JSON.stringify({ userCode }),
    });
    codeInput.value = "";
    showPairFeedback(`Approved "${res.connection.bridgeName}". Confirm in your terminal, then run \`aslan --web\`.`);
  } catch (err) {
    showPairFeedback(err.message, true);
  }
}

async function handleDenyPairing() {
  const codeInput = $("input-user-code");
  const userCode = codeInput.value.trim().toUpperCase();
  if (!userCode) {
    showPairFeedback("Enter the pairing code you want to deny.", true);
    return;
  }
  try {
    await apiJson("./api/pair/deny", {
      method: "POST",
      body: JSON.stringify({ userCode }),
    });
    codeInput.value = "";
    showPairFeedback("Pairing request denied.");
  } catch (err) {
    showPairFeedback(err.message, true);
  }
}

async function handleRevokeConnection(connectionId) {
  try {
    await apiJson(`./api/connections/${encodeURIComponent(connectionId)}/revoke`, { method: "POST" });
  } catch (err) {
    showPairFeedback(err.message, true);
  }
}

async function handleClearOfflineConnections() {
  const offline = activeConnections().filter((c) => !c.online);
  if (!offline.length || state.clearingOffline) return;
  state.clearingOffline = true;
  renderTopbarAndConnectStrip();
  try {
    await Promise.all(
      offline.map((c) =>
        apiJson(`./api/connections/${encodeURIComponent(c.connectionId)}/revoke`, { method: "POST" }).catch(() => null),
      ),
    );
  } finally {
    state.clearingOffline = false;
    renderTopbarAndConnectStrip();
    renderBridgeAndModelSelectors();
  }
}

async function handleResetPage() {
  try {
    const res = await apiJson("./api/page/reset", { method: "POST" });
    if (res.page) {
      state.page = res.page;
      renderPage(true);
    }
  } catch (err) {
    console.error("Failed to reset page:", err);
  }
}

async function createThreadForSelected() {
  const { conn, provider, model } = getSelectedProviderAndModel();
  if (!conn || !conn.online) {
    throw new Error("Connect and start your local bridge (`aslan --web`) first.");
  }
  if (!provider || !model) {
    throw new Error("No allowlisted model available on the selected bridge.");
  }
  const res = await apiJson("./api/threads", {
    method: "POST",
    body: JSON.stringify({
      connectionId: conn.connectionId,
      providerId: provider.id,
      model: model.id,
      title: `${provider.displayName || provider.id} · ${model.label || model.id}`,
    }),
  });
  upsertThread(res.thread);
  state.activeThreadId = res.thread.threadId;
  renderThreadsList();
  renderChat();
  return res.thread;
}

async function sendPromptText(content) {
  const trimmed = content.trim();
  if (!trimmed || state.sending) return;

  // Never scroll up if ANY bridge is online: auto-switch if the selected bridge went offline.
  let { conn, provider, model } = getSelectedProviderAndModel();
  if (!conn || !conn.online) {
    const fallbackOnline = activeConnections().find((c) => c.online);
    if (fallbackOnline) {
      state.selectedConnectionId = fallbackOnline.connectionId;
      renderBridgeAndModelSelectors();
      ({ conn, provider, model } = getSelectedProviderAndModel());
    }
  }

  if (!conn || !conn.online) {
    $("chat-input").value = trimmed;
    $("composer-hint").textContent = "Bridge offline — connect your local bridge below first.";
    $("connect-section").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  if (!provider || !model) {
    $("composer-hint").textContent = "Select an allowlisted model before sending.";
    return;
  }

  const providerName = provider.displayName || provider.id;
  const modelLabel = model.label || model.id;

  state.sending = true;
  $("btn-send").disabled = true;
  $("chat-input").value = "";
  $("composer-hint").textContent = `Running on ${providerName} / ${modelLabel}...`;

  let thread = getActiveThread();
  const needsNewThread =
    !thread ||
    thread.connectionId !== conn.connectionId ||
    thread.providerId !== provider.id ||
    thread.model !== model.id;

  state.pendingTurn = {
    content: trimmed,
    providerName,
    modelLabel,
    threadId: needsNewThread ? null : thread.threadId,
  };
  renderChat();

  try {
    if (needsNewThread) {
      thread = await createThreadForSelected();
      if (state.pendingTurn) {
        state.pendingTurn.threadId = thread.threadId;
        renderChat();
      }
    }
    const res = await apiJson(`./api/threads/${encodeURIComponent(thread.threadId)}/turns`, {
      method: "POST",
      body: JSON.stringify({
        connectionId: thread.connectionId,
        content: trimmed,
      }),
    });
    if (res.thread) upsertThread(res.thread);
    state.pendingTurn = null;
    renderThreadsList();
    renderChat();
    $("composer-hint").textContent = "Enter to send · Shift+Enter for newline";
  } catch (err) {
    state.pendingTurn = null;
    renderChat();
    $("composer-hint").textContent = `Error: ${err.message}`;
  } finally {
    state.sending = false;
    state.pendingTurn = null;
    $("btn-send").disabled = false;
  }
}

async function handleStarterPrompt(prompt) {
  const { conn } = getSelectedProviderAndModel();
  if (conn && conn.online) {
    await sendPromptText(prompt);
  } else {
    $("chat-input").value = prompt;
    $("chat-input").focus();
    $("composer-hint").textContent = "Prompt loaded — connect a local bridge below, then press Send.";
  }
}

async function handleCancelTurn() {
  const thread = getActiveThread();
  const turnId = $("btn-cancel-turn").dataset.turnId;
  if (!thread || !turnId) return;
  try {
    await apiJson(`./api/threads/${encodeURIComponent(thread.threadId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ connectionId: thread.connectionId, turnId }),
    });
  } catch (err) {
    $("composer-hint").textContent = `Cancel failed: ${err.message}`;
  }
}

async function handleSyncThread() {
  const thread = getActiveThread();
  if (!thread) return;
  try {
    const res = await apiJson(`./api/threads/${encodeURIComponent(thread.threadId)}/sync`, {
      method: "POST",
      body: JSON.stringify({ connectionId: thread.connectionId }),
    });
    if (res.thread) upsertThread(res.thread);
    renderThreadsList();
    renderChat();
  } catch (err) {
    $("composer-hint").textContent = `Sync failed: ${err.message}`;
  }
}

function upsertThread(thread) {
  const idx = state.threads.findIndex((t) => t.threadId === thread.threadId);
  if (idx >= 0) state.threads[idx] = thread;
  else state.threads.unshift(thread);
  state.threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* ==========================================================================
   SSE Live Event Stream & Bootstrap
   ========================================================================== */

function connectEvents() {
  const es = new EventSource("./api/events");

  es.addEventListener("page.updated", (ev) => {
    const data = JSON.parse(ev.data);
    if (data.page) {
      state.page = data.page;
      renderPage(true);
    }
  });

  es.addEventListener("connections.updated", (ev) => {
    const data = JSON.parse(ev.data);
    if (Array.isArray(data.connections)) {
      state.connections = data.connections;
      renderTopbarAndConnectStrip();
      renderBridgeAndModelSelectors();
      renderChat();
    }
  });

  es.addEventListener("pairing.updated", (ev) => {
    const data = JSON.parse(ev.data);
    if (Array.isArray(data.pairings)) {
      state.pendingPairings = data.pairings;
      renderTopbarAndConnectStrip();
    }
  });

  es.addEventListener("thread.updated", (ev) => {
    const data = JSON.parse(ev.data);
    if (data.thread) {
      upsertThread(data.thread);
      if (!state.activeThreadId) state.activeThreadId = data.thread.threadId;
      renderThreadsList();
      renderChat();
    }
  });

  es.addEventListener("wire.frame", (ev) => {
    const data = JSON.parse(ev.data);
    if (data.frame) {
      state.wireLog.push(data.frame);
      if (state.wireLog.length > 150) {
        state.wireLog.splice(0, state.wireLog.length - 150);
      }
      renderWireInspector();
    }
  });
}

function wireUpInspector(reset) {
  $("btn-reset-page").addEventListener("click", reset);
  const mobileResetBtn = $("btn-reset-page-mobile");
  if (mobileResetBtn) {
    mobileResetBtn.addEventListener("click", () => {
      const menu = $("topbar-more-menu");
      if (menu) menu.open = false;
      reset();
    });
  }

  $("btn-wire-toggle").addEventListener("click", () => setWireDrawerOpen(!state.wireDrawerOpen));
  const mobileWireBtn = $("btn-wire-toggle-mobile");
  if (mobileWireBtn) {
    mobileWireBtn.addEventListener("click", () => {
      const menu = $("topbar-more-menu");
      if (menu) menu.open = false;
      setWireDrawerOpen(!state.wireDrawerOpen);
    });
  }
  $("btn-wire-close").addEventListener("click", () => setWireDrawerOpen(false));
  $("wire-backdrop").addEventListener("click", () => setWireDrawerOpen(false));

  document.addEventListener("mousedown", (ev) => {
    const moreMenu = $("topbar-more-menu");
    if (moreMenu && moreMenu.open && !moreMenu.contains(ev.target)) {
      moreMenu.open = false;
    }
    if (!state.pickerOpen) return;
    const picker = $("model-picker");
    if (picker && !picker.contains(ev.target)) {
      closeModelPicker(false);
    }
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      const moreMenu = $("topbar-more-menu");
      if (moreMenu && moreMenu.open) {
        moreMenu.open = false;
      }
      if (state.pickerOpen) {
        ev.preventDefault();
        closeModelPicker(true);
        return;
      }
      if (state.wireDrawerOpen) {
        setWireDrawerOpen(false);
        return;
      }
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      const activeEl = document.activeElement;
      const isTypingElsewhere =
        activeEl &&
        (activeEl.id === "chat-input" ||
          activeEl.id === "input-user-code" ||
          activeEl.isContentEditable);
      if (!isTypingElsewhere) {
        ev.preventDefault();
        if (state.pickerOpen) closeModelPicker(true);
        else openModelPicker();
      }
    }
  });

  $("wire-filters").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-filter]");
    if (!btn) return;
    state.wireFilter = btn.dataset.filter || "all";
    $("wire-filters")
      .querySelectorAll(".filter-chip")
      .forEach((chip) => chip.classList.toggle("active", chip === btn));
    renderWireInspector();
  });

  $("btn-wire-clear").addEventListener("click", () => {
    state.wireLog = [];
    renderWireInspector();
  });
}

function focusPairing() {
  const input = $("input-user-code");
  input.focus({ preventScroll: true });
  input.scrollIntoView({ block: "center" });
}

function wireUpLiveUi() {
  const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  const kbdHint = $("picker-kbd-hint");
  if (kbdHint) kbdHint.textContent = isMac ? "⌘K" : "Ctrl+K";

  // Model combobox interactions
  $("model-picker-trigger").addEventListener("click", () => {
    if (state.pickerOpen) closeModelPicker(false);
    else openModelPicker();
  });

  $("model-picker-search").addEventListener("input", (ev) => {
    state.pickerQuery = ev.target.value;
    state.pickerHighlightIndex = 0;
    const conn = getSelectedConnection();
    renderModelPickerDropdown(conn, getAvailableModelOptions(conn));
  });

  $("model-picker-search").addEventListener("keydown", (ev) => {
    const visible = state.pickerVisibleOptions;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (visible.length) {
        state.pickerHighlightIndex = (state.pickerHighlightIndex + 1) % visible.length;
        updatePickerHighlightDom(true);
      }
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (visible.length) {
        state.pickerHighlightIndex = (state.pickerHighlightIndex - 1 + visible.length) % visible.length;
        updatePickerHighlightDom(true);
      }
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      const target = visible[state.pickerHighlightIndex];
      if (target) selectModelKey(target.key);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeModelPicker(true);
    }
  });

  $("model-picker-clear").addEventListener("click", () => {
    state.pickerQuery = "";
    state.pickerHighlightIndex = 0;
    const searchInput = $("model-picker-search");
    searchInput.value = "";
    const conn = getSelectedConnection();
    renderModelPickerDropdown(conn, getAvailableModelOptions(conn));
    searchInput.focus();
  });

  $("btn-connect-nav").addEventListener("click", () => {
    focusPairing();
  });

  const clearOfflineBtn = $("btn-clear-offline");
  if (clearOfflineBtn) {
    clearOfflineBtn.addEventListener("click", handleClearOfflineConnections);
  }

  $("pair-approve-form").addEventListener("submit", handleApprovePairing);
  $("btn-pair-deny").addEventListener("click", handleDenyPairing);

  $("select-connection").addEventListener("change", (ev) => {
    state.selectedConnectionId = ev.target.value;
    state.pickerProviderFilter = "all";
    renderBridgeAndModelSelectors();
    renderChat();
  });

  $("btn-new-thread").addEventListener("click", async () => {
    try {
      await createThreadForSelected();
    } catch (err) {
      $("composer-hint").textContent = err.message;
    }
  });

  $("btn-sync-thread").addEventListener("click", handleSyncThread);
  $("btn-cancel-turn").addEventListener("click", handleCancelTurn);

  $("chat-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    sendPromptText($("chat-input").value);
  });

  $("chat-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      sendPromptText($("chat-input").value);
    }
  });
}

async function bootstrap() {
  for (const button of document.querySelectorAll("[data-copy-target]")) {
    button.onclick = async () => {
      const command = $(button.dataset.copyTarget);
      try {
        await navigator.clipboard.writeText(command.textContent);
        button.textContent = "Copied";
      } catch {
        window.getSelection().selectAllChildren(command);
        button.textContent = "Selected";
      }
      setTimeout(() => { button.textContent = "Copy"; }, 1800);
    };
  }
  renderStarterChips();
  wireUpInspector(handleResetPage);
  wireUpLiveUi();

  const initial = await apiJson("./api/state");
  if (!initial.page) throw new Error("Missing page state");
  state.origin = initial.origin || window.location.origin;
  state.connectionTtlMs = initial.connectionTtlMs ?? null;
  state.maxSessionTtlSeconds = initial.maxSessionTtlSeconds ?? null;
  state.page = initial.page;
  state.connections = initial.connections || [];
  state.pendingPairings = initial.pendingPairings || [];
  state.threads = initial.threads || [];
  state.wireLog = initial.wireLog || [];
  state.tools = initial.tools || [];

  renderPage(false);
  renderTopbarAndConnectStrip();
  renderBridgeAndModelSelectors();
  renderToolsList();
  renderThreadsList();
  renderChat();
  renderWireInspector();

  connectEvents();

  if (window.location.pathname.endsWith("/pair")) {
    focusPairing();
  }
}

bootstrap().catch(() => {
  $("startup-error").classList.remove("hidden");
});
