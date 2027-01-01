/**
 * Built-in Aslan browser recipes for Slack, WhatsApp Web, and Google Meet.
 *
 * Pure ES module with zero side effects. Each recipe produces a narrow,
 * read-only USER_SCRIPT that watches only visible content in the explicitly
 * activated tab, deduplicates triggers via `aslan.buffer`, stops immediately
 * without reload, never accesses microphone/audio, and drafts replies in Aslan
 * only (never auto-sending externally).
 */

export const BUILTIN_SCRIPT_ID_PREFIX = "builtin_";

const MAX_TEXT_CHARS = 500;
const MAX_LABEL_CHARS = 120;
const MAX_SEEN_KEYS = 500;
const BUFFER_CAP = 200;
const MEET_SETTLE_MS = 1400;

/**
 * Shared read-only prologue embedded in each built-in USER_SCRIPT.
 * Handles idempotent cleanup/stop registration, background tab-activation check,
 * visibility/input filtering, text normalization, and sessionStorage-backed dedupe.
 *
 * @param {string} bodyLines
 * @returns {string}
 */
function wrapRecipeCode(bodyLines) {
  return [
    'const MAX_TEXT = ' + MAX_TEXT_CHARS + ';',
    'const MAX_LABEL = ' + MAX_LABEL_CHARS + ';',
    'const MAX_SEEN = ' + MAX_SEEN_KEYS + ';',
    'const BUFFER_CAP = ' + BUFFER_CAP + ';',
    'const stops = globalThis.__aslanRecipeStops || (globalThis.__aslanRecipeStops = Object.create(null));',
    'if (typeof stops[aslan.scriptId] === "function") {',
    '  try { stops[aslan.scriptId](); } catch {}',
    '  delete stops[aslan.scriptId];',
    '}',
    'let stopped = false;',
    'let observer = null;',
    'const timers = new Set();',
    'const schedule = (fn, ms) => {',
    '  const id = setTimeout(() => {',
    '    timers.delete(id);',
    '    if (!stopped) fn();',
    '  }, ms);',
    '  timers.add(id);',
    '  return id;',
    '};',
    'const cancelTimer = (id) => {',
    '  if (id !== null && id !== undefined) {',
    '    timers.delete(id);',
    '    try { clearTimeout(id); } catch {}',
    '  }',
    '};',
    'const stop = () => {',
    '  stopped = true;',
    '  if (observer) { try { observer.disconnect(); } catch {} observer = null; }',
    '  for (const id of Array.from(timers)) { try { clearTimeout(id); } catch {} }',
    '  timers.clear();',
    '};',
    'stops[aslan.scriptId] = stop;',
    'const normalizeText = (raw) => String(raw || "").replace(/\\s+/g, " ").trim();',
    'const clip = (raw, limit) => {',
    '  const s = normalizeText(raw);',
    '  if (s.length <= limit) return s;',
    '  return s.slice(0, Math.max(1, limit - 3)).trimEnd() + "...";',
    '};',
    'const isHiddenOrInput = (node) => {',
    '  let cur = node;',
    '  while (cur && cur.nodeType === 1) {',
    '    const tag = String(cur.tagName || "").toUpperCase();',
    '    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SCRIPT" || tag === "STYLE") return true;',
    '    if (cur.hidden) return true;',
    '    if (cur.getAttribute && (cur.getAttribute("aria-hidden") === "true" || cur.getAttribute("contenteditable") === "true" || cur.getAttribute("role") === "textbox")) return true;',
    '    if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return true;',
    '    if (typeof getComputedStyle === "function") {',
    '      try {',
    '        const cs = getComputedStyle(cur);',
    '        if (cs && (cs.display === "none" || cs.visibility === "hidden")) return true;',
    '      } catch {}',
    '    }',
    '    cur = cur.parentElement;',
    '  }',
    '  return false;',
    '};',
    'const seenKeys = new Set();',
    'for (const entry of aslan.buffer.get(BUFFER_CAP)) {',
    '  if (entry && typeof entry.k === "string" && entry.k) seenKeys.add(entry.k);',
    '}',
    'const rememberKey = (key, persist) => {',
    '  if (!key || seenKeys.has(key)) return false;',
    '  seenKeys.add(key);',
    '  if (seenKeys.size > MAX_SEEN) {',
    '    const oldest = seenKeys.values().next().value;',
    '    if (oldest !== undefined) seenKeys.delete(oldest);',
    '  }',
    '  if (persist) aslan.buffer.push({ k: key, at: Date.now() }, BUFFER_CAP);',
    '  return true;',
    '};',
    'const checkTabActive = () => {',
    '  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {',
    '    try {',
    '      return Promise.resolve(chrome.runtime.sendMessage({ __aslan: true, kind: "recipe:check", scriptId: aslan.scriptId }))',
    '        .then((res) => Boolean(res && res.ok !== false && res.active !== false), () => false);',
    '    } catch { return Promise.resolve(false); }',
    '  }',
    '  return Promise.resolve(true);',
    '};',
    'checkTabActive().then((active) => {',
    '  if (!active || stopped) { stop(); return; }',
    bodyLines,
    '});',
  ].join("\n");
}

function buildSlackRecipeCode() {
  return wrapRecipeCode(
    [
      '  const MENTION_RE = /(?:^|[\\s([{"\'.,:;!?<>])@aslan(?=$|[\\s)\\]}"\',:;!?<>]|\\.(?:$|[\\s)\\]}"\',:;!?<>]))/i;',
      '  const EXCLUDED_SELECTOR = \'[data-qa="channel_sidebar"], .p-channel_sidebar, [role="navigation"], [data-qa="message_input"], .c-texty_input\';',
      '  const isExcluded = (el) => Boolean(el && el.closest && el.closest(EXCLUDED_SELECTOR));',
      '  const getChannel = () => {',
      '    const header = document.querySelector(\'[data-qa="channel_name"], [data-qa="view_header_title"], [data-qa="im_name"], .p-view_header__channel_title\');',
      '    if (header && !isHiddenOrInput(header)) {',
      '      const label = clip(header.textContent, MAX_LABEL);',
      '      if (label) return label;',
      '    }',
      '    return clip(String(document.title || "").replace(/^\\*?\\s*(?:\\(\\d+\\)\\s*)?/, "").replace(/\\s*[|\\-\\u2013\\u2014]\\s*Slack\\s*$/i, ""), MAX_LABEL);',
      '  };',
      '  const collectItems = () => {',
      '    const raw = Array.from(document.querySelectorAll(\'[data-qa="message_container"], [data-qa="virtual-list-item"]\'));',
      '    const chosen = [];',
      '    for (const node of raw) {',
      '      if (isExcluded(node) || isHiddenOrInput(node)) continue;',
      '      if (node.getAttribute && node.getAttribute("data-qa") === "virtual-list-item" && node.querySelector(\'[data-qa="message_container"]\')) continue;',
      '      chosen.push(node);',
      '    }',
      '    if (chosen.length > 0) return chosen;',
      '    return Array.from(document.querySelectorAll(".c-message_kit__background, .c-message_kit__gutter")).filter((n) => !isExcluded(n) && !isHiddenOrInput(n));',
      '  };',
      '  const extractText = (node) => {',
      '    const primary = node.querySelector(\'[data-qa="message-text"], .c-message_kit__blocks, .c-message__body\');',
      '    if (primary && !isHiddenOrInput(primary)) return clip(primary.textContent, MAX_TEXT);',
      '    const sections = Array.from(node.querySelectorAll(".p-rich_text_section")).filter((s) => !isHiddenOrInput(s));',
      '    if (sections.length > 0) return clip(sections.map((s) => s.textContent).join(" "), MAX_TEXT);',
      '    return "";',
      '  };',
      '  const extractMessage = (node, fallbackSender) => {',
      '    const text = extractText(node);',
      '    if (!text) return null;',
      '    const senderEl = node.querySelector(\'[data-qa="message_sender_name"], .c-message__sender_button, .c-message__sender\');',
      '    const sender = senderEl && !isHiddenOrInput(senderEl) ? clip(senderEl.textContent, MAX_LABEL) : fallbackSender;',
      '    const itemKey = (node.getAttribute && node.getAttribute("data-item-key")) || (node.closest && node.closest("[data-item-key]") && node.closest("[data-item-key]").getAttribute("data-item-key")) || "";',
      '    const tsNode = node.querySelector("[data-ts]");',
      '    const tsAttr = (node.getAttribute && node.getAttribute("data-ts")) || (tsNode && tsNode.getAttribute("data-ts")) || "";',
      '    const tsLabelEl = node.querySelector(\'a.c-timestamp, [data-qa="timestamp"], time\');',
      '    const timestamp = clip(tsAttr || (tsLabelEl ? tsLabelEl.textContent : ""), 60);',
      '    return { msgId: normalizeText(itemKey || tsAttr), sender, text, timestamp };',
      '  };',
      '  let lastContextKey = "";',
      '  let seedUntil = 0;',
      '  const scan = (seedOnly) => {',
      '    if (stopped) return;',
      '    const channel = getChannel();',
      '    const path = typeof location !== "undefined" ? String(location.pathname || "") : "";',
      '    const ctxKey = path + "|" + channel;',
      '    if (lastContextKey && ctxKey !== lastContextKey) {',
      '      seedUntil = Date.now() + 600;',
      '    }',
      '    lastContextKey = ctxKey;',
      '    const isSeeding = Boolean(seedOnly) || Date.now() < seedUntil;',
      '    let lastSender = "";',
      '    for (const node of collectItems()) {',
      '      const item = extractMessage(node, lastSender);',
      '      if (!item) continue;',
      '      if (item.sender) lastSender = item.sender;',
      '      const key = item.msgId ? "id:" + item.msgId : "txt:" + channel.toLowerCase() + "|" + item.sender.toLowerCase() + "|" + item.text.toLowerCase();',
      '      if (isSeeding) {',
      '        rememberKey(key, false);',
      '        continue;',
      '      }',
      '      if (MENTION_RE.test(item.text) && rememberKey(key, true)) {',
      '        aslan.notify("slack_mention", {',
      '          recipe: "slack_mentions",',
      '          source: "slack",',
      '          channel,',
      '          sender: item.sender,',
      '          text: item.text,',
      '          timestamp: item.timestamp,',
      '          instruction: "Draft a concise reply in Aslan only. Do not auto-send anything to Slack.",',
      '        });',
      '      }',
      '    }',
      '  };',
      '  scan(true);',
      '  let pendingScan = null;',
      '  const root = document.body || document.documentElement;',
      '  if (root && typeof MutationObserver === "function") {',
      '    observer = new MutationObserver(() => {',
      '      if (stopped || pendingScan !== null) return;',
      '      pendingScan = schedule(() => { pendingScan = null; scan(false); }, 50);',
      '    });',
      '    observer.observe(root, { childList: true, subtree: true, characterData: true });',
      '  }',
    ].join("\n"),
  );
}

function buildWhatsAppRecipeCode() {
  return wrapRecipeCode(
    [
      '  const MENTION_RE = /(?:^|[\\s([{"\'.,:;!?<>])@aslan(?=$|[\\s)\\]}"\',:;!?<>]|\\.(?:$|[\\s)\\]}"\',:;!?<>]))/i;',
      '  const EXCLUDED_SELECTOR = \'#pane-side, [aria-label="Chat list"], footer, [data-testid="conversation-compose-box-input"], [data-testid="quoted-message"]\';',
      '  const PRE_PLAIN_RE = /^\\[([^\\]]+)\\]\\s*(.*?):\\s*$/;',
      '  const isExcluded = (el) => Boolean(el && el.closest && el.closest(EXCLUDED_SELECTOR));',
      '  const getMainPane = () => document.querySelector("#main") || document.querySelector(\'[data-testid="conversation-panel-wrapper"]\') || document.querySelector(\'[data-testid="conversation-panel-messages"]\');',
      '  const getChatName = (main) => {',
      '    if (main) {',
      '      const header = main.querySelector(\'header [data-testid="conversation-info-header-chat-title"], header span[title], header [dir="auto"]\');',
      '      if (header && !isHiddenOrInput(header)) {',
      '        const label = clip((header.getAttribute && header.getAttribute("title")) || header.textContent, MAX_LABEL);',
      '        if (label) return label;',
      '      }',
      '    }',
      '    return clip(String(document.title || "").replace(/^\\(\\d+\\)\\s*/, "").replace(/\\s*[|\\-\\u2013\\u2014]\\s*WhatsApp\\s*$/i, ""), MAX_LABEL);',
      '  };',
      '  const collectItems = (main) => {',
      '    const raw = Array.from(main.querySelectorAll(\'[data-id], .message-in, .message-out, [data-testid="msg-container"]\'));',
      '    const kept = [];',
      '    for (const node of raw) {',
      '      if (isExcluded(node) || isHiddenOrInput(node)) continue;',
      '      let nested = false;',
      '      for (const existing of kept) {',
      '        if (existing.contains && existing.contains(node)) { nested = true; break; }',
      '      }',
      '      if (!nested) kept.push(node);',
      '    }',
      '    return kept;',
      '  };',
      '  const extractText = (node) => {',
      '    const candidates = Array.from(node.querySelectorAll(\'[data-testid="msg-text"], .selectable-text.copyable-text, .copyable-text span.selectable-text\'))',
      '      .filter((el) => !isExcluded(el) && !isHiddenOrInput(el));',
      '    const leaves = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains && el.contains(other)));',
      '    if (leaves.length > 0) return clip(leaves.map((el) => el.textContent).join(" "), MAX_TEXT);',
      '    const fallback = Array.from(node.querySelectorAll(".copyable-text")).filter((el) => !isExcluded(el) && !isHiddenOrInput(el));',
      '    if (fallback.length > 0) return clip(fallback.map((el) => el.textContent).join(" "), MAX_TEXT);',
      '    return "";',
      '  };',
      '  const extractMessage = (node, chatName) => {',
      '    const text = extractText(node);',
      '    if (!text) return null;',
      '    const dataId = (node.getAttribute && node.getAttribute("data-id")) || (node.closest && node.closest("[data-id]") && node.closest("[data-id]").getAttribute("data-id")) || "";',
      '    const preEls = Array.from(node.querySelectorAll("[data-pre-plain-text]")).filter((el) => !isExcluded(el));',
      '    const preEl = (node.getAttribute && node.getAttribute("data-pre-plain-text") && !isExcluded(node)) ? node : (preEls[0] || null);',
      '    const preRaw = preEl && preEl.getAttribute ? String(preEl.getAttribute("data-pre-plain-text") || "").trim() : "";',
      '    let sender = "";',
      '    let timestamp = "";',
      '    const parsed = PRE_PLAIN_RE.exec(preRaw);',
      '    if (parsed) {',
      '      timestamp = clip(parsed[1], 60);',
      '      sender = clip(parsed[2], MAX_LABEL);',
      '    }',
      '    if (!sender) {',
      '      const authorEl = node.querySelector(\'[data-testid="author"]\');',
      '      if (authorEl && !isHiddenOrInput(authorEl)) sender = clip(authorEl.textContent, MAX_LABEL);',
      '      else if (dataId.startsWith("true_")) sender = "You";',
      '      else sender = chatName;',
      '    }',
      '    if (!timestamp) {',
      '      const metaEl = node.querySelector(\'[data-testid="msg-meta"]\');',
      '      if (metaEl && !isHiddenOrInput(metaEl)) timestamp = clip(metaEl.textContent, 60);',
      '    }',
      '    return { msgId: normalizeText(dataId), sender, text, timestamp };',
      '  };',
      '  let lastChatKey = "";',
      '  let seedUntil = 0;',
      '  const scan = (seedOnly) => {',
      '    if (stopped) return;',
      '    const main = getMainPane();',
      '    if (!main) return;',
      '    const chat = getChatName(main);',
      '    if (lastChatKey && chat && chat !== lastChatKey) {',
      '      seedUntil = Date.now() + 600;',
      '    }',
      '    if (chat) lastChatKey = chat;',
      '    const isSeeding = Boolean(seedOnly) || Date.now() < seedUntil;',
      '    for (const node of collectItems(main)) {',
      '      const item = extractMessage(node, chat);',
      '      if (!item) continue;',
      '      const key = item.msgId ? "id:" + item.msgId : "txt:" + chat.toLowerCase() + "|" + item.sender.toLowerCase() + "|" + item.timestamp.toLowerCase() + "|" + item.text.toLowerCase();',
      '      if (isSeeding) {',
      '        rememberKey(key, false);',
      '        continue;',
      '      }',
      '      if (MENTION_RE.test(item.text) && rememberKey(key, true)) {',
      '        aslan.notify("whatsapp_mention", {',
      '          recipe: "whatsapp_mentions",',
      '          source: "whatsapp",',
      '          chat,',
      '          sender: item.sender,',
      '          text: item.text,',
      '          timestamp: item.timestamp,',
      '          instruction: "Draft a concise reply in Aslan only. Do not auto-send anything to WhatsApp.",',
      '        });',
      '      }',
      '    }',
      '  };',
      '  scan(true);',
      '  let pendingScan = null;',
      '  const root = document.body || document.documentElement;',
      '  if (root && typeof MutationObserver === "function") {',
      '    observer = new MutationObserver(() => {',
      '      if (stopped || pendingScan !== null) return;',
      '      pendingScan = schedule(() => { pendingScan = null; scan(false); }, 50);',
      '    });',
      '    observer.observe(root, { childList: true, subtree: true, characterData: true });',
      '  }',
    ].join("\n"),
  );
}

function buildMeetCaptionsRecipeCode() {
  return wrapRecipeCode(
    [
      '  const MENTION_RE = /(?:^|[\\s([{"\'.,:;!?<>])@?aslan(?=$|[\\s)\\]}"\',:;!?<>]|\\.(?:$|[\\s)\\]}"\',:;!?<>]))/i;',
      '  const MENTION_GLOBAL_RE = /(?:^|[\\s([{"\'.,:;!?<>])@?aslan(?=$|[\\s)\\]}"\',:;!?<>]|\\.(?:$|[\\s)\\]}"\',:;!?<>]))/gi;',
      '  const SETTLE_MS = ' + MEET_SETTLE_MS + ';',
      '  const RECENT_WINDOW_MS = 60000;',
      '  const EXCLUDED_SELECTOR = \'[aria-label*="chat" i], [data-panel-id="2"]\';',
      '  const isExcluded = (el) => Boolean(el && el.closest && el.closest(EXCLUDED_SELECTOR));',
      '  const getMeetingTitle = () => {',
      '    const node = document.querySelector("[data-meeting-title], [data-call-title]");',
      '    const raw = (node && ((node.getAttribute && (node.getAttribute("data-meeting-title") || node.getAttribute("data-call-title"))) || node.textContent)) || document.title || "";',
      '    return clip(raw, MAX_LABEL);',
      '  };',
      '  const getCaptionRegions = () => {',
      '    const raw = Array.from(document.querySelectorAll(\'[role="region"][aria-label*="caption" i], [aria-live][aria-label*="caption" i], .a4cQT, [data-is-persistent-caption="true"]\'));',
      '    const kept = [];',
      '    for (const el of raw) {',
      '      if (isExcluded(el) || isHiddenOrInput(el)) continue;',
      '      let nested = false;',
      '      for (const existing of kept) {',
      '        if (existing.contains && existing.contains(el)) { nested = true; break; }',
      '      }',
      '      if (!nested) kept.push(el);',
      '    }',
      '    return kept;',
      '  };',
      '  const extractBlocks = (region) => {',
      '    const blocks = Array.from(region.querySelectorAll(".nMcdL, .TBMuR, [data-sender-name]")).filter((el) => !isExcluded(el) && !isHiddenOrInput(el));',
      '    const candidates = blocks.length > 0 ? blocks : Array.from(region.children || []).filter((el) => el && el.nodeType === 1 && !isExcluded(el) && !isHiddenOrInput(el));',
      '    const list = candidates.length > 0 ? candidates : [region];',
      '    const out = [];',
      '    for (const block of list) {',
      '      const speakerEl = block.querySelector(".NWpY1d, .zs7s8d, .KcIKyf");',
      '      let speaker = (block.getAttribute && block.getAttribute("data-sender-name")) || (speakerEl && !isHiddenOrInput(speakerEl) ? speakerEl.textContent : "");',
      '      const textEls = Array.from(block.querySelectorAll(\'.ygicle, .VbkSUe, .bh44bd, .iTTPOb, [jsname="tgaKEf"]\')).filter((el) => !isHiddenOrInput(el));',
      '      const leaves = textEls.filter((el) => !textEls.some((o) => o !== el && el.contains && el.contains(o)));',
      '      let text = leaves.length > 0 ? leaves.map((el) => el.textContent).join(" ") : "";',
      '      if (!text) {',
      '        const kids = Array.from(block.children || []).filter((el) => el && el.nodeType === 1 && !isHiddenOrInput(el));',
      '        if (!speaker && kids.length >= 2) {',
      '          const first = normalizeText(kids[0].textContent);',
      '          if (first && first.length <= 60 && !/[.?!]/.test(first)) {',
      '            speaker = first;',
      '            text = kids.slice(1).map((k) => k.textContent).join(" ");',
      '          } else {',
      '            text = block.textContent;',
      '          }',
      '        } else {',
      '          text = block.textContent;',
      '        }',
      '      }',
      '      speaker = clip(speaker, MAX_LABEL);',
      '      text = normalizeText(text);',
      '      if (speaker && text.startsWith(speaker + " ")) text = text.slice(speaker.length + 1).trim();',
      '      if (text) out.push({ speaker, text });',
      '    }',
      '    return out;',
      '  };',
      '  const focusSnippet = (text) => {',
      '    const clean = normalizeText(text);',
      '    let lastIdx = -1;',
      '    MENTION_GLOBAL_RE.lastIndex = 0;',
      '    let m;',
      '    while ((m = MENTION_GLOBAL_RE.exec(clean)) !== null) { lastIdx = m.index; }',
      '    if (lastIdx <= 0) return clip(clean, MAX_TEXT);',
      '    let start = 0;',
      '    if (clean[lastIdx] === "." || clean[lastIdx] === "?" || clean[lastIdx] === "!") {',
      '      start = lastIdx + 1;',
      '    } else {',
      '      for (let i = lastIdx - 1; i >= 0; i -= 1) {',
      '        const ch = clean[i];',
      '        if (ch === "." || ch === "?" || ch === "!") { start = i + 1; break; }',
      '      }',
      '    }',
      '    return clip(clean.slice(start).trim() || clean, MAX_TEXT);',
      '  };',
      '  const recentEmitted = [];',
      '  const isRecentDup = (speaker, snippet) => {',
      '    const now = Date.now();',
      '    while (recentEmitted.length > 0 && now - recentEmitted[0].at > RECENT_WINDOW_MS) recentEmitted.shift();',
      '    const sp = speaker.toLowerCase();',
      '    const norm = snippet.toLowerCase();',
      '    const key = "cap:" + sp + "|" + norm;',
      '    if (seenKeys.has(key)) return true;',
      '    for (const prev of recentEmitted) {',
      '      if (prev.sp !== sp) continue;',
      '      if (prev.norm === norm) return true;',
      '      if (now - prev.at <= 10000 && (prev.norm.includes(norm) || norm.startsWith(prev.norm))) return true;',
      '    }',
      '    return false;',
      '  };',
      '  const pendingUtterances = new Map();',
      '  const emitUtterance = (speakerKey) => {',
      '    const entry = pendingUtterances.get(speakerKey);',
      '    if (!entry) return;',
      '    pendingUtterances.delete(speakerKey);',
      '    if (stopped) return;',
      '    if (isRecentDup(entry.speaker, entry.snippet)) return;',
      '    const key = "cap:" + entry.speaker.toLowerCase() + "|" + entry.snippet.toLowerCase();',
      '    if (!rememberKey(key, true)) return;',
      '    recentEmitted.push({ sp: entry.speaker.toLowerCase(), norm: entry.snippet.toLowerCase(), at: Date.now() });',
      '    aslan.notify("meet_caption_mention", {',
      '      recipe: "meet_captions",',
      '      source: "google_meet",',
      '      meeting: getMeetingTitle(),',
      '      speaker: entry.speaker,',
      '      text: entry.snippet,',
      '      capturedFrom: "visible_captions",',
      '      instruction: "Draft a concise reply or notes in Aslan only. Do not send anything to Google Meet.",',
      '    });',
      '  };',
      '  const scan = (seedOnly) => {',
      '    if (stopped) return;',
      '    for (const region of getCaptionRegions()) {',
      '      for (const block of extractBlocks(region)) {',
      '        if (!MENTION_RE.test(block.text)) continue;',
      '        const snippet = focusSnippet(block.text);',
      '        const key = "cap:" + block.speaker.toLowerCase() + "|" + snippet.toLowerCase();',
      '        if (seedOnly) {',
      '          rememberKey(key, false);',
      '          continue;',
      '        }',
      '        if (isRecentDup(block.speaker, snippet)) continue;',
      '        const spKey = block.speaker.toLowerCase() || "__speaker__";',
      '        const existing = pendingUtterances.get(spKey);',
      '        if (existing && existing.snippet === snippet) continue;',
      '        if (existing) cancelTimer(existing.timerId);',
      '        const timerId = schedule(() => emitUtterance(spKey), SETTLE_MS);',
      '        pendingUtterances.set(spKey, { speaker: block.speaker, snippet, timerId });',
      '      }',
      '    }',
      '  };',
      '  scan(true);',
      '  let pendingScan = null;',
      '  const root = document.body || document.documentElement;',
      '  if (root && typeof MutationObserver === "function") {',
      '    observer = new MutationObserver(() => {',
      '      if (stopped || pendingScan !== null) return;',
      '      pendingScan = schedule(() => { pendingScan = null; scan(false); }, 60);',
      '    });',
      '    observer.observe(root, { childList: true, subtree: true, characterData: true });',
      '  }',
    ].join("\n"),
  );
}

/** @type {ReadonlyArray<{
 *   id: string,
 *   scriptId: string,
 *   scriptName: string,
 *   title: string,
 *   note: string,
 *   startedFeedback: string,
 *   hostname: string,
 *   origin: string,
 *   matches: string[],
 *   eventName: string,
 *   code: string,
 * }>} */
export const BUILTIN_RECIPES = Object.freeze([
  Object.freeze({
    id: "slack_mentions",
    scriptId: `${BUILTIN_SCRIPT_ID_PREFIX}slack_mentions`,
    scriptName: "Built-in: Slack @aslan mentions",
    title: "Slack @aslan mentions",
    note: "Reads visible messages in this tab only. Drafts in Aslan; never sends to Slack.",
    startedFeedback: "Watching this tab for @aslan. Matches queue in Events for approval.",
    hostname: "app.slack.com",
    origin: "https://app.slack.com/*",
    matches: ["https://app.slack.com/*"],
    eventName: "slack_mention",
    code: buildSlackRecipeCode(),
  }),
  Object.freeze({
    id: "whatsapp_mentions",
    scriptId: `${BUILTIN_SCRIPT_ID_PREFIX}whatsapp_mentions`,
    scriptName: "Built-in: WhatsApp @aslan mentions",
    title: "WhatsApp @aslan mentions",
    note: "Reads visible messages in the open chat only. Drafts in Aslan; never sends to WhatsApp.",
    startedFeedback: "Watching this chat for @aslan. Matches queue in Events for approval.",
    hostname: "web.whatsapp.com",
    origin: "https://web.whatsapp.com/*",
    matches: ["https://web.whatsapp.com/*"],
    eventName: "whatsapp_mention",
    code: buildWhatsAppRecipeCode(),
  }),
  Object.freeze({
    id: "meet_captions",
    scriptId: `${BUILTIN_SCRIPT_ID_PREFIX}meet_captions`,
    scriptName: "Built-in: Meet Aslan captions",
    title: "Meet Aslan captions",
    note: "Reads live on-screen captions (CC) only. No mic access. Drafts in Aslan; never sends to Meet.",
    startedFeedback: "Watching live captions for Aslan (turn on CC in Meet). Matches queue in Events.",
    hostname: "meet.google.com",
    origin: "https://meet.google.com/*",
    matches: ["https://meet.google.com/*"],
    eventName: "meet_caption_mention",
    code: buildMeetCaptionsRecipeCode(),
  }),
]);

/**
 * Return the built-in recipe matching a tab URL, or `null` if unsupported.
 * Only matches exact supported HTTPS origins.
 *
 * @param {string | undefined | null} rawUrl
 */
export function matchRecipeForUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  return BUILTIN_RECIPES.find((r) => r.hostname === host) || null;
}

/**
 * @param {string | undefined | null} recipeId
 */
export function getRecipeById(recipeId) {
  return BUILTIN_RECIPES.find((r) => r.id === recipeId) || null;
}

/**
 * @param {string | undefined | null} scriptId
 */
export function getRecipeByScriptId(scriptId) {
  return BUILTIN_RECIPES.find((r) => r.scriptId === scriptId || scriptId?.startsWith(r.scriptId + "_")) || null;
}

/**
 * @param {unknown} scriptId
 * @returns {boolean}
 */
export function isBuiltinRecipeScriptId(scriptId) {
  return typeof scriptId === "string" && Boolean(getRecipeByScriptId(scriptId));
}

/**
 * Build the daemon `/api/ext/scripts` upsert payload for a built-in recipe bound
 * to a selected Aslan thread. Always uses `USER_SCRIPT` world and `autoSend: false`.
 *
 * @param {(typeof BUILTIN_RECIPES)[number]} recipe
 * @param {{ id?: string, threadId?: string, source?: string, providerId?: string, model?: string }} thread
 */
export async function buildRecipeScriptPayload(recipe, thread) {
  if (!recipe || !recipe.scriptId) {
    throw new Error("Invalid built-in recipe.");
  }
  const threadId = String(thread?.threadId || thread?.id || "").trim();
  if (!threadId) {
    throw new Error("Select a thread before starting this watcher.");
  }
  const targetKind = thread?.source === "aslan" ? "aslan" : "existing";
  // Pending events resolve their destination by script ID when approved. Keep it
  // stable per thread without exposing thread names in page storage keys.
  const key = new TextEncoder().encode(JSON.stringify([targetKind, threadId]));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  const suffix = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return {
    id: recipe.scriptId + "_" + suffix,
    name: recipe.scriptName,
    matches: [...recipe.matches],
    world: "USER_SCRIPT",
    code: recipe.code,
    enabled: true,
    autoSend: false,
    targetKind,
    threadId,
    providerId: String(thread?.providerId || "").trim(),
    model: String(thread?.model || "").trim(),
  };
}

/**
 * Build a minimal USER_SCRIPT snippet to immediately stop a running recipe
 * observer and clear its timers on a tab without requiring a page reload.
 *
 * @param {string} scriptId
 * @returns {string}
 */
export function buildRecipeStopCode(scriptId) {
  const id = JSON.stringify(String(scriptId || ""));
  return [
    "(() => {",
    '  "use strict";',
    "  const stops = globalThis.__aslanRecipeStops;",
    `  const id = ${id};`,
    '  if (stops && typeof stops[id] === "function") {',
    "    try { stops[id](); } catch {}",
    "    delete stops[id];",
    "    return { stopped: true };",
    "  }",
    "  return { stopped: false };",
    "})();",
  ].join("\n");
}
