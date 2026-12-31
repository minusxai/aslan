// Draws the picture beside the first two quick start steps. Nothing here runs a command.
// The Terminal text mirrors install.sh and the daemon's startup messages: update them together.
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

  function renderInstall(container, os, selected) {
    const mac = os === "mac";
    const windows = os === "windows";
    const command = (id) => document.getElementById(id).textContent.trim();
    const install = command("install");
    const start = command("bridge");
    const home = windows ? String.raw`C:\Users\you` : mac ? "/Users/you" : "/home/you";
    const build = mac ? "Darwin-arm64" : "Linux-x86_64";
    const ready = Object.keys(tools).filter((name) => selected?.includes(name)).map((name) => tools[name][1]);
    // [text, pause before it appears in ms, is a typed command]
    const script = windows ? [
      [install, 500, true],
      ["Downloading Aslan for Windows...", 450],
      ["Checking the download...", 900],
      ["Aslan is installed.", 500],
      [start, 1200, true],
      ["Local Control Panel: http://127.0.0.1:4311/?token=…", 900],
    ] : [
      [install, 500, true],
      [`Downloading Aslan v0.1.4 for ${build}...`, 450],
      ["Checking the download...", 1000],
      [`aslan-${build}.tar.gz: OK`, 450],
      ["Aslan is installed. To start it, run:", 550],
      ["  ~/.local/bin/aslan --web", 0],
      [`Leave Terminal open. In Chrome, load the extension from ${home}/Aslan/extension.`, 0],
      [start, 1200, true],
      [`Aslan daemon started (pid 4821, home: ${home}/.aslan, ready providers: [${ready.join(", ") || "…"}]).`, 900],
      // The real address ends in a private one-time token, so the picture leaves it out.
      ["Local Control Panel: http://127.0.0.1:4311/?token=…", 250],
    ];

    const cursor = el("span", "sp-cursor");
    const lines = script.map(([text, , typed]) => {
      if (!typed) return el("div", "sp-line", text);
      const prompt = windows ? el("span", "sp-prompt", `PS ${home}> `) : mac ? el("span", "sp-prompt", "you@Mac ~ % ")
        : el("span", "sp-prompt", el("b", "sp-user", "you@computer"), ":", el("b", "sp-path", "~"), "$ ");
      return el("div", "sp-line", prompt, el("span", "sp-typed", text), el("span", "sp-rest"));
    });
    const last = el("div", "sp-line", "");
    const dots = el("span", "sp-dots", el("i", ""), el("i", ""), el("i", ""));
    const terminal = el("div", "sp-terminal " + (windows ? "sp-linux sp-windows" : mac ? "sp-mac" : "sp-linux"),
      el("div", "sp-bar", dots, el("span", "sp-title", windows ? "Windows PowerShell" : mac ? "you — -zsh" : "you@computer: ~")),
      el("div", "sp-output", ...lines, last));
    terminal.setAttribute("role", "img");
    terminal.setAttribute("aria-label", "Example Terminal. The install command downloads and checks Aslan, then says "
      + "“Aslan is installed”. The second command starts Aslan and opens its page.");
    const replay = el("button", "sp-replay", "↺ Replay");
    replay.type = "button";
    const root = el("div", "setup-preview sp-install", terminal, replay);
    container.replaceChildren(root);

    const wait = (task, delay) => timers.set(container, setTimeout(() => { if (root.isConnected) task(); }, delay));
    function finish() {
      last.append(cursor);
      cursor.classList.add("sp-idle");
      replay.classList.toggle("sp-shown", !reducedMotion.matches);
    }
    // Every line keeps its space from the start, so the window never changes size.
    function type(index, count) {
      const [text] = script[index];
      const typed = lines[index].querySelector(".sp-typed");
      typed.textContent = text.slice(0, count);
      lines[index].querySelector(".sp-rest").textContent = text.slice(count);
      typed.after(cursor);
      if (count < text.length) wait(() => type(index, count + 1), 28);
      else wait(() => show(index + 1), 300);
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
    if (stage === "install") renderInstall(container, os, selected);
    else renderReady(container, os, selected);
  };
})();
