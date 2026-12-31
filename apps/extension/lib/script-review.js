// Saved script grants cover the exact behavior reviewed in the popup.
// Agent calls use domain rules or one live, document-bound review.
import { decision, getPolicy } from "./script-policy.js";
import { prepareTabScriptCode } from "./shim.js";

function approvalKey(script) {
  return "aslan_script_grant:" + script.id;
}

async function fingerprint(cfg, script) {
  const { id, name, code, matches, world, autoSend, targetKind, threadId, providerId, model } = script;
  const payload = JSON.stringify([cfg.baseUrl, cfg.token, id, name, code, matches, world,
    autoSend, targetKind, threadId, providerId, model]);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload))));
}

async function hasAccess(urls) {
  const origins = new Set();
  for (const raw of urls) {
    let url;
    try { url = new URL(raw); } catch { return false; }
    if (!(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) return false;
    origins.add(url.protocol + "//" + url.hostname + "/*");
  }
  return origins.size > 0 && chrome.permissions.contains({ origins: [...origins] });
}

export async function approveScript(cfg, reviewed, current) {
  if (!cfg.connected || !current || String(await fingerprint(cfg, current)) !== String(await fingerprint(cfg, reviewed))) {
    throw new Error("Script changed. Refresh and review the latest version.");
  }
  if (!await hasAccess(current.matches)) throw new Error("Grant access to the matching sites first.");
  await chrome.storage.local.set({ [approvalKey(current)]: await fingerprint(cfg, current) });
}

export async function approvedScripts(cfg, scripts) {
  if (!cfg.connected || !scripts.length) return [];
  const stored = await chrome.storage.local.get(scripts.map(approvalKey));
  const checked = await Promise.all(scripts.map(async script => {
    const grant = stored[approvalKey(script)];
    return grant && String(grant) === String(await fingerprint(cfg, script)) && await hasAccess(script.matches);
  }));
  return scripts.filter((_, i) => checked[i]);
}

// This packaged probe pins Chrome document IDs without running agent code.
// Never fall back to frame IDs, which survive navigation.
async function snapshot(tab, allFrames) {
  if (!await hasAccess([tab.url])) throw new Error("site_access_required");
  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames },
    func: () => location.href,
  });
  if (!frames.some(f => f.frameId === 0 && f.result === tab.url) ||
      frames.some(f => !f.documentId || !f.result) ||
      !await hasAccess(frames.map(f => f.result))) throw new Error("target_changed_or_unavailable");
  return frames.map(({frameId, documentId, result}) => ({frameId, documentId, url: result}))
    .sort((a, b) => a.frameId - b.frameId);
}

export function createReviewQueue() {
  const pending = new Map();

  function cancelIf(predicate, reason) {
    for (const item of pending.values()) {
      if (predicate(item)) item.finish({ ok: false, error: reason });
    }
  }

  function request({tab, code, world, allFrames, turnId, isCurrent, deadline}) {
    const id = crypto.randomUUID();
    const url = chrome.runtime.getURL("review.html") + "#" + id;
    return new Promise(resolve => {
      const item = {
        tab, turnId, world, allFrames, url, deadline, isCurrent,
        code: prepareTabScriptCode(code),
        finish(result) {
          if (!pending.delete(id)) return;
          clearTimeout(item.timer);
          resolve(result);
          if (item.reviewTab !== undefined) chrome.tabs.remove(item.reviewTab).catch(() => {});
        },
      };
      pending.set(id, item);
      item.timer = setTimeout(() => item.finish({ok:false, error:"review_expired"}), deadline - Date.now());
      item.ready = (async () => {
        item.frames = await snapshot(tab, allFrames);
        if (!pending.has(id) || !isCurrent()) throw new Error("review_stale");
        const action = decision(await getPolicy(), item.frames);
        if (action === "block") throw Error("blocked_by_domain_rule");
        if (action === "allow") {
          item.deciding = true;
          await dispatch(id, item, item.code);
          return;
        }
        if (!pending.has(id)) return;
        const win = await chrome.windows.create({url, type:"popup", width:680, height:720, focused:true});
        item.reviewTab = win.tabs[0].id;
        if (!pending.has(id)) await chrome.tabs.remove(item.reviewTab);
      })().catch(err => item.finish({ok:false, error:err.message || "review_unavailable"}));
    });
  }

  async function message(msg, sender) {
    const item = pending.get(msg.id);
    const stale = {ok:false, error:"review_stale"};
    if (!item || sender.id !== chrome.runtime.id || sender.url !== item.url || sender.frameId !== 0 || !sender.documentId) return stale;
    await item.ready;
    if (!pending.has(msg.id) || !item.isCurrent() || Date.now() >= item.deadline ||
        item.reviewTab !== sender.tab?.id || item.deciding) return stale;
    if (msg.type === "review:get" && !item.reviewer) {
      item.reviewer = sender.documentId;
      return {ok:true, code:item.code, world:item.world, allFrames:item.allFrames,
        tabId:item.tab.id, urls:item.frames.map(f => f.url), deadline:item.deadline};
    }
    if (item.reviewer !== sender.documentId) return stale;
    item.deciding = true;
    if (msg.type !== "review:run" || typeof msg.code !== "string" || !msg.code.trim()) {
      item.finish({ok:false, error:"review_rejected"});
      return {ok:true};
    }
    return dispatch(msg.id, item, msg.code);
  }

  async function dispatch(id, item, code) {
    try {
      const frames = await snapshot(item.tab, item.allFrames);
      const reviewer = !item.reviewer || (await chrome.runtime.getContexts({
        documentIds:[item.reviewer], tabIds:[item.reviewTab],
      })).length > 0;
      const target = await chrome.tabs.get(item.tab.id);
      const action = decision(await getPolicy(), frames);
      if (action === "block" || (!item.reviewer && action !== "allow")) throw Error("script_permission_changed");
      if (!pending.has(id) || !item.isCurrent() || Date.now() >= item.deadline ||
          !reviewer || target.url !== item.tab.url || target.pendingUrl ||
          JSON.stringify(frames) !== JSON.stringify(item.frames)) throw new Error("review_stale");
      // Dispatch only to the documents checked above.
      const result = chrome.userScripts.execute({
        target: {tabId:item.tab.id, documentIds:frames.map(f => f.documentId)},
        world:item.world, injectImmediately:true, js:[{code}],
      });
      item.finish(result.then(results => ({ok:true, results}), err => ({ok:false, error:err.message})));
      return {ok:true};
    } catch (err) {
      item.finish({ok:false, error:err.message || "review_stale"});
      return {ok:false, error:"review_stale"};
    }
  }

  return {request, message, cancelIf};
}
