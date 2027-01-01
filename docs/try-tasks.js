// Interactive starter task picker and simulated preview for Quick Start step 4.
// Pure DOM, zero external requests; exposes window.renderTryTasks(left, right).
(() => {
  "use strict";

  const FRUITS = [
    { id: "coconut", emoji: "🥥", label: "@coconut" },
    { id: "mango", emoji: "🥭", label: "@mango" },
    { id: "pineapple", emoji: "🍍", label: "@pineapple" },
    { id: "peach", emoji: "🍑", label: "@peach" },
  ];

  const ICONS = {
    email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M4 7l8 6 8-6"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    whatsapp: '<path d="M4 17a9 9 0 1 1 3 3l-5 2z"/><path d="M8 8h8M8 12h5"/>',
    meet: '<rect x="2" y="5" width="14" height="14" rx="3"/><path d="M16 10l6-4v12l-6-4"/>',
    slack: '<path d="M9 4v16M15 4v16M4 9h16M4 15h16"/>',
    shield: '<path d="M12 2l8 3.5V11c0 5.2-3.4 9-8 11-4.6-2-8-5.8-8-11V5.5z"/><path d="M8.8 12l2.3 2.3 4.3-4.6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    people: '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c0-3.3 2.5-5.5 5.5-5.5s5.5 2.2 5.5 5.5M15.5 6.5a2.6 2.6 0 010 5M17.5 14c2 .6 3 2.2 3 5"/>',
    notes: '<path d="M5 7h14M5 12h14M5 17h9"/>',
  };

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === "className") node.className = value;
        else if (key === "textContent") node.textContent = value;
        else if (key.startsWith("on") && typeof value === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, value === true ? "" : String(value));
        }
      }
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = ICONS[name] || "";
    return svg;
  }

  async function copyText(text, sourceEl, button) {
    const original = button.dataset.origLabel || button.textContent;
    button.dataset.origLabel = original;
    let copied = false;

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      try {
        const helper = document.createElement("textarea");
        helper.value = text;
        helper.setAttribute("readonly", "");
        helper.style.position = "fixed";
        helper.style.opacity = "0";
        helper.style.pointerEvents = "none";
        document.body.appendChild(helper);
        helper.select();
        copied = document.execCommand("copy");
        helper.remove();
      } catch {
        copied = false;
      }
    }

    if (copied) {
      button.textContent = "Copied";
      button.classList.add("tt-copied");
    } else if (sourceEl && window.getSelection) {
      const range = document.createRange();
      range.selectNodeContents(sourceEl);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "Selected";
    }

    clearTimeout(button._ttResetTimer);
    button._ttResetTimer = setTimeout(() => {
      button.textContent = original;
      button.classList.remove("tt-copied");
    }, 1800);
  }

  function getFruit(fruitId) {
    return FRUITS.find((f) => f.id === fruitId) || FRUITS[0];
  }

  function getTaskConfig(taskId, fruitId) {
    const fruit = getFruit(fruitId);

    if (taskId === "whatsapp" || taskId === "meet") {
      const meeting = taskId === "meet";
      return {
        id: taskId,
        summaryParts: [meeting
          ? "Try these sample notes or replace them with your own after a Google Meet call."
          : "Try this sample order, then copy the draft into WhatsApp when you’re happy with it."],
        promptLabel: "Prompt to paste",
        prompt: meeting
          ? "Turn these meeting notes into a short checklist with names and deadlines. Sam will call the supplier today. I’ll send the quote tomorrow."
          : "Draft a short WhatsApp reply to a customer who wants a birthday cake for Saturday. We have room for one more order. Ask about flavor and number of guests.",
        title: meeting ? "Google Meet follow-up" : "WhatsApp reply",
        example: meeting
          ? ["☐ Sam — Call the supplier today.", "☐ You — Send the quote tomorrow."]
          : ["We can make your cake for Saturday! What flavor would you like, and how many people will it serve? 🎂"],
      };
    }

    if (taskId === "calendar") {
      return {
        id: "calendar",
        summaryParts: [
          "Ask your AI to write a meeting invite — or draft a small page script to fill an open Google Calendar tab for you to check.",
        ],
        promptLabel: "Prompt to paste",
        prompt:
          "Draft a 30-minute Calendar invite for tomorrow at 2:00 PM called \"Supplier check-in\" with a 3-point agenda. If I have calendar.google.com open and allow it, fill in the draft for me to review instead of saving or sending it.",
        permsTitle: "Permissions if filling Google Calendar",
        permsParagraphs: () => [
          [
            "Text drafts work right away. Filling an open tab is something you ask your AI to do with a browser script, not a built-in Calendar feature.",
          ],
          [
            "To let your AI fill ",
            el("code", null, "calendar.google.com"),
            ", allow that site in Aslan’s ",
            el("strong", null, "Connection"),
            " panel, turn on ",
            el("strong", null, "Allow User Scripts"),
            " under Aslan’s ",
            el("strong", null, "Details"),
            " in Chrome, and check ",
            el("strong", null, "Allow consumer tools"),
            " in ",
            el("strong", null, "Configure"),
            ". Review any script before approving it.",
          ],
        ],
      };
    }

    if (taskId === "slack") {
      return {
        id: "slack",
        summaryParts: [
          "A starter script prompt (not a built-in Slack bot): ask your AI to watch one open test tab for ",
          el("code", null, fruit.label),
          " and write a draft reply.",
        ],
        promptLabel: "Script prompt to paste",
        prompt:
          `Help me write a small Aslan user script for my open Slack test channel tab on app.slack.com. Watch only that test channel for ${fruit.label}, then draft a short reply in the message box for me to review before I send it. Don't set up a Slack bot, don't check other channels, and don't send messages automatically.`,
        testMessage: `${fruit.label} reply that Friday’s delivery is confirmed.`,
        permsTitle: "Chrome permissions needed for Slack",
        permsParagraphs: () => [
          [
            "This asks your AI to create a small browser script for your open Slack tab — Aslan does not ship a Slack bot.",
          ],
          [
            "Before trying it, allow ",
            el("code", null, "app.slack.com"),
            " in Aslan’s ",
            el("strong", null, "Connection"),
            " panel, turn on ",
            el("strong", null, "Allow User Scripts"),
            " under Aslan’s ",
            el("strong", null, "Details"),
            " in Chrome, and check ",
            el("strong", null, "Allow consumer tools"),
            " in ",
            el("strong", null, "Configure"),
            ". Review the script before approving it.",
          ],
        ],
      };
    }

    return {
      id: "email",
      summaryParts: ["Draft a quick customer update right in chat — no extra Chrome permissions needed."],
      promptLabel: "Prompt to paste",
      prompt:
        "Write a friendly email telling a customer their order will arrive on Friday instead of Wednesday. Keep it short, warm, and ready to paste into my email.",
      permsTitle: null,
      permsParagraphs: null,
    };
  }

  function buildDraftPreview(cfg) {
    return el("div", { className: "tt-card" },
      el("div", { className: "tt-winbar" },
        el("span", { className: "tt-winbar-title" }, cfg.title),
        el("span", { className: "tt-pill tt-pill-mint" }, "Draft")),
      el("div", { className: "tt-email-body" }, ...cfg.example.map(line => el("p", null, line)))
    );
  }

  function buildEmailPreview() {
    return el(
      "div",
      { className: "tt-card" },
      el(
        "div",
        { className: "tt-winbar" },
        el("span", { className: "tt-dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")),
        el("span", { className: "tt-winbar-title" }, "New message"),
        el("span", { className: "tt-pill tt-pill-mint" }, "Draft")
      ),
      el(
        "div",
        { className: "tt-email-meta" },
        el("div", { className: "tt-email-row" }, el("span", null, "To"), el("strong", null, "Sam Rivera <sam@example.com>")),
        el("div", { className: "tt-email-row" }, el("span", null, "Subject"), el("strong", null, "Update on your order — arriving Friday"))
      ),
      el(
        "div",
        { className: "tt-email-body" },
        el("p", null, "Hi Sam,"),
        el(
          "p",
          null,
          "Quick note that your order will now arrive on Friday instead of Wednesday. Sorry for the short delay — no action is needed on your end."
        ),
        el("p", null, "Thanks for your patience,", el("br"), "Juniper Pottery")
      ),
      el(
        "div",
        { className: "tt-email-foot" },
        el("span", { className: "tt-fake-btn", "aria-hidden": "true" }, "Send"),
        el("span", null, "Copy from Aslan into your email")
      )
    );
  }

  function buildCalendarPreview() {
    return el(
      "div",
      { className: "tt-card" },
      el(
        "div",
        { className: "tt-winbar" },
        el("span", { className: "tt-dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")),
        el("span", { className: "tt-winbar-title" }, "calendar.google.com"),
        el("span", { className: "tt-pill" }, "Draft")
      ),
      el(
        "div",
        { className: "tt-cal-body" },
        el(
          "div",
          { className: "tt-cal-head" },
          el("span", { className: "tt-cal-bar", "aria-hidden": "true" }),
          el(
            "div",
            null,
            el("div", { className: "tt-cal-title" }, "Supplier check-in"),
            el("div", { className: "tt-cal-sub" }, "Example invite draft to review")
          )
        ),
        el("div", { className: "tt-cal-row" }, icon("clock"), el("span", null, "Tomorrow · 2:00 – 2:30 PM (30 min)")),
        el(
          "div",
          { className: "tt-cal-row" },
          icon("people"),
          el(
            "div",
            { className: "tt-cal-guests" },
            el("span", { className: "tt-chip" }, "Maya Reed"),
            el("span", { className: "tt-chip" }, "Leo Park")
          )
        ),
        el(
          "div",
          { className: "tt-cal-row" },
          icon("notes"),
          el(
            "div",
            { className: "tt-cal-agenda" },
            el("strong", null, "Agenda"),
            el(
              "ul",
              null,
              el("li", null, "Confirm Friday’s delivery count"),
              el("li", null, "Review next month’s order"),
              el("li", null, "Agree on invoice timing")
            )
          )
        )
      ),
      el(
        "div",
        { className: "tt-email-foot" },
        el("span", { className: "tt-fake-btn", "aria-hidden": "true" }, "Save"),
        el("span", null, "Review before clicking Save")
      )
    );
  }

  function buildSlackPreview(fruitId, animateFruit) {
    const fruit = getFruit(fruitId);
    const mentionClass = animateFruit ? "tt-mention tt-pulse" : "tt-mention";

    return el(
      "div",
      { className: "tt-card" },
      el(
        "div",
        { className: "tt-slack-bar" },
        el(
          "span",
          { className: "tt-slack-ws" },
          el("span", { className: "tt-slack-badge", "aria-hidden": "true" }, "JP"),
          el("span", null, "app.slack.com")
        ),
        el("span", { className: "tt-slack-scope" }, "Open test tab")
      ),
      el(
        "div",
        { className: "tt-slack-chan" },
        el("strong", null, "🔒 #test"),
        el("span", null, "Example test channel")
      ),
      el(
        "div",
        { className: "tt-slack-feed" },
        el(
          "div",
          { className: "tt-slack-msg" },
          el("span", { className: "tt-slack-av", "aria-hidden": "true" }, "YO"),
          el(
            "div",
            { className: "tt-slack-msg-body" },
            el("div", { className: "tt-slack-author" }, el("strong", null, "You"), el("time", null, "10:12 AM")),
            el(
              "div",
              null,
              el("span", { className: mentionClass }, `${fruit.emoji} ${fruit.label}`),
              "reply that Friday’s delivery is confirmed."
            )
          )
        ),
        el(
          "div",
          { className: "tt-aslan-banner" },
          el("span", { className: "tt-aslan-dot", "aria-hidden": "true" }),
          el("span", null, `Example script spotted ${fruit.emoji} ${fruit.label} in this tab`)
        )
      ),
      el(
        "div",
        { className: "tt-slack-composer" },
        el(
          "div",
          { className: "tt-slack-composer-top" },
          el("span", null, "Message #test"),
          el("strong", null, `Draft for ${fruit.label}`)
        ),
        el(
          "div",
          { className: "tt-slack-draft" },
          "Hi team — Friday’s delivery is confirmed and on schedule. Let me know if anything changes before then."
        ),
        el(
          "div",
          { className: "tt-slack-composer-foot" },
          el("span", null, "Draft in box to check"),
          el("span", { className: "tt-slack-send-pill" }, "You press Send")
        )
      )
    );
  }

  function renderTryTasks(left, right) {
    if (!left || !right) return;

    const state = {
      task: "email",
      fruit: "coconut",
    };

    const taskIds = [
      { id: "email", label: "Customer email", icon: "email" },
      { id: "calendar", label: "Calendar invite", icon: "calendar" },
      { id: "slack", label: "Slack keyword", icon: "slack" },
      { id: "whatsapp", label: "WhatsApp", icon: "whatsapp" },
      { id: "meet", label: "Google Meet", icon: "meet" },
    ];

    function render(opts = {}) {
      const cfg = getTaskConfig(state.task, state.fruit);

      const setupEl = el(
        "p",
        { className: "tt-setup" },
        "Copy a prompt below. Open Aslan, click ",
        el("strong", null, "+ New Thread"),
        " → choose your AI and model → ",
        el("strong", null, "Create Thread"),
        ". Paste the prompt and click ",
        el("strong", null, "Send"),
        "."
      );

      const tabsEl = el(
        "div",
        { className: "tt-tabs", role: "group", "aria-label": "Choose a starter task" },
        ...taskIds.map((t) =>
          el(
            "button",
            {
              type: "button",
              className: "tt-tab",
              "aria-pressed": String(state.task === t.id),
              "data-task": t.id,
              onClick: () => {
                if (state.task === t.id) return;
                state.task = t.id;
                render({ focusSelector: `.tt-tab[data-task="${t.id}"]` });
              },
            },
            icon(t.icon),
            t.label
          )
        )
      );

      const summaryEl = el("p", { className: "tt-summary" }, ...cfg.summaryParts);

      let fruitsWrap = null;
      if (state.task === "slack") {
        fruitsWrap = el(
          "div",
          { className: "tt-fruits-wrap" },
          el("span", { className: "tt-fruits-label" }, "Keyword:"),
          el(
            "div",
            { className: "tt-fruits", role: "group", "aria-label": "Choose a Slack keyword fruit" },
            ...FRUITS.map((f) =>
              el(
                "button",
                {
                  type: "button",
                  className: "tt-fruit",
                  "aria-pressed": String(state.fruit === f.id),
                  "data-fruit": f.id,
                  onClick: () => {
                    if (state.fruit === f.id) return;
                    state.fruit = f.id;
                    render({ animateFruit: true, focusSelector: `.tt-fruit[data-fruit="${f.id}"]` });
                  },
                },
                `${f.emoji} ${f.label}`
              )
            )
          )
        );
      }

      const promptPre = el("pre", { className: "tt-prompt-text" }, cfg.prompt);
      const copyPromptBtn = el(
        "button",
        {
          type: "button",
          className: "tt-copy",
          onClick: (event) => copyText(cfg.prompt, promptPre, event.currentTarget),
        },
        "Copy"
      );

      const promptCard = el(
        "div",
        { className: "tt-prompt-card" },
        el(
          "div",
          { className: "tt-prompt-head" },
          el("span", { className: "tt-prompt-tag" }, cfg.promptLabel),
          copyPromptBtn
        ),
        promptPre
      );

      let testBox = null;
      if (state.task === "slack") {
        const testMsgCode = el("code", { className: "tt-test-msg" }, cfg.testMessage);
        const copyTestBtn = el(
          "button",
          {
            type: "button",
            className: "tt-copy tt-copy-light",
            onClick: (event) => copyText(cfg.testMessage, testMsgCode, event.currentTarget),
          },
          "Copy"
        );

        testBox = el(
          "div",
          { className: "tt-test-box" },
          el(
            "p",
            { className: "tt-test-desc" },
            el("strong", null, "Test in Slack: "),
            "open a private ",
            el("code", null, "#test"),
            " channel or a message to yourself, review and approve the script, then post:"
          ),
          el("div", { className: "tt-test-cmd" }, testMsgCode, copyTestBtn)
        );
      }

      let permsDetails = null;
      if (cfg.permsTitle && cfg.permsParagraphs) {
        permsDetails = el(
          "details",
          { className: "tt-perms-details" },
          el(
            "summary",
            { className: "tt-perms-summary" },
            el("span", { className: "tt-perms-label" }, icon("shield"), cfg.permsTitle)
          ),
          el(
            "div",
            { className: "tt-perms-body" },
            ...cfg.permsParagraphs().map((parts) => el("p", null, ...parts))
          )
        );
      }

      const app = { slack: "Slack", whatsapp: "WhatsApp Web", meet: "Google Meet" }[state.task];
      const recipe = app ? el(
        "details",
        null,
        el("summary", null, "Try the built-in " + app + " recipe"),
        el("p", null, "Open " + app + " in Chrome. In Aslan, choose a thread and click Watch tab. If prompted, turn on Allow User Scripts in Aslan’s Chrome extension details."),
        el("p", null, state.task === "meet"
          ? "Turn on captions in Meet and say “Aslan, what are the next steps?”"
          : "In a test chat, type “@aslan Can you draft a friendly welcome?” and send it."),
        el("p", null, "Open Events in Aslan. Review the match and click Approve & Send to get a draft in your thread. The recipe won’t post it for you.")
      ) : null;

      const leftRoot = el(
        "div",
        { className: "tt-left" },
        setupEl,
        tabsEl,
        recipe,
        summaryEl,
        fruitsWrap,
        promptCard,
        testBox,
        permsDetails
      );
      left.replaceChildren(leftRoot);

      const previewCard =
        state.task === "calendar"
          ? buildCalendarPreview()
          : state.task === "slack"
            ? buildSlackPreview(state.fruit, Boolean(opts.animateFruit))
            : cfg.example ? buildDraftPreview(cfg) : buildEmailPreview();

      const rightRoot = el(
        "div",
        { className: "tt-right", "aria-label": "Simulated preview of the selected task" },
        previewCard,
        el("p", { className: "tt-preview-note" }, "Simulated example with made-up details. Nothing is sent.")
      );
      right.replaceChildren(rightRoot);

      if (opts.focusSelector) {
        const target = left.querySelector(opts.focusSelector);
        if (target) target.focus({ preventScroll: true });
      }
    }

    render();
  }

  window.renderTryTasks = renderTryTasks;
})();
