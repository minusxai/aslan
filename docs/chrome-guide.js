// Animated pictures of the Chrome setup steps. They are drawings: nothing here opens a page,
// reads a file, uses the clipboard or connects to Aslan.
(() => {
  const runs = new WeakMap();
  const icon = (name) => `<svg class="cg-icon" viewBox="0 0 24 24"><path d="${{
    back: "M19 12H5m6-6-6 6 6 6", reload: "M19 8a8 8 0 1 0 1 6M20 4v5h-5", search: "M16 16l4 4M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z",
    puzzle: "M4 8h5V6.5a2 2 0 0 1 4 0V8h5v4.5h1a2 2 0 0 1 0 4h-1V21h-5v-1.5a2 2 0 0 0-4 0V21H4v-5h1.5a2 2 0 0 0 0-4H4z",
    more: "M12 5v.01M12 12v.01M12 19v.01", pin: "M9 4h6l-1 6 3 3v2H7v-2l3-3zM12 15v6", gear: "M4 7h9m5 0h2M4 17h2m5 0h9M15.5 4.5v5M8.5 14.5v5",
    home: "M4 11l8-7 8 7v9H4z", desk: "M3 5h18v12H3zM9 21h6", doc: "M6 3h8l4 4v14H6z", down: "M12 4v11m-5-4 5 5 5-5M5 20h14",
  }[name]}"/></svg>`;
  const logo = `<svg class="cg-logo" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#6672c9"/><rect x="1.5" y="1.5" width="29" height="29" rx="6.5" fill="#171d38"/><path d="M9.5 23.5 16 8l6.5 15.5M12 18.5h8" fill="none" stroke="#aeb8ff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const folder = `<svg class="cg-folder" viewBox="0 0 24 20"><path fill="#4ba3e8" d="M1 3q0-2 2-2h6l2.5 3H21q2 0 2 2v11q0 2-2 2H3q-2 0-2-2z"/><path fill="#7cc4f7" d="M1 7h22v10q0 2-2 2H3q-2 0-2-2z"/></svg>`;

  function chrome(os, tab, address, body) {
    const controls = os !== "mac" ? `<span class="cg-linux">–</span><span class="cg-linux">□</span><span class="cg-linux">×</span>` : "<i></i><i></i><i></i>";
    return `<div class="cg-window cg-${os}">
      <div class="cg-tabs"><span class="cg-controls">${controls}</span><span class="cg-tab"><span data-cg="tab">${tab}</span><small>×</small></span><span class="cg-newtab">+</span></div>
      <div class="cg-bar">${icon("back")}${icon("reload")}<span class="cg-address" data-cg="address"><span data-cg="url">${address}</span></span><span class="cg-puzzle" data-cg="puzzle">${icon("puzzle")}</span>${icon("more")}</div>
      <div class="cg-body">${body}</div>
      <svg class="cg-cursor" viewBox="0 0 24 28"><path d="M3 2v20l5.5-5 3.5 8.5 4-1.7-3.5-8.3H20z"/></svg>
    </div>`;
  }
  const extensions = `<div class="cg-ext">
      <div class="cg-ext-head"><b>${icon("puzzle")}Extensions</b><span class="cg-search">${icon("search")}Search extensions</span><span class="cg-dev">Developer mode<span class="cg-switch" data-cg="switch"></span></span></div>
      <div class="cg-dev-row"><span data-cg="load">Load unpacked</span><span>Pack extension</span><span>Update</span></div>
      <div class="cg-ext-main">
        <div class="cg-empty">Find extensions and themes in the<br><u>Chrome Web Store</u></div>
        <div class="cg-installed"><b>All extensions</b>
          <div class="cg-card"><div>${logo}<span><b>Aslan</b> <small>0.1.6</small><br>Generic browser companion for Aslan</span></div><div><span class="cg-pill">Details</span><span class="cg-pill">Remove</span><span class="cg-switch cg-switch-on"></span></div></div>
        </div>
      </div>
    </div>`;
  const newTab = `<div class="cg-new"><b><i>G</i><i>o</i><i>o</i><i>g</i><i>l</i><i>e</i></b><span>${icon("search")}Search Google or type a URL</span></div>`;
  function picker(os) {
    const row = (name, target = "") => `<span class="cg-file"${target && ` data-cg="${target}"`}>${folder}${name}</span>`;
    const buttons = `<span class="cg-choice">Cancel</span><span class="cg-choice cg-confirm" data-cg="confirm">${os === "windows" ? "Select Folder" : os === "linux" ? "Open" : "Select"}</span>`;
    return `<div class="cg-picker">
      <div class="cg-picker-title"><b>Select the extension directory</b>${os === "linux" ? buttons : ""}</div>
      <div class="cg-files"><div class="cg-places"><span class="cg-here">${icon("home")}Home</span><span>${icon("desk")}Desktop</span><span>${icon("doc")}Documents</span><span>${icon("down")}Downloads</span></div>
        <div class="cg-list"><span class="cg-path">${os === "windows" ? "This PC › Users › you" : "Home"}<span class="cg-in-aslan"> › <b>Aslan</b></span></span>
          <div class="cg-home">${row("Aslan", "aslan")}${row("Desktop")}${row("Documents")}</div>
          <div class="cg-aslan">${row("extension", "extension")}${os === "windows" ? "" : row("v0.1.6-" + (os === "linux" ? "Linux-x86_64" : "Darwin-arm64"))}</div>
        </div></div>
      ${os === "linux" ? "" : `<div class="cg-picker-foot">${buttons}</div>`}
    </div>`;
  }
  const panel = `<div class="cg-panel">
      <div class="cg-panel-head"><i>A</i><b>Aslan</b><span><u></u>Local</span><em>Refresh</em></div>
      <div class="cg-panel-card"><div><b>Connect Chrome</b><p>Paste the link into the Aslan extension and click Connect. It works once for 5 minutes.</p></div><span class="cg-copy" data-cg="copy">Copy Chrome link</span>
        <p class="cg-copied">Copied. Paste into Aslan in Chrome within 5 minutes. Keep this link private.</p></div>
      <div class="cg-panel-card"><div><b>Active Connections</b> <small>0</small><p>Web apps and your local browser companion authorized to reach your models.</p></div></div>
    </div>`;
  const guide = `<div class="cg-site"><b>Quick start</b><i></i><i></i><i></i></div>
    <div class="cg-menu"><b>Extensions</b><span class="cg-menu-item" data-cg="menu">${logo}Aslan<span>${icon("pin")}${icon("more")}</span></span><span class="cg-menu-item cg-manage">${icon("gear")}Manage extensions</span></div>
    <div class="cg-popup">
      <div class="cg-popup-head">${logo}<span><b>Aslan</b><small>Local companion</small></span><em class="cg-status"><i></i><span data-cg="status">Disconnected</span></em></div>
      <div class="cg-connect"><p>Paste the link you copied from the Aslan page.</p><div><span class="cg-input" data-cg="input"><span class="cg-hint">Paste the Chrome link…</span><span class="cg-dots">••••••••••••••••</span></span><span class="cg-submit" data-cg="connect">Connect</span></div></div>
      <div class="cg-popup-tabs"><b>Threads</b><span>Scripts</span><span>Events</span><span>Pipe</span></div>
      <div class="cg-threads"><span>+ New Thread</span><div><b>No threads yet</b>Click + New Thread above to start a conversation.</div></div>
    </div>`;

  // Every step is [delay before it, what it does]. Reduced motion applies them all at once.
  const stages = {
    developer: {
      label: "Chrome’s Extensions page with Developer mode turned on in the top right.",
      caption: "Developer mode is in the top right.",
      view: (os) => chrome(os, "New Tab", "", newTab + extensions),
      steps: (s) => [
        [500, s.move("address")], [650, s.click("address")],
        [250, s.type("url", "chrome://extensions")],
        [1150, () => { s.add("opened"); s.text("tab", "Extensions"); }],
        [700, s.move("switch")], [750, s.click("switch")], [130, () => s.add("developer")],
      ],
    },
    load: {
      label: "Load unpacked clicked in the top left of Chrome’s Extensions page. A folder window is open.",
      caption: "Load unpacked opens a folder window.",
      start: ["opened", "developer"],
      view: (os) => chrome(os, "Extensions", "chrome://extensions", extensions + picker(os)),
      steps: (s) => [[600, s.move("load")], [850, s.click("load")], [350, () => s.add("picking")]],
    },
    folder: {
      label: "In the home folder, Aslan is opened and its extension folder is chosen. Aslan now appears on the Extensions page.",
      caption: "Home → Aslan → extension",
      start: ["opened", "developer", "picking"],
      view: (os) => chrome(os, "Extensions", "chrome://extensions", extensions + picker(os)),
      steps: (s) => [
        [600, s.move("aslan")], [750, s.click("aslan")], [200, s.click("aslan")], [350, () => s.add("in-aslan")],
        [600, s.move("extension")], [650, s.click("extension")], [100, () => s.add("chosen")],
        [500, s.move("confirm")], [750, s.click("confirm")], [350, () => { s.remove("picking"); s.add("installed"); }],
      ],
    },
    copy: {
      label: "The Aslan page with Copy Chrome link clicked. It says the link was copied and to keep it private.",
      caption: "Use the page Aslan opened for you.",
      view: (os) => chrome(os, "Aslan", "127.0.0.1:4311", panel),
      steps: (s) => [[600, s.move("copy")], [850, s.click("copy")], [250, () => s.add("copied")]],
    },
    paste: {
      label: "Aslan opened from Chrome’s puzzle piece menu, with the link pasted and Connect clicked. It says WS connected.",
      caption: "Puzzle piece → Aslan → Connect",
      view: (os) => chrome(os, "Aslan setup", "minusxai.github.io/aslan", guide),
      steps: (s) => [
        [600, s.move("puzzle")], [800, s.click("puzzle")], [200, () => s.add("menu")],
        [600, s.move("menu")], [750, s.click("menu")], [250, () => { s.remove("menu"); s.add("popup"); }],
        [700, s.move("input")], [700, s.click("input")], [450, () => s.add("pasted")],
        [600, s.move("connect")], [700, s.click("connect")], [600, () => { s.add("connected"); s.text("status", "WS connected"); }],
      ],
    },
  };

  window.renderChromeGuide = (container, stage, os = "mac") => {
    runs.get(container)?.();
    const scene = stages[stage];
    if (!scene) throw Error(`Unknown Chrome guide stage: ${stage}`);
    const system = os;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const root = document.createElement("div");
    root.className = "cg";
    root.innerHTML = `<div class="cg-stage" role="img"></div><div class="cg-caption"><span></span><button type="button" class="cg-replay">↻ Replay</button></div>`;
    const [picture, caption] = root.children;
    picture.setAttribute("aria-label", "Example. " + scene.label);
    caption.firstChild.textContent = stage === "folder" && os === "windows" ? "%USERPROFILE% → Aslan → extension" : scene.caption;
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
      text: (name, value) => { part(name).textContent = value; },
      move: (name) => () => { target = name; place(); },
      click: (name) => () => {
        if (still) return;
        const cursor = picture.querySelector(".cg-cursor");
        for (const el of [cursor, part(name)]) {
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
