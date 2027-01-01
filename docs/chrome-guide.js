// Animated pictures of the Chrome setup steps. They are drawings: nothing here opens a page,
// reads a file, uses the clipboard or connects to Aslan.
(() => {
  const runs = new WeakMap();
  const icon = (name) => `<svg class="cg-icon" viewBox="0 0 24 24"><path d="${{
    back: "M19 12H5m6-6-6 6 6 6", reload: "M19 8a8 8 0 1 0 1 6M20 4v5h-5", search: "M16 16l4 4M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z",
    puzzle: "M4 8h5V6.5a2 2 0 0 1 4 0V8h5v4.5h1a2 2 0 0 1 0 4h-1V21h-5v-1.5a2 2 0 0 0-4 0V21H4v-5h1.5a2 2 0 0 0 0-4H4z",
    more: "M12 5v.01M12 12v.01M12 19v.01", pin: "M9 4h6l-1 6 3 3v2H7v-2l3-3zM12 15v6", gear: "M4 7h9m5 0h2M4 17h2m5 0h9M15.5 4.5v5M8.5 14.5v5",
    home: "M4 11l8-7 8 7v9H4z", desk: "M3 5h18v12H3zM9 21h6", doc: "M6 3h8l4 4v14H6z", down: "M12 4v11m-5-4 5 5 5-5M5 20h14",
    check: "M5 13l4 4L19 7",
  }[name]}"/></svg>`;
  const logo = `<svg class="cg-logo" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#6672c9"/><rect x="1.5" y="1.5" width="29" height="29" rx="6.5" fill="#171d38"/><path d="M9.5 23.5 16 8l6.5 15.5M12 18.5h8" fill="none" stroke="#aeb8ff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const folder = `<svg class="cg-folder" viewBox="0 0 24 20"><path fill="#4ba3e8" d="M1 3q0-2 2-2h6l2.5 3H21q2 0 2 2v11q0 2-2 2H3q-2 0-2-2z"/><path fill="#7cc4f7" d="M1 7h22v10q0 2-2 2H3q-2 0-2-2z"/></svg>`;
  const zipIcon = `<svg class="cg-folder" viewBox="0 0 24 20"><rect x="2" y="1" width="20" height="18" rx="3" fill="#e5e9f4" stroke="#9aa6c4" stroke-width="1.4"/><path d="M12 2v16" stroke="#64748b" stroke-width="2" stroke-dasharray="2 2"/><rect x="9.5" y="8" width="5" height="4" rx="1" fill="#364dea"/></svg>`;

  function chrome(os, tab, address, body, extraBar = "") {
    const controls = os !== "mac" ? `<span class="cg-linux">–</span><span class="cg-linux">□</span><span class="cg-linux">×</span>` : "<i></i><i></i><i></i>";
    return `<div class="cg-window cg-${os}">
      <div class="cg-tabs"><span class="cg-controls">${controls}</span><span class="cg-tab"><span data-cg="tab">${tab}</span><small>×</small></span><span class="cg-newtab">+</span></div>
      <div class="cg-bar">${icon("back")}${icon("reload")}<span class="cg-address" data-cg="address"><span data-cg="url">${address}</span></span>${extraBar}<span class="cg-puzzle" data-cg="puzzle">${icon("puzzle")}</span>${icon("more")}</div>
      <div class="cg-body">${body}</div>
      <svg class="cg-cursor" viewBox="0 0 24 28"><path d="M3 2v20l5.5-5 3.5 8.5 4-1.7-3.5-8.3H20z"/></svg>
    </div>`;
  }

  function downloadView(os) {
    const homeLabel = "Documents";
    const extractLabel = os === "windows" ? "Extract All…" : os === "linux" ? "Extract here" : "Double-click to unzip";
    const moveLabel = "Move to Documents";
    return `<div class="cg-site cg-site-dl">
      <b>Quick start</b>
      <span class="cg-dl-chip">${icon("down")}aslan-chrome.zip · Downloaded</span>
    </div>
    <div class="cg-dl-win">
      <div class="cg-picker-title"><b>${os === "windows" ? "File Explorer" : os === "mac" ? "Finder" : "Files"}</b></div>
      <div class="cg-files">
        <div class="cg-places">
          <span class="cg-place-home">${icon("doc")}Documents</span>
          <span>${icon("home")}Home</span>
          <span class="cg-place-down">${icon("down")}Downloads</span>
        </div>
        <div class="cg-list">
          <span class="cg-path"><span class="cg-path-down">Downloads</span><span class="cg-path-home">${homeLabel}</span></span>
          <div class="cg-dl-downloads">
            <span class="cg-file cg-zip-row" data-cg="zip">${zipIcon}<span class="cg-file-name">aslan-chrome.zip</span><em class="cg-tag">${extractLabel}</em></span>
            <div class="cg-extracted" data-cg="extracted">
              <span class="cg-file cg-folder-ready">${folder}<span class="cg-file-name"><b>aslan-chrome</b></span><em class="cg-tag cg-tag-manifest">manifest.json</em></span>
              <span class="cg-move-btn" data-cg="move">${moveLabel} →</span>
            </div>
          </div>
          <div class="cg-dl-home">
            <span class="cg-file cg-folder-kept">${folder}<span class="cg-file-name"><b>aslan-chrome</b></span><em class="cg-keep-pill">${icon("check")}Keep here</em></span>
            <span class="cg-file cg-sub-manifest"><code>manifest.json</code> · <code>popup.html</code> · <code>icons/</code></span>
            <span class="cg-file">${folder}<span class="cg-file-name">Projects</span></span>
          </div>
        </div>
      </div>
    </div>`;
  }

  const extensions = `<div class="cg-ext">
      <div class="cg-ext-head"><b>${icon("puzzle")}Extensions</b><span class="cg-search">${icon("search")}Search extensions</span><span class="cg-dev">Developer mode<span class="cg-switch" data-cg="switch"></span></span></div>
      <div class="cg-dev-row"><span data-cg="load">Load unpacked</span><span>Pack extension</span><span>Update</span></div>
      <div class="cg-ext-main">
        <div class="cg-empty">Find extensions and themes in the<br><u>Chrome Web Store</u></div>
        <div class="cg-installed"><b>All extensions</b>
          <div class="cg-card"><div>${logo}<span><b>Aslan</b> <small>0.1.7</small><br>Generic browser companion for Aslan</span></div><div><span class="cg-pill">Details</span><span class="cg-pill">Remove</span><span class="cg-switch cg-switch-on"></span></div></div>
        </div>
      </div>
    </div>`;

  const newTab = `<div class="cg-new"><b><i>G</i><i>o</i><i>o</i><i>g</i><i>l</i><i>e</i></b><span>${icon("search")}Search Google or type a URL</span></div>`;

  function picker(os) {
    const row = (name, target = "", badge = "") =>
      `<span class="cg-file"${target ? ` data-cg="${target}"` : ""}>${folder}<span class="cg-file-name">${name}</span>${badge}</span>`;
    const buttons = `<span class="cg-choice">Cancel</span><span class="cg-choice cg-confirm" data-cg="confirm">${os === "windows" ? "Select Folder" : os === "linux" ? "Open" : "Select"}</span>`;
    return `<div class="cg-picker">
      <div class="cg-picker-title"><b>Select the extension directory</b>${os === "linux" ? buttons : ""}</div>
      <div class="cg-files"><div class="cg-places"><span class="cg-here">${icon("doc")}Documents</span><span>${icon("desk")}Desktop</span><span>${icon("home")}Home</span><span>${icon("down")}Downloads</span></div>
        <div class="cg-list"><span class="cg-path">Documents</span>
          <div class="cg-home">${row("aslan-chrome", "extension", `<em class="cg-tag cg-tag-manifest">manifest.json</em>`)}${row("Invoices")}${row("Projects")}</div>
        </div></div>
      ${os === "linux" ? "" : `<div class="cg-picker-foot">${buttons}</div>`}
    </div>`;
  }

  const autoPanel = `<div class="cg-panel">
      <div class="cg-panel-head"><i>A</i><b>Aslan</b><span><u></u>Local</span><em>Refresh</em></div>
      <div class="cg-panel-card cg-connect-card">
        <div>
          <div class="cg-card-title"><b>Connect Chrome</b><span class="cg-detected"><u></u>Extension detected</span></div>
          <p class="cg-panel-desc">Found the Aslan extension in this Chrome profile.</p>
        </div>
        <span class="cg-copy" data-cg="connect-chrome">Connect Chrome</span>
        <p class="cg-connected-note">${icon("check")}Chrome connected</p>
      </div>
      <div class="cg-panel-card"><div><b>Active Connections</b> <small data-cg="active-count">0</small><p>Web apps and your local browser companion authorized to reach your models.</p></div></div>
    </div>
    <div class="cg-popup cg-confirm-popup">
      <div class="cg-popup-head">${logo}<span><b>Aslan</b><small>Local companion</small></span><em class="cg-status"><i></i><span data-cg="status">Waiting</span></em></div>
      <div class="cg-approve">
        <b>Connect Chrome to Aslan?</b>
        <p>Connect this Chrome profile to Aslan on your computer.</p>
        <div class="cg-approve-actions"><span class="cg-btn-ghost">Cancel</span><span class="cg-submit" data-cg="confirm-connect">Connect</span></div>
      </div>
      <div class="cg-popup-tabs"><b>Threads</b><span>Scripts</span><span>Events</span><span>Pipe</span></div>
      <div class="cg-threads"><span>+ New Thread</span><div><b>Ready to chat</b>Click + New Thread to start with your AI.</div></div>
    </div>`;

  const manualPanel = `<div class="cg-panel">
      <div class="cg-panel-head"><i>A</i><b>Aslan</b><span><u></u>Local</span><em>Refresh</em></div>
      <div class="cg-panel-card"><div><b>Connect Chrome</b><p>Paste the link into the Aslan extension and click Connect. It works once for 5 minutes.</p></div><span class="cg-copy" data-cg="copy">Copy Chrome link</span>
        <p class="cg-copied">Copied. Paste into Aslan in Chrome within 5 minutes. Keep this link private.</p></div>
      <div class="cg-panel-card"><div><b>Active Connections</b> <small data-cg="active-count">0</small><p>Web apps and your local browser companion authorized to reach your models.</p></div></div>
    </div>
    <div class="cg-menu"><b>Extensions</b><span class="cg-menu-item" data-cg="menu">${logo}Aslan<span>${icon("pin")}${icon("more")}</span></span><span class="cg-menu-item cg-manage">${icon("gear")}Manage extensions</span></div>
    <div class="cg-popup">
      <div class="cg-popup-head">${logo}<span><b>Aslan</b><small>Local companion</small></span><em class="cg-status"><i></i><span data-cg="status">Disconnected</span></em></div>
      <div class="cg-connect"><p>Paste the link you copied from the Aslan page.</p><div><span class="cg-input" data-cg="input"><span class="cg-hint">Paste the Chrome link…</span><span class="cg-dots">••••••••••••••••</span></span><span class="cg-submit" data-cg="connect">Connect</span></div></div>
      <div class="cg-popup-tabs"><b>Threads</b><span>Scripts</span><span>Events</span><span>Pipe</span></div>
      <div class="cg-threads"><span>+ New Thread</span><div><b>No threads yet</b>Click + New Thread above to start a conversation.</div></div>
    </div>`;

  // Every step is [delay before it, what it does]. Reduced motion applies them all at once.
  const stages = {
    download: {
      label: "aslan-chrome.zip unzipped into a folder named aslan-chrome containing manifest.json, then kept in a permanent folder.",
      caption: (os) => os === "windows" ? "Extract All… → keep aslan-chrome folder" : "Unzip aslan-chrome.zip → keep aslan-chrome folder",
      view: (os) => chrome(os, "Aslan", "minusxai.github.io/aslan", downloadView(os), `<span class="cg-dl-badge">${icon("down")}</span>`),
      steps: (s) => [
        [550, s.move("zip")], [700, s.click("zip")], [180, s.click("zip")], [320, () => s.add("unzipped")],
        [750, s.move("move")], [750, s.click("move")], [300, () => s.add("moved")],
      ],
    },
    developer: {
      label: "Chrome’s Extensions page with Developer mode turned on in the top right.",
      caption: () => "Developer mode is in the top right.",
      view: (os) => chrome(os, "New Tab", "", newTab + extensions),
      steps: (s) => [
        [500, s.move("address")], [650, s.click("address")],
        [250, s.type("url", "chrome://extensions")],
        [1150, () => { s.add("opened"); s.text("tab", "Extensions"); }],
        [700, s.move("switch")], [750, s.click("switch")], [130, () => s.add("developer")],
      ],
    },
    load: {
      label: "Load unpacked clicked in Chrome’s Extensions page, aslan-chrome chosen in the folder window, and Aslan now appears on the Extensions page.",
      caption: () => "Load unpacked → choose aslan-chrome",
      start: ["opened", "developer"],
      view: (os) => chrome(os, "Extensions", "chrome://extensions", extensions + picker(os)),
      steps: (s) => [
        [500, s.move("load")], [750, s.click("load")], [300, () => s.add("picking")],
        [650, s.move("extension")], [650, s.click("extension")], [120, () => s.add("chosen")],
        [500, s.move("confirm")], [700, s.click("confirm")], [320, () => { s.remove("picking"); s.add("installed"); }],
      ],
    },
    connect: {
      label: "The Aslan control panel detects the Chrome extension. Clicking Connect Chrome opens the Aslan confirmation popup, and clicking Connect shows WS connected.",
      caption: () => "Click Connect Chrome, then Connect in the popup.",
      view: (os) => chrome(os, "Aslan", "127.0.0.1:4311", autoPanel, `<span class="cg-ext-pin">${logo}</span>`),
      steps: (s) => [
        [450, () => s.add("detected")],
        [550, s.move("connect-chrome")], [750, s.click("connect-chrome")], [260, () => s.add("popup")],
        [700, s.move("confirm-connect")], [750, s.click("confirm-connect")], [420, () => {
          s.add("connected");
          s.text("status", "WS connected");
          s.text("active-count", "1");
        }],
      ],
    },
    manual: {
      label: "Manual fallback: Copy Chrome link clicked on the Aslan control panel, Aslan opened from Chrome’s puzzle piece menu, link pasted and Connect clicked until WS connected appears.",
      caption: () => "Manual fallback: Copy link → Puzzle piece → Paste → Connect",
      view: (os) => chrome(os, "Aslan", "127.0.0.1:4311", manualPanel),
      steps: (s) => [
        [500, s.move("copy")], [750, s.click("copy")], [220, () => s.add("copied")],
        [650, s.move("puzzle")], [750, s.click("puzzle")], [200, () => s.add("menu")],
        [550, s.move("menu")], [700, s.click("menu")], [250, () => { s.remove("menu"); s.add("popup"); }],
        [650, s.move("input")], [650, s.click("input")], [400, () => s.add("pasted")],
        [550, s.move("connect")], [650, s.click("connect")], [500, () => {
          s.add("connected");
          s.text("status", "WS connected");
          s.text("active-count", "1");
        }],
      ],
    },
  };

  window.renderChromeGuide = (container, stage, os = "mac") => {
    runs.get(container)?.();
    const scene = stages[stage];
    if (!scene) throw Error(`Unknown Chrome guide stage: ${stage}`);
    const system = os || "mac";
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const root = document.createElement("div");
    root.className = "cg";
    root.innerHTML = `<div class="cg-stage" role="img"></div><div class="cg-caption"><span></span><button type="button" class="cg-replay">↻ Replay</button></div>`;
    const [picture, caption] = root.children;
    picture.setAttribute("aria-label", "Example. " + scene.label);
    caption.firstChild.textContent = scene.caption(system);
    caption.lastChild.hidden = still;

    let timers = [];
    let target;
    const part = (name) => picture.querySelector(`[data-cg="${name}"]`);
    const later = (delay, action) => timers.push(setTimeout(action, delay));
    function place() {
      const el = target && part(target);
      if (!el) return;
      const frame = picture.firstChild.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const cursor = picture.querySelector(".cg-cursor");
      cursor.style.left = box.left - frame.left + box.width * .6 + "px";
      cursor.style.top = box.top - frame.top + box.height * .55 + "px";
    }
    const s = {
      add: (name) => picture.classList.add("cg-is-" + name),
      remove: (name) => picture.classList.remove("cg-is-" + name),
      text: (name, value) => { const el = part(name); if (el) el.textContent = value; },
      move: (name) => () => { target = name; place(); },
      click: (name) => () => {
        if (still) return;
        const cursor = picture.querySelector(".cg-cursor");
        for (const el of [cursor, part(name)].filter(Boolean)) {
          el.classList.add("cg-pressed");
          later(170, () => el.classList.remove("cg-pressed"));
        }
      },
      type: (name, value) => () => {
        if (still) return s.text(name, value);
        for (let i = 1; i <= value.length; i++) later(i * 45, () => s.text(name, value.slice(0, i)));
      },
    };
    function stop() {
      timers.forEach(clearTimeout);
      timers = [];
    }
    function play() {
      stop();
      target = undefined;
      picture.className = "cg-stage" + (still ? " cg-still" : "");
      picture.innerHTML = scene.view(system);
      scene.start?.forEach(s.add);
      let at = 0;
      for (const [delay, action] of scene.steps(s)) {
        if (still) action();
        else later(at += delay, action);
      }
      if (!still) later(at + 900, () => s.add("finished"));
    }
    caption.lastChild.onclick = play;
    container.replaceChildren(root);
    play();
    const observer = new ResizeObserver(place);
    observer.observe(picture);
    runs.set(container, () => { stop(); observer.disconnect(); });
  };
})();
