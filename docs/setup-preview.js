// Draws the picture beside Quick start steps 0 (Ready?) and 2 (Install Aslan). Nothing here runs a command.
// The Terminal text mirrors install.sh / install.ps1 and the daemon's startup messages: update them together.
(() => {
  const icons = new URL("./setup-icons/", document.currentScript.src);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const timers = new WeakMap();
  // Logo and provider ID, in the order the daemon lists them.
  const tools = {
    "Codex": ["codex.svg", "codex"],
    "Claude Code": ["claude-code.svg", "claude"],
    "Pi": ["pi.svg", "pi"],
    "Antigravity": ["antigravity.svg", "agy"],
    "T3 Code": ["t3-code.svg", "t3:codex"],
    "Ollama": ["ollama.svg", "ollama"],
  };
  const computers = { mac: ["Mac", "mac.svg"], linux: ["Linux", "linux.svg"], windows: ["Windows", "windows.svg"] };

  function el(tag, className, ...children) {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...children);
    return node;
  }
  function logo(file) {
    const image = el("img", "");
    image.src = new URL(file, icons).href;
    image.alt = "";
    return image;
  }

  function app(name, file) {
    const tile = el("span", "sp-tile", ...(file ? [logo(file)] : []));
    const node = el("div", "sp-app", tile, el("span", "sp-name", name));
    node.dataset.name = name;
    if (!file) node.classList.add(name === "Your AI" ? "sp-empty" : "sp-other");
    return node;
  }

  function renderReady(container, os, selected) {
    let root = container.querySelector(":scope > .sp-ready");
    const first = !root;
    if (first) {
      root = el("div", "setup-preview sp-ready",
        el("div", "sp-screen", el("div", "sp-computer"), el("div", "sp-apps")), el("div", "sp-stand"));
      root.setAttribute("role", "img");
      container.replaceChildren(root);
    }
    const [label, file] = computers[os] || ["Your computer"];
    const computer = root.querySelector(".sp-computer");
    if (computer.textContent !== label) {
      computer.replaceChildren(file ? logo(file) : el("span", "sp-monitor"), el("span", "", label));
    }

    const names = [...new Set(selected || [])].map((name) => tools[name] ? name : "Other AI");
    const wanted = !os ? ["Chrome"] : ["Chrome", ...(names.length ? names : ["Your AI"])];
    // Keep the tiles already shown so only a newly picked tool moves.
    const shown = new Map([...root.querySelectorAll(".sp-app")].map((node) => [node.dataset.name, node]));
    root.querySelector(".sp-apps").replaceChildren(...wanted.map((name) => {
      if (shown.has(name)) return shown.get(name);
      const node = app(name, name === "Chrome" ? "chrome.svg" : tools[name]?.[0]);
      if (!first && !reducedMotion.matches) {
        node.animate([{ opacity: 0, transform: "scale(.8)" }, { opacity: 1, transform: "none" }],
          { duration: 200, easing: "ease-out" });
      }
      return node;
    }));
    root.setAttribute("aria-label", label + " with Chrome and " + (names.join(", ") || "no AI tool chosen yet"));
  }

  function renderInstall(container, os) {
    const mac = os === "mac";
    const windows = os === "windows";
    const install = document.getElementById("install").textContent.trim();
    const build = mac ? "Darwin-arm64" : "Linux-x86_64";
    // [text, pause before it appears in ms, is a typed command]
    const script = [
      [install, 450, true],
      [`Downloading Aslan v0.1.7 for ${windows ? "Windows-x86_64" : build}...`, 450],
      ["Checking the download...", 850],
      ["Aslan is installed and set to start when you sign in.", 600],
      ["Opening the Aslan control panel...", 550],
    ];

    const cursor = el("span", "sp-cursor");
    const lines = script.map(([text, , typed]) => {
      if (!typed) return el("div", "sp-line", text);
      const prompt = windows ? el("span", "sp-prompt", String.raw`PS C:\Users\you> `) : mac ? el("span", "sp-prompt", "you@Mac ~ % ")
        : el("span", "sp-prompt", el("b", "sp-user", "you@computer"), ":", el("b", "sp-path", "~"), "$ ");
      return el("div", "sp-line", prompt, el("span", "sp-typed", text), el("span", "sp-rest"));
    });
    const last = el("div", "sp-line", "");
    const dots = el("span", "sp-dots", el("i", ""), el("i", ""), el("i", ""));
    const terminal = el("div", "sp-terminal " + (windows ? "sp-linux sp-windows" : mac ? "sp-mac" : "sp-linux"),
      el("div", "sp-bar", dots, el("span", "sp-title", windows ? "Windows PowerShell" : mac ? "you — -zsh" : "you@computer: ~")),
      el("div", "sp-output", ...lines, last));
    terminal.setAttribute("role", "img");
    terminal.setAttribute("aria-label", "Example " + (windows ? "PowerShell" : "Terminal")
      + ". The install command downloads and checks Aslan, enables startup at sign-in, and opens the Aslan control panel automatically.");

    const launched = el("div", "sp-launched",
      el("span", "sp-badge", "A"),
      el("span", "sp-launched-copy", el("b", "", "Aslan control panel opened"), el("small", "", "127.0.0.1:4311 · Starts at sign-in")),
      el("span", "sp-live", el("i", ""), "Ready"));

    const replay = el("button", "sp-replay", "↺ Replay");
    replay.type = "button";
    const foot = el("div", "sp-foot",
      el("span", "sp-caption", "One command installs, starts at login, and opens Chrome."),
      replay);

    const root = el("div", "setup-preview sp-install", terminal, launched, foot);
    container.replaceChildren(root);

    const wait = (task, delay) => timers.set(container, setTimeout(() => { if (root.isConnected) task(); }, delay));
    function finish() {
      last.append(cursor);
      cursor.classList.add("sp-idle");
      launched.classList.add("sp-launched-on");
      replay.classList.toggle("sp-shown", !reducedMotion.matches);
    }
    // Every line keeps its space from the start, so the window never changes size.
    function type(index, count) {
      const [text] = script[index];
      const typed = lines[index].querySelector(".sp-typed");
      typed.textContent = text.slice(0, count);
      lines[index].querySelector(".sp-rest").textContent = text.slice(count);
      typed.after(cursor);
      if (count < text.length) wait(() => type(index, count + 1), 24);
      else wait(() => show(index + 1), 280);
    }
    function show(index) {
      if (index === script.length) return finish();
      const [, pause, typed] = script[index];
      if (typed) {
        lines[index].classList.remove("sp-hidden");
        cursor.classList.add("sp-idle");
        lines[index].querySelector(".sp-typed").after(cursor);
        wait(() => { cursor.classList.remove("sp-idle"); type(index, 1); }, pause);
      } else {
        lines[index].before(cursor);
        cursor.classList.add("sp-floating");
        wait(() => {
          cursor.classList.remove("sp-floating");
          cursor.remove();
          lines[index].classList.remove("sp-hidden");
          show(index + 1);
        }, pause);
      }
    }
    function play() {
      replay.classList.remove("sp-shown");
      launched.classList.remove("sp-launched-on");
      cursor.className = "sp-cursor";
      script.forEach(([text, , typed], i) => {
        lines[i].classList.add("sp-hidden");
        if (typed) {
          lines[i].querySelector(".sp-typed").textContent = "";
          lines[i].querySelector(".sp-rest").textContent = text;
        }
      });
      show(0);
    }
    replay.onclick = () => { terminal.scrollIntoView({ block: "nearest" }); play(); };
    if (reducedMotion.matches) finish();
    else play();
  }

  window.renderSetupPreview = (container, stage, os, selected) => {
    clearTimeout(timers.get(container));
    if (stage === "install") renderInstall(container, os);
    else renderReady(container, os, selected);
  };
})();
