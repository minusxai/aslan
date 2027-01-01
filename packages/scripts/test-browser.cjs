// Exercise the packaged extension and daemon in a temporary browser profile.
const { chromium } = require("playwright"),
  { spawn } = require("node:child_process"),
  { join } = require("node:path"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  { once } = require("node:events");
(async () => {
  const root = require("node:path").resolve(process.argv[2]),
    ext = join(root, "extension"),
    home = fs.mkdtempSync(join(require("node:os").tmpdir(), "profile test ")),
    dir = join(home, "state");
  const child = spawn(
    join(root, process.platform === "win32" ? "aslan.exe" : "aslan"),
    ["--web", "--web-port", "0"],
    {
      cwd: home,
      env: {
        ...process.env,
        ASLAN_NO_OPEN: "1",
        HOME: home,
        USERPROFILE: home,
        ASLAN_HOME: dir,
        ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let ctx,
    output = "",
    phase = "CLI launch";
  child.stderr.resume();
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("launch timeout")), 25000);
      child.stdout.on("data", (b) => {
        output += b;
        const m = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+(?=\s)/);
        if (m) {
          clearTimeout(timer);
          resolve(new URL(m[0]));
        }
      });
      child.on("exit", () => {
        clearTimeout(timer);
        reject(Error("CLI exited"));
      });
      child.on("error", reject);
    });
    phase = "control panel";
    const headers = { "X-Aslan-Token": url.searchParams.get("token") };
    assert.equal((await fetch(url, { redirect: "manual" })).status, 302);
    const { url: pair } = await (
      await fetch(url.origin + "/api/control/chrome-link", {
        method: "POST",
        headers,
      })
    ).json();
    assert(pair);
    phase = "Chromium startup";
    ctx = await chromium.launchPersistentContext(join(home, "chrome"), {
      channel: "chromium",
      headless: true,
      args: [
        "--disable-extensions-except=" + ext,
        "--load-extension=" + ext,
        "--no-first-run",
        "--remote-debugging-port=0",
      ],
    });
    phase = "extension startup";
    const sw =
      ctx.serviceWorkers()[0] ||
      (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
    const p = await ctx.newPage();
    p.setDefaultTimeout(12000);
    await p.goto(new URL("popup.html", sw.url()).href);
    // A fresh profile opens the form after the initial status request.
    // Toggling it during that request can close it before the first fill.
    phase = "waiting for pairing form";
    await p.locator("#connect-input").waitFor();
    phase = "entering pairing link";
    await p.fill("#connect-input", pair);
    await p.click("#btn-connect-submit");
    phase = "waiting for WebSocket";
    await p.waitForFunction(
      () =>
        document.querySelector("#status-label").textContent === "WS connected",
    );
    console.log("CLI, panel, extension, one-time pairing and WebSocket passed");
    phase = "replay";
    assert(
      !(
        await fetch(url.origin + "/api/ext/pair", {
          method: "POST",
          headers: { "X-Aslan-Token": new URL(pair).searchParams.get("token") },
        })
      ).ok,
    );
    phase = "reconnect";
    await p.reload();
    await p.waitForFunction(
      () =>
        document.querySelector("#status-label").textContent === "WS connected",
    );
    phase = "disconnect";
    await p.getByRole("button", { name: "Connection", exact: true }).click();
    p.on("dialog", (d) => d.accept());
    await p.click("#btn-disconnect");
    await p.waitForFunction(
      () =>
        document.querySelector("#status-label").textContent === "Disconnected",
    );
    console.log("Replay rejected, reconnect and disconnect passed");
    await p.close();
    phase = "detect extension from the local control panel";
    const panel = await ctx.newPage();
    panel.setDefaultTimeout(12000);
    await panel.goto(url.href);
    await panel.locator('#chromeSetup[data-state="ready"]').waitFor();
    assert.equal(await panel.locator("#copyChrome").isVisible(), false);
    phase = "request Chrome confirmation";
    await panel.click("#connectChrome");
    await panel.locator('#chromeSetup[data-state="waiting"]').waitFor();
    const port = fs.readFileSync(join(home, "chrome", "DevToolsActivePort"), "utf8").split("\n")[0];
    // Toolbar popups run outside Playwright's tab list. Drive the real
    // extension document through Chromium's temporary debugging endpoint.
    async function clickPopup(button) {
      const deadline = Date.now() + 10000;
      const popup = new URL("popup.html", sw.url()).href;
      while (Date.now() < deadline) {
        const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
        const target = targets.find(t => t.url.startsWith(popup));
        if (!target) {
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        const socket = new WebSocket(target.webSocketDebuggerUrl);
        try {
          await once(socket, "open", {signal: AbortSignal.timeout(3000)});
          const reply = once(socket, "message", {signal: AbortSignal.timeout(4000)});
          socket.send(JSON.stringify({
            id: 1, method: "Runtime.evaluate",
            params: { expression: `(() => {
              const b = document.getElementById("${button}");
              if (!b || b.disabled || !b.getClientRects().length) return false;
              setTimeout(() => b.click(), 0);
              return true;
            })()`, returnByValue: true }
          }));
          const [event] = await reply;
          if (JSON.parse(event.data).result?.result?.value) return;
        } finally { socket.close(); }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw Error("Extension confirmation did not appear");
    }
    phase = "cancel pairing";
    await clickPopup("btn-pair-cancel");
    await panel.locator('#chromeSetup[data-state="ready"]').waitFor();
    assert.equal(await sw.evaluate(async () =>
      (await chrome.storage.local.get("aslan_connected")).aslan_connected === true
    ), false);
    phase = "retry and confirm pairing";
    await panel.click("#connectChrome");
    await clickPopup("btn-pair-connect");
    await panel.locator('#chromeSetup[data-state="connected"]').waitFor();
    await panel.reload();
    await panel.locator('#chromeSetup[data-state="connected"]').waitFor();
    console.log("Extension detection, cancellation, confirmation and reload passed");
  } catch (e) {
    console.error("failed", phase, e.name);
    process.exitCode = 1;
  } finally {
    if (ctx) await ctx.close();
    if (child.exitCode === null) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
})();
