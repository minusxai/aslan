// Working back, forward and reload buttons for the simulated browser around the examples. Load after examples.js.
// History lives in this page's memory only: nothing is fetched, stored, or added to the real browser's history.
// examples.js owns the scenes. This file watches which tab and which channel or chat is selected, and goes back
// by clicking them again, so a scene needs no hooks beyond marking its selected item.
(() => {
  const examples = document.querySelector(".examples");
  const address = examples?.querySelector(".address");
  const url = examples?.querySelector("#example-url");
  const conversations = examples?.querySelector(".conversations");
  if (!address || !url || !conversations || address.querySelector(".browser-nav")) return;
  const tabs = [...examples.querySelectorAll(".example-tab")];
  const scenes = [...conversations.querySelectorAll(":scope > article")];
  const rotate = examples.querySelector("#rotate");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const selected = ":is(.on, [aria-current]:not([aria-current=false]), [aria-selected=true], [aria-pressed=true])";
  const lists = { slack: ".slack-side .chan", whatsapp: ".wa-list .row" };

  // Toolbar
  const icons = {
    back: "M19 12H5m6-6l-6 6 6 6",
    forward: "M5 12h14m-6-6l6 6-6 6",
    reload: "M19 12a7 7 0 11-2-5l2 2m0-5v5h-5",
    stop: "M6 6l12 12M18 6L6 18"
  };
  function button(name, label, onclick) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "browser-" + name;
    element.innerHTML = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path/></svg>';
    element.onclick = () => { if (element.getAttribute("aria-disabled") !== "true") onclick(); };
    draw(element, name, label);
    return element;
  }
  function draw(element, icon, label) {
    element.querySelector("path").setAttribute("d", icons[icon]);
    element.setAttribute("aria-label", label);
    element.title = label;
  }
  const back = button("back", "Back", () => go(-1));
  const forward = button("forward", "Forward", () => go(1));
  const reload = button("reload", "Reload", () => loading ? finishLoading("Stopped loading") : startLoading());
  const nav = document.createElement("div");
  nav.className = "browser-nav";
  nav.setAttribute("role", "group");
  nav.setAttribute("aria-label", "Demo browser controls");
  nav.append(back, forward, reload);
  const status = document.createElement("span");
  status.className = "browser-status";
  status.setAttribute("role", "status");
  address.querySelector(":scope > [aria-hidden]:not(#example-url)")?.remove();
  address.prepend(nav);
  address.append(status);
  url.removeAttribute("aria-hidden");

  // Where the demo is now
  const itemName = (item) => (item.querySelector("b") || item.querySelector("span:not(.av)") || item).textContent.trim();
  const items = (scene) => lists[scene.classList[0]] ? [...scene.querySelectorAll(lists[scene.classList[0]])] : [];
  function here() {
    const tab = Math.max(0, tabs.findIndex((element) => element.getAttribute("aria-pressed") === "true"));
    const item = items(scenes[tab]).find((element) => element.matches(selected));
    return { tab, item: item ? itemName(item) : "" };
  }
  const same = (a, b) => a && b && a.tab === b.tab && a.item === b.item;
  function urlOf({ tab, item }) {
    const base = tabs[tab].dataset.url;
    // Like the real apps, Slack puts the channel in its address and WhatsApp keeps one address for every chat.
    if (!item || !scenes[tab].classList.contains("slack")) return base;
    const slug = item.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    return base.replace(/[^/]*$/, slug);
  }

  // History
  let entries = [here()];
  let index = 0;
  function render() {
    const text = urlOf(entries[index]);
    if (url.textContent !== text) url.textContent = text;
    url.title = text;
    // aria-disabled keeps keyboard focus on a button that has just reached the end of the history.
    back.setAttribute("aria-disabled", String(index === 0));
    forward.setAttribute("aria-disabled", String(index === entries.length - 1));
  }
  function replace(place) {
    entries[index] = place;
    if (same(entries[index + 1], place)) entries.splice(index + 1, 1);
    if (same(entries[index - 1], place)) entries.splice(index--, 1);
  }
  const playing = () => rotate.getAttribute("aria-label") === "Pause examples";
  function sync() {
    const place = here();
    if (!same(place, entries[index])) {
      if (loading) finishLoading();
      // The carousel turning by itself is not a visit, so it only moves the current entry.
      if (playing()) replace(place);
      else {
        entries = [...entries.slice(0, index + 1), place].slice(-50);
        index = entries.length - 1;
      }
    }
    render();
  }
  function go(step) {
    const target = entries[index + step];
    if (!target) return;
    if (loading) finishLoading();
    index += step;
    tabs[target.tab].click(); // Also pauses the carousel.
    if (target.item && here().item !== target.item) {
      items(scenes[target.tab]).find((element) => itemName(element) === target.item)?.click();
    }
    observer.takeRecords();
    // A scene can have dropped the item since. Then the entry becomes whatever is on screen.
    if (!same(here(), entries[index])) replace(here());
    render();
    status.textContent = `${tabs[entries[index].tab].textContent.trim()}${entries[index].item ? ", " + entries[index].item : ""}`;
  }

  // Reload keeps messages and drafts, as the real apps do, but never leaves the microphone on.
  let loading = 0;
  function startLoading() {
    const { tab } = here();
    tabs[tab].click(); // Pauses the carousel.
    const scene = scenes[tab];
    if (scene.dataset.mic && scene.dataset.mic !== "off") scene.querySelector(".mic")?.click();
    const micAsk = scene.querySelector(".mic-ask");
    if (micAsk) micAsk.hidden = true;
    examples.classList.add("browser-loading");
    conversations.inert = true;
    conversations.setAttribute("aria-busy", "true");
    draw(reload, "stop", "Stop loading");
    status.textContent = "Loading";
    loading = setTimeout(() => {
      scene.querySelectorAll("[role=log]").forEach((log) => { log.scrollTop = log.scrollHeight; });
      finishLoading("Page reloaded");
    }, reducedMotion.matches ? 250 : 750);
  }
  function finishLoading(message = "") {
    clearTimeout(loading);
    loading = 0;
    examples.classList.remove("browser-loading");
    conversations.inert = false;
    conversations.removeAttribute("aria-busy");
    draw(reload, "reload", "Reload");
    status.textContent = message;
  }

  const observer = new MutationObserver(sync);
  const watched = { attributes: true, attributeFilter: ["class", "aria-pressed", "aria-current", "aria-selected"] };
  tabs.forEach((tab) => observer.observe(tab, watched));
  scenes.forEach((scene) => observer.observe(scene, { ...watched, subtree: true, childList: true }));
  observer.observe(url, { childList: true });
  render();
})();
