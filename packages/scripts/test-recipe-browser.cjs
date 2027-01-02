// Run the generated USER_SCRIPT in Chromium with local DOM fixtures and a stub extension transport.
const { chromium } = require("playwright"),
  assert = require("node:assert/strict");
// Exercise the public demo without contacting the services it depicts.
async function checkDemo(browser, url, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(url);
    const demo = page.locator("#interactive-demo");
    const dialog = demo.locator('.layer[role="dialog"]');
    const tabs = demo.locator(".example-tab");
    await demo.locator('#rotate[aria-label="Play examples"]').waitFor();
    for (const [i, outcomes] of [["plan"], ["invite"], ["tasks", "review"]].entries()) {
      const tab = tabs.nth(i);
      await tab.click();
      const scene = demo.locator("article:visible");
      assert.match(await scene.locator("form textarea:visible").inputValue(), /@aslan/i);
      await scene.locator(".send:visible").click();
      for (const outcome of outcomes) {
        const link = scene.locator('[data-outcome="' + outcome + '"]').first();
        await link.click();
        await dialog.waitFor();
        assert.match(await dialog.innerText(), {
          plan: /mug/i, invite: /packaging|supplier/i, tasks: /quote/i, review: /supplier|quote/i,
        }[outcome]);
        assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        if (outcome === "tasks") {
          const tasks = dialog.getByRole("checkbox");
          assert.equal(await tasks.count(), 2);
          await tasks.first().check();
          await page.keyboard.press("Escape");
          await link.click();
          assert(await tasks.first().isChecked());
        }
        if (outcome === "invite" || outcome === "review") {
          await dialog.locator('[data-outcome="meeting"]').click();
          await dialog.waitFor();
          assert.match(await dialog.innerText(), /Google Meet/i);
          await dialog.getByRole("button", { name: "Back to event" }).click();
          assert.match(await dialog.innerText(), /Agenda/);
        }
        await dialog.locator('[aria-label="Close"]').click();
        await dialog.waitFor({ state: "hidden" });
        assert.equal(await tab.getAttribute("aria-pressed"), "true");
        assert(await link.isVisible());
      }
    }
    assert.equal(page.url(), url);
    assert.equal(page.context().pages().length, 1);
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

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
    const home = require("node:url").pathToFileURL(process.cwd() + "/docs/index.html").href;
    for (const width of [375, 1366]) await checkDemo(browser, home, width);
    // The public walkthrough must also work before setup or site access.
    const site = await browser.newPage({ viewport: { width: 375, height: 800 } });
    const siteErrors = [];
    site.on("pageerror", e => siteErrors.push(e.message));
    await site.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async text => { window.copied = text; } },
    }));
    await site.goto(home + "#recipes");
    await site.locator("#step-4").waitFor();
    assert.match(await site.textContent("#step-3"), /Always allow on specific sites/);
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
          assert.match(prompt, /^When /);
          assert.doesNotMatch(prompt, /approv/i);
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
