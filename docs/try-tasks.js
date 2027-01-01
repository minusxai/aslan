// Interactive starter task picker and simulated preview for Quick Start step 4.
// Pure DOM, zero external requests; exposes window.renderTryTasks(left, right).
(() => {
  "use strict";

  const ICONS = {
    slack: '<path d="M9 4v16M15 4v16M4 9h16M4 15h16"/>',
    whatsapp: '<path d="M4 17a9 9 0 1 1 3 3l-5 2z"/><path d="M8 9h8M8 13h5"/>',
    meet: '<rect x="2" y="5" width="14" height="14" rx="3"/><path d="M16 10l6-4v12l-6-4"/>',
    email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M4 7l8 6 8-6"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    shield: '<path d="M12 2l8 3.5V11c0 5.2-3.4 9-8 11-4.6-2-8-5.8-8-11V5.5z"/><path d="M8.8 12l2.3 2.3 4.3-4.6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    people: '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c0-3.3 2.5-5.5 5.5-5.5s5.5 2.2 5.5 5.5M15.5 6.5a2.6 2.6 0 010 5M17.5 14c2 .6 3 2.2 3 5"/>',
    notes: '<path d="M5 7h14M5 12h14M5 17h9"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  };

  const TASKS = [
    { id: "slack", label: "Slack", icon: "slack" },
    { id: "whatsapp", label: "WhatsApp", icon: "whatsapp" },
    { id: "meet", label: "Meet", icon: "meet" },
    { id: "email", label: "Email", icon: "email" },
    { id: "calendar", label: "Calendar", icon: "calendar" },
  ];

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

  const ALERTS = {
    slack: {
      hostLabel: "app.slack.com", contextLabel: "#shop-floor", sender: "Sam", avatar: "SR", time: "10:12 AM",
      prompt: "When someone mentions @coconut in this Slack channel, notify me with their message and the thread context. Suggest a reply for me to review.",
      messageRest: " Can we promise Friday delivery or should we wait for the courier?",
      draftLines: ["Sam needs a delivery date before replying to a customer.",
        "“Let’s wait for the courier to confirm before we promise Friday.”"],
    },
    whatsapp: {
      hostLabel: "web.whatsapp.com", contextLabel: "Bakery team", sender: "Dario", time: "10:24",
      prompt: "When someone tags @coconut in this WhatsApp group, notify me with who asked and what they need. Suggest a short reply.",
      messageRest: " Can you cover the Saturday morning shift?",
      draftLines: ["Dario needs cover on Saturday morning.",
        "“What time does the shift start? I’ll check my calendar.”"],
    },
    meet: {
      hostLabel: "meet.google.com", contextLabel: "Launch sync", sender: "Maya",
      prompt: "When someone says “coconut” in this Google Meet, notify me using the live captions. Summarize the question and suggest what I could say.",
      messageRest: ", should we launch today if the payment tests are still running?",
      draftLines: ["Maya wants a decision on launching before payment tests finish.",
        "“Let’s wait for the results. When do we expect them?”"],
    },
  };

  function getTaskConfig(taskId) {
    const alert = ALERTS[taskId];
    if (alert) {
      const meet = taskId === "meet";
      const trigger = meet ? "coconut" : "@coconut";
      return {
        id: taskId,
        mode: "watch",
        promptLabel: "Paste into Aslan Chat",
        prompt: "Draft a script for my review with Auto-send off. " + alert.prompt + " Never reply on my behalf.",
        permsTitle: "Use the built-in trigger instead",
        permsParagraphs: [
          ["Open ", el("code", null, alert.hostLabel), meet ? " with captions on. " : ". ",
            "Choose a shared chat in Aslan and click ", el("strong", null, "Watch tab"),
            " to get alerts for ", el("code", null, meet ? "Aslan" : "@aslan"), "."],
          ["If you see ", el("strong", null, "Open Settings"), ", turn on ",
            el("strong", null, "Allow User Scripts"), " and approve access to this site when asked."],
          [meet ? "Only visible captions are watched. Your microphone stays private. " :
            "Only new visible messages in the watched tab are checked. ",
            "Click ", el("strong", null, "Stop"), " anytime."],
        ],
        preview: {
          ...alert,
          theme: taskId,
          watchBadge: meet ? "CC · Watching" : "Watching",
          mention: trigger,
          eventTitle: meet ? "“coconut” in captions" : "@coconut mention",
          eventMeta: alert.contextLabel + " · " + alert.sender,
          eventSnippet: trigger + alert.messageRest,
          safetyNote: "Only you decide whether to reply",
        },
      };
    }

    if (taskId === "calendar") {
      return {
        id: "calendar",
        mode: "chat",
        summaryParts: [
          "Paste into Aslan’s ",
          el("strong", null, "Chat"),
          " tab to draft a meeting invite and agenda — no extra Chrome permissions needed.",
        ],
        promptLabel: "Prompt to paste in Aslan Chat",
        prompt:
          "Draft a 30-minute Calendar invite for tomorrow at 2:00 PM called \"Supplier check-in\" with a 3-point agenda.",
        noteParts: [
          "Works right away in ",
          el("strong", null, "Chat"),
          " — nothing is saved or sent automatically. Copy the invite into your calendar when ready.",
        ],
      };
    }

    return {
      id: "email",
      mode: "chat",
      summaryParts: [
        "Paste into Aslan’s ",
        el("strong", null, "Chat"),
        " tab to draft a quick customer update — no extra Chrome permissions needed.",
      ],
      promptLabel: "Prompt to paste in Aslan Chat",
      prompt:
        "Write a short, warm email telling a customer their order will arrive Friday instead of Wednesday, ready to paste.",
      noteParts: [
        "Works right away in ",
        el("strong", null, "Chat"),
        " — nothing is sent automatically. Copy the finished draft into your email app when ready.",
      ],
    };
  }

  function buildWatchSource(preview) {
    const bar = el(
      "div",
      { className: `tt-source-bar tt-source-${preview.theme}` },
      el(
        "span",
        { className: "tt-source-title" },
        el("strong", null, preview.hostLabel),
        el("span", { className: "tt-source-sep", "aria-hidden": "true" }, "·"),
        el("span", { className: "tt-source-ctx" }, preview.contextLabel)
      ),
      el(
        "span",
        { className: "tt-watch-pill" },
        el("span", { className: "tt-watch-dot", "aria-hidden": "true" }),
        preview.watchBadge
      )
    );

    if (preview.theme === "slack") {
      return el(
        "div",
        { className: "tt-source tt-source-box-slack" },
        bar,
        el(
          "div",
          { className: "tt-source-body" },
          el(
            "div",
            { className: "tt-slack-msg" },
            el("span", { className: "tt-slack-av", "aria-hidden": "true" }, preview.avatar),
            el(
              "div",
              { className: "tt-slack-msg-body" },
              el("div", { className: "tt-slack-author" }, el("strong", null, preview.sender), el("time", null, preview.time)),
              el("div", { className: "tt-msg-line" }, el("span", { className: "tt-mention tt-mention-slack" }, preview.mention), preview.messageRest)
            )
          )
        )
      );
    }

    if (preview.theme === "whatsapp") {
      return el(
        "div",
        { className: "tt-source tt-source-box-whatsapp" },
        bar,
        el(
          "div",
          { className: "tt-source-body tt-wa-wall" },
          el(
            "div",
            { className: "tt-wa-bubble" },
            el("div", { className: "tt-wa-author" }, el("strong", null, preview.sender), el("time", null, preview.time)),
            el("div", { className: "tt-msg-line" }, el("span", { className: "tt-mention tt-mention-wa" }, preview.mention), preview.messageRest)
          )
        )
      );
    }

    return el(
      "div",
      { className: "tt-source tt-source-box-meet" },
      bar,
      el(
        "div",
        { className: "tt-source-body tt-meet-stage" },
        el(
          "div",
          { className: "tt-meet-caption" },
          el(
            "div",
            { className: "tt-meet-cap-head" },
            el("span", { className: "tt-cc-badge" }, "CC"),
            el("strong", null, preview.sender),
            el("span", { className: "tt-meet-nomic" }, "Visible captions only · No mic")
          ),
          el("div", { className: "tt-meet-cap-text" }, "“", el("span", { className: "tt-mention tt-mention-meet" }, preview.mention), preview.messageRest, "”")
        )
      )
    );
  }

  function buildWatchPreview(cfg, stage, onStageChange) {
    const p = cfg.preview;
    const isDrafted = stage === "drafted";

    const activityBtn = el(
      "button",
      {
        type: "button",
        className: "tt-mini-tab",
        "aria-pressed": String(!isDrafted),
        "data-preview-stage": "pending",
        onClick: () => onStageChange("pending", '.tt-mini-tab[data-preview-stage="pending"]'),
      },
      "Activity",
      !isDrafted ? el("span", { className: "tt-badge-count", "aria-label": "1 pending" }, "1") : null
    );

    const chatBtn = el(
      "button",
      {
        type: "button",
        className: "tt-mini-tab",
        "aria-pressed": String(isDrafted),
        "data-preview-stage": "drafted",
        onClick: () => onStageChange("drafted", '.tt-mini-tab[data-preview-stage="drafted"]'),
      },
      "Chat"
    );

    const aslanHeader = el(
      "div",
      { className: "tt-aslan-bar" },
      el(
        "span",
        { className: "tt-aslan-brand" },
        el("span", { className: "tt-aslan-mark", "aria-hidden": "true" }, "A"),
        el("strong", null, "Aslan")
      ),
      el(
        "div",
        { className: "tt-mini-tabs", role: "group", "aria-label": "Aslan preview tab" },
        activityBtn,
        chatBtn
      )
    );

    const pane = isDrafted
      ? el(
          "div",
          { className: "tt-aslan-pane tt-pane-anim" },
          el(
            "div",
            { className: "tt-pane-top" },
            el("span", { className: "tt-pill tt-pill-mint" }, "Suggested reply"),
            el(
              "button",
              {
                type: "button",
                className: "tt-reset-btn",
                onClick: () => onStageChange("pending", ".tt-approve-btn"),
              },
              "↺ Replay"
            )
          ),
          el(
            "div",
            { className: "tt-draft-bubble" },
            ...p.draftLines.map((line) => el("p", null, line))
          ),
          el(
            "div",
            { className: "tt-pane-foot" },
            icon("check"),
            el("span", null, p.safetyNote)
          )
        )
      : el(
          "div",
          { className: "tt-aslan-pane tt-pane-anim" },
          el(
            "div",
            { className: "tt-event-card" },
            el(
              "div",
              { className: "tt-event-top" },
              el("strong", null, p.eventTitle),
              el("span", { className: "tt-pill tt-pill-pending" }, "New alert")
            ),
            el("div", { className: "tt-event-meta" }, p.eventMeta),
            el("div", { className: "tt-event-snippet" }, `“${p.eventSnippet}”`),
            el(
              "div",
              { className: "tt-event-actions" },
              el("span", { className: "tt-event-hint" }, "To your agent only"),
              el(
                "button",
                {
                  type: "button",
                  className: "tt-approve-btn",
                  onClick: () => onStageChange("drafted", ".tt-reset-btn"),
                },
                "Approve & Send"
              )
            )
          )
        );

    return el(
      "div",
      { className: "tt-card tt-watch-card" },
      buildWatchSource(p),
      aslanHeader,
      pane
    );
  }

  function buildEmailPreview() {
    return el(
      "div",
      { className: "tt-card" },
      el(
        "div",
        { className: "tt-winbar" },
        el("span", { className: "tt-aslan-mark", "aria-hidden": "true" }, "A"),
        el("span", { className: "tt-winbar-title" }, "Aslan · Chat"),
        el("span", { className: "tt-pill tt-pill-mint" }, "Draft inside Aslan")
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
        icon("check"),
        el("span", null, "Not sent automatically · Copy into your email")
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
        el("span", { className: "tt-aslan-mark", "aria-hidden": "true" }, "A"),
        el("span", { className: "tt-winbar-title" }, "Aslan · Chat"),
        el("span", { className: "tt-pill" }, "Draft inside Aslan")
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
            el("div", { className: "tt-cal-sub" }, "Ready-to-paste invite draft")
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
        icon("check"),
        el("span", null, "Not saved automatically · Copy into Calendar")
      )
    );
  }

  function renderTryTasks(left, right) {
    if (!left || !right) return;

    const state = {
      task: "slack",
      previewStage: {
        slack: "pending",
        whatsapp: "pending",
        meet: "pending",
      },
    };

    function renderPreview(focusSelector) {
      const cfg = getTaskConfig(state.task);
      let previewCard;
      let previewNote;

      if (cfg.mode === "watch") {
        const stage = state.previewStage[cfg.id] || "pending";
        previewCard = buildWatchPreview(cfg, stage, (nextStage, nextFocus) => {
          state.previewStage[cfg.id] = nextStage;
          renderPreview(nextFocus);
        });
        previewNote =
          stage === "pending"
            ? "Demo only. Try the alert to see a suggested reply."
            : "Demo only. Your draft stays in Aslan.";
      } else {
        previewCard = cfg.id === "calendar" ? buildCalendarPreview() : buildEmailPreview();
        previewNote = "Simulated example with made-up details. Nothing is sent.";
      }

      const rightRoot = el(
        "div",
        { className: "tt-right", "aria-label": "Simulated preview of the selected task" },
        previewCard,
        el("p", { className: "tt-preview-note" }, previewNote)
      );
      right.replaceChildren(rightRoot);

      if (focusSelector) {
        const target = right.querySelector(focusSelector);
        if (target) target.focus({ preventScroll: true });
      }
    }

    function renderLeft(focusSelector) {
      const cfg = getTaskConfig(state.task);

      const setupEl = el("h3", null, "Try a recipe");
      const intro = cfg.mode === "watch"
        ? el("p", { className: "tt-setup" }, "Get notified when someone needs you. You write the final reply.")
        : el("p", { className: "tt-setup" },
        "Use a shared chat or choose a recipe in ", el("strong", null, "New chat"),
        " if available.");

      const tabsEl = el(
        "div",
        { className: "tt-tabs", role: "group", "aria-label": "Choose a starter task" },
        ...TASKS.map((t) =>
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
                renderLeft(`.tt-tab[data-task="${t.id}"]`);
                renderPreview();
              },
            },
            icon(t.icon),
            t.label
          )
        )
      );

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

      let guideEl = null;
      let footerEl = null;

      if (cfg.mode === "watch") {
        guideEl = el(
          "ol",
          { className: "tt-steps" },
          el("li", null, cfg.id === "meet" ? "Turn on Meet captions. " : "",
            "Paste the prompt in Aslan Chat and change ", el("code", null, cfg.preview.mention), " if you like."),
          el("li", null, "Review the script before enabling it. Leave Auto-send off."),
          el("li", null, "When notified, open ", el("strong", null, "Activity"),
            ". Approve & Send shares the alert with your agent only.")
        );

        footerEl = el(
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
            ...cfg.permsParagraphs.map((parts) => el("p", null, ...parts))
          )
        );
      } else {
        guideEl = el("p", { className: "tt-summary" }, ...cfg.summaryParts);
        footerEl = el(
          "div",
          { className: "tt-note-card" },
          icon("shield"),
          el("p", null, ...cfg.noteParts)
        );
      }

      const leftRoot = el(
        "div",
        { className: "tt-left" },
        setupEl,
        intro,
        tabsEl,
        guideEl,
        promptCard,
        footerEl
      );
      left.replaceChildren(leftRoot);

      if (focusSelector) {
        const target = left.querySelector(focusSelector);
        if (target) target.focus({ preventScroll: true });
      }
    }

    renderLeft();
    renderPreview();
  }

  window.renderTryTasks = renderTryTasks;
})();
