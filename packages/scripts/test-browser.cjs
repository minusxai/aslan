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
  // Exercise a real chat without contacting a user's configured AI service.
  const model = require("node:http").createServer(async (req, res) => {
    if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const ok = JSON.parse(body).messages.some(m => m.content === "Hello from Chrome");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop",
      message: { role: "assistant", content: ok ? "Received your greeting" : "Unexpected request" } }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const child = spawn(
    join(root, process.platform === "win32" ? "aslan.exe" : "aslan"),
    ["--web", "--web-port", "0"],
    {
      cwd: home,
      env: {
        ...process.env,
        ASLAN_OPENAI_URL: `http://127.0.0.1:${model.address().port}/v1`,
        ASLAN_OPENAI_MODEL: "browser-test",
        ASLAN_OPENAI_KEY: "unused",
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
    const browserErrors = [];
    p.on("pageerror", err => browserErrors.push(err.name));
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
        document.querySelector("#status-label").textContent === "Connected",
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
        document.querySelector("#status-label").textContent === "Connected",
    );
    phase = "chat access and navigation";
    const tab = name => p.getByRole("tab", { name: new RegExp("^" + name) });
    assert.equal(await p.getByRole("tab").count(), 3);
    await p.getByText("Set up your agent", {exact:true}).first().waitFor();
    assert.equal(await p.locator("#btn-new-thread, #new-thread-form").count(), 0);
    phase = "Set up opens signed out";
    const openSetup = async () => {
      const [page] = await Promise.all([ctx.waitForEvent("page"), p.click("#btn-setup-agent")]);
      page.setDefaultTimeout(8000);
      await page.waitForURL(url.origin + "/#chats");
      return page;
    };
    const unsigned = await openSetup();
    await unsigned.locator("#chatsAuthGate").waitFor();
    assert(await unsigned.isHidden("#chatsContent"));
    await unsigned.close();
    const bootstrap = await ctx.newPage();
    await bootstrap.goto(url.href);
    await bootstrap.close();
    phase = "Set up opens signed in";
    const owner = await openSetup();
    owner.on("pageerror", err => browserErrors.push(err.name));
    owner.setDefaultTimeout(12000);
    await owner.locator("#chatsContent").waitFor();
    await owner.click("#tabShareExisting");
    await owner.locator("#shareExistingPanel").waitFor();
    await owner.click("#tabNewChat");
    console.log("Setup opens the correct local session, signed in and signed out, without a URL credential");
    const sharedChat = title => owner.locator(".chat-row.shared").filter({ hasText: title });
    const create = async title => {
      const option = owner.locator("#chatModelSelect option").filter({ hasText: "browser-test" });
      await option.waitFor({ state: "attached" });
      await owner.selectOption("#chatModelSelect", { label: await option.innerText() });
      await owner.fill("#chatTitleInput", title);
      await owner.click("#createChatBtn");
      await sharedChat(title).waitFor();
    };
    await create("Inbox");
    await p.locator("#composer-input").fill("Hello from Chrome");
    await p.click("#btn-send-thread");
    await p.getByText("Received your greeting", {exact:false}).first().waitFor();
    phase = "switch and revoke";
    await create("Planning");
    const switcher = p.locator("#chat-switcher-select");
    await switcher.waitFor();
    for (const title of ["Planning", "Inbox"]) {
      const choice = switcher.locator("option").filter({hasText: title});
      await switcher.selectOption({value: await choice.getAttribute("value")});
      assert.equal(await switcher.inputValue(), await choice.getAttribute("value"));
    }
    assert.equal(await owner.locator(".chat-row.shared").count(), 2);
    for (const title of ["Planning", "Inbox"]) {
      await sharedChat(title).getByRole("button", {name: "Unshare"}).click();
      await sharedChat(title).waitFor({state: "detached"});
    }
    await owner.close();
    await p.getByText("Set up your agent", {exact:true}).first().waitFor();
    assert(!/Received your greeting|Inbox|Planning/.test(await p.innerText("body")));
    await tab("Activity").click();
    await p.fill("#activity-search", "example");
    for (const filter of ["running", "scripts", "connections", "approvals", "all"]) {
      const chip = p.locator("#filter-activity-" + filter);
      await chip.click();
      assert.equal(await chip.getAttribute("aria-pressed"), "true");
    }
    await p.fill("#activity-search","");
    await p.click("#btn-new-script");
    await p.locator("#script-form").waitFor();
    await p.click("#btn-toggle-pipe-form");
    await p.locator("#pipe-card").waitFor();
    await p.click("#btn-close-pipe-card");
    await tab("Permissions").click();
    await p.locator("#agent-mode").waitFor();
    console.log("Script and stream forms, permission settings rendered");
    assert.deepEqual(browserErrors, []);
    console.log("Shared chat, reply, multiple chats, revocation and navigation passed");
    phase = "disconnect";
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
    model.close();
    if (ctx) await ctx.close();
    if (child.exitCode === null) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
})();
