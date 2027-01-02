// Run the generated USER_SCRIPT in Chromium with local DOM fixtures and a stub extension transport.
const { chromium } = require("playwright"),
  assert = require("node:assert/strict");
(async () => {
  const base = process.cwd() + "/apps/extension/lib/";
  const { BUILTIN_RECIPES, buildRecipeStopCode } = await import(
    require("node:url").pathToFileURL(base + "recipes.js")
  );
  const { buildUserScriptCode } = await import(
    require("node:url").pathToFileURL(base + "shim.js")
  );
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    // The public walkthrough must also work before setup or site access.
    const site = await browser.newPage({ viewport: { width: 375, height: 800 } });
    const siteErrors = [];
    site.on("pageerror", e => siteErrors.push(e.message));
    await site.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async text => { window.copied = text; } },
    }));
    await site.goto(require("node:url").pathToFileURL(process.cwd() + "/docs/index.html").href + "#recipes");
    await site.locator("#step-4").waitFor();
    for (const id of ["slack", "whatsapp", "meet", "email", "calendar"]) {
      await site.click('[data-task="' + id + '"]');
      await site.click("#task-choices .tt-copy");
      assert.equal(await site.evaluate(() => window.copied), await site.textContent(".tt-prompt-text"));
      if (["slack", "whatsapp", "meet"].includes(id)) {
        const picker = site.getByLabel("Agent name", { exact: true });
        assert.equal(await picker.inputValue(), id === "slack" ? "coconut" : "custom");
        for (const name of ["coconut", "mango", "kiwi", "peach", "nova"]) {
          await picker.selectOption(name === "nova" ? "custom" : name);
          if (name === "nova") {
            const field = site.getByLabel("Custom agent name");
            await field.fill("   ");
            assert(await site.isDisabled(".tt-copy"));
            await field.fill("@nova");
          }
          const trigger = id === "meet" ? name : "@" + name;
          await site.click(".tt-copy");
          const prompt = await site.evaluate(() => window.copied);
          assert(prompt.includes(trigger) && prompt.includes("[" + name + "]"));
          assert.match(prompt, /after I approve/i);
          assert.equal(await site.textContent(".tt-mention"), trigger);
          assert.equal(await site.textContent(".tt-reply strong"), "[" + name + "]");
          assert(!prompt.includes("notify me"));
        }
        await site.click(".tt-reset-btn");
        assert(await site.isVisible(".tt-reply"));
      } else {
        assert.equal(await site.locator(".tt-agent-name").count(), 0);
      }
      assert(await site.evaluate(() => document.body.scrollWidth <= innerWidth));
    }
    await site.click("#next");
    assert(await site.isVisible("#step-0"));
    await site.click('a[href="#recipes"]');
    assert(await site.isVisible("#step-4"));
    assert.deepEqual(siteErrors, []);
    await site.close();

    await Promise.all(
      BUILTIN_RECIPES.map(async (recipe, i) => {
        const p = await browser.newPage();
        const errors = [];
        p.on("pageerror", (e) => errors.push(e.message));
        p.setDefaultTimeout(5000);
        const msg = (n) =>
          [
            '<div data-qa="message_container" data-ts="' +
              n +
              '"><div data-qa="message-text">@aslan Draft reply ' +
              n +
              "</div></div>",
            '<div class="message-in" data-id="' +
              n +
              '"><span data-testid="msg-text">@aslan Draft reply ' +
              n +
              "</span></div>",
            '<div data-sender-name="Sam"><span class="ygicle">Aslan, draft reply ' +
              n +
              "?</span></div>",
          ][i];
        await p.route("**/*", (r) =>
          r.fulfill({
            contentType: "text/html",
            body:
              '<main id="main" role="region" aria-label="Captions">' +
              (i === 2 ? "" : msg(1)) +
              "</main>",
          }),
        );
        await p.goto("https://" + recipe.hostname + "/test");
        await p.evaluate(() => {
          window.events = [];
          window.chrome.runtime = {
            sendMessage: async (m) => {
              if (m.kind === "notify") events.push(m);
              return { ok: true, active: true };
            },
          };
        });
        await p.evaluate(
          buildUserScriptCode({
            id: recipe.scriptId,
            world: "USER_SCRIPT",
            code: recipe.code,
          }),
        );
        // Move past the initial history scan before introducing a new mention.
        await p.waitForTimeout(1000);
        const add = (n) =>
          p.evaluate(
            (html) =>
              document
                .querySelector("main")
                .insertAdjacentHTML("beforeend", html),
            msg(n),
          );
        await add(2);
        await p.waitForFunction(() => events.length > 0);
        await add(2);
        await p.waitForTimeout(1800);
        await p.evaluate(buildRecipeStopCode(recipe.scriptId));
        await add(3);
        await p.waitForTimeout(1800);
        const events = await p.evaluate(() => window.events);
        assert.deepEqual(errors, []);
        assert.equal(events[0].event, recipe.eventName);
        assert.equal(events.length, 1);
        assert.match(JSON.stringify(events[0]), /reply 2/);
      }),
    );
  } finally {
    await browser.close();
  }
})();
