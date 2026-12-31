// Simulated Slack, WhatsApp and Meet scenes. Replies are canned; nothing contacts Aslan or the apps shown.
// The only outside service is the browser's speech recognition (speech.js), started by an explicit click.
(() => {
  const examples = document.querySelector(".examples");
  const find = (selector) => examples.querySelector(selector);
  const tabs = [...examples.querySelectorAll(".example-tab")];
  const scenes = [...examples.querySelectorAll("article")];
  const rotate = find("#rotate");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  const demos = {
    slack: {
      time: "9:45 AM",
      asks: ["@aslan What should we tell customers?", "@aslan Summarize this channel."],
      replies: [
        [/summ|recap|catch|happen/i, "The last blue mug sold this morning. More arrive on Friday."],
        [/tell|say|reply|write|draft|answer|customer/i, "Here’s a draft: “We’re out of blue mugs until Friday. Want us to set one aside for you?”"],
        [/mug|stock|deliver|friday|when/i, "Blue mugs are sold out. The next delivery is on Friday."]
      ],
      fallback: "This is a demo, so I only know this channel. Try “@aslan Summarize this channel.”"
    },
    whatsapp: {
      time: "10:26",
      asks: ["@aslan Write a reply to Demis.", "@aslan What do we still need to know?"],
      replies: [
        [/need|know|missing|question/i, "The number of guests, the flavor and the pickup time."],
        [/summ|recap|catch|happen/i, "Demis wants a birthday cake for Saturday. You have room for one more order."],
        [/reply|write|draft|tell|say|answer|ask|demis/i, "Here’s a draft: “Hi Demis! We’d love to make your cake. How many guests are coming, and which flavor would you like?”"]
      ],
      fallback: "This is a demo, so I only know this chat. Try “@aslan Write a reply to Demis.”"
    },
    meet: {
      time: "2:17 PM",
      asks: ["@aslan What are the next steps?", "@aslan Summarize this call."],
      replies: [
        [/summ|recap|catch|notes|happen/i, "Dario is calling the supplier, and you’re sending the quote."],
        [/next|step|action|to.?do|task|who/i, "Dario calls the supplier today. You send the quote tomorrow."]
      ],
      fallback: "This is a demo, so I only know this call. Try “Aslan, what are the next steps?”"
    }
  };
  const answer = (demo, text) => demo.replies.find(([pattern]) => pattern.test(text))?.[1] || demo.fallback;

  function make(tag, className, ...children) {
    const element = document.createElement(tag);
    element.className = className;
    element.append(...children);
    return element;
  }
  function avatar(person) {
    if (person === "Aslan") {
      const image = make("img", "av bot");
      image.src = "./aslan.svg";
      image.alt = "";
      return image;
    }
    const cat = find(".cam.you").cloneNode();
    cat.className = "av you";
    return cat;
  }
  const dots = () => {
    const element = make("span", "dots", make("i", ""), make("i", ""), make("i", ""));
    element.setAttribute("aria-hidden", "true");
    return element;
  };
  // Everything typed or heard is added as text, never as HTML.
  const withMentions = (text) => text.split(/(^|[^\w])(@aslan\b)/i).map((part, i) => i % 3 === 2 ? make("span", "mention", part) : part);

  // Adds one message to a scene and returns the element that holds its text.
  function post(scene, person, ...content) {
    const kind = scene.className;
    const time = make("time", "", demos[kind].time);
    const body = make("div", "text", ...content);
    const name = make("b", "", person);
    const log = scene.querySelector("[role=log]");
    if (kind === "slack") {
      const badge = person === "Aslan" ? [make("small", "app", "APP"), " "] : [];
      log.append(make("div", "msg", avatar(person), make("div", "", name, " ", ...badge, time, body)));
    } else if (kind === "whatsapp") {
      if (person === "You") time.append(" ", make("i", "", "✓✓"));
      const spoken = make("span", "spoken", "You: ");
      log.append(make("div", "bubble " + (person === "You" ? "out" : "in"), person === "You" ? spoken : make("b", "from bot", person), body, time));
    } else log.append(make("div", "", name, " ", time, body));
    log.scrollTop = log.scrollHeight;
    return body;
  }
  function reply(scene, text, caption) {
    const body = post(scene, "Aslan", dots());
    setTimeout(() => {
      const result = answer(demos[scene.className], text);
      body.replaceChildren(result);
      if (caption) {
        addCaption("Aslan", result);
        say(scene, micWanted ? "Simulated reply from Aslan. Still listening." : "Simulated reply from Aslan. The microphone is off.");
      }
      suggest(scene);
      const log = scene.querySelector("[role=log]");
      log.scrollTop = log.scrollHeight;
    }, 1100);
  }

  // Composers
  function resize(field) {
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
    field.form.querySelector("[type=submit]").disabled = !field.value.trim();
  }
  function suggest(scene) {
    const field = scene.querySelector("textarea");
    const { asks } = demos[scene.className];
    if (field.value) return;
    field.value = asks[0];
    asks.push(asks.shift());
    resize(field);
  }
  const say = (scene, text, error = false) => {
    const status = scene.querySelector("[role=status]");
    status.classList.toggle("mic-error", error);
    status.textContent = text;
  };
  scenes.forEach((scene) => {
    const field = scene.querySelector("textarea");
    const log = scene.querySelector("[role=log]");
    field.value = "";
    suggest(scene);
    field.oninput = () => resize(field);
    field.onkeydown = (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      field.form.requestSubmit();
    };
    field.form.onsubmit = (event) => {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) return;
      post(scene, "You", ...withMentions(text));
      field.value = "";
      resize(field);
      field.focus({ preventScroll: true });
      if (/(^|[^\w])@aslan\b/i.test(text)) {
        say(scene, "Simulated reply from Aslan. Try another message.");
        reply(scene, text.replace(/@aslan\b/i, ""));
      } else say(scene, "Include @aslan in your message to get a reply.");
    };
    new ResizeObserver(() => {
      resize(field);
      log.scrollTop = log.scrollHeight;
    }).observe(scene);
  });
  find(".insert-mention").onclick = () => {
    const field = find(".slack textarea");
    field.focus({ preventScroll: true });
    const before = field.value.slice(0, field.selectionStart);
    field.setRangeText((/\S$/.test(before) ? " " : "") + "@aslan ", field.selectionStart, field.selectionEnd, "end");
    resize(field);
  };

  // Meet captions and microphone
  const meet = find(".meet");
  const captions = find(".captions");
  const lines = find(".lines");
  const sample = find(".sample");
  const mic = find(".mic");
  const cc = find(".cc");
  const micAsk = find(".mic-ask");
  let speech;
  let micWanted = false;
  let liveLine;
  let heardName = false;
  let sampleTimer;

  function addCaption(person, text) {
    const words = make("span", "", text);
    lines.append(make("div", "", avatar(person), make("p", "", make("b", "", person), words)));
    while (lines.children.length > 8) lines.firstElementChild.remove();
    lines.scrollTop = lines.scrollHeight;
    return words;
  }
  function hear(text, final) {
    text = text.trim();
    if (!text) return;
    if (!liveLine?.isConnected) liveLine = addCaption("You", "");
    liveLine.textContent = text;
    lines.scrollTop = lines.scrollHeight;
    if (final) finishCaption();
  }
  function finishCaption() {
    const text = liveLine?.textContent;
    liveLine = null;
    if (!text) return;
    // Speech services often spell the name differently.
    const name = /\b(?:aslan|azlan|aslam|as lan)\b[,.!?\s]*/i;
    const named = name.test(text);
    const request = text.replace(name, "").trim();
    if (!named && !heardName) return;
    // People pause after a name, so the next sentence can hold the request.
    heardName = named && !/\w{3}/.test(request);
    if (heardName) say(meet, "Aslan heard its name. Now ask a question.");
    else reply(meet, request, true);
  }
  function showMic(state) {
    meet.dataset.mic = state;
    mic.setAttribute("aria-label", state === "off" ? "Turn on microphone" : "Turn off microphone");
    sample.disabled = state !== "off";
  }
  function showCaptions(on) {
    captions.hidden = !on;
    cc.setAttribute("aria-pressed", String(on));
    lines.scrollTop = lines.scrollHeight;
  }
  function stopMic() {
    micAsk.hidden = true;
    if (!micWanted) return;
    micWanted = false;
    showMic("off");
    say(meet, "Microphone off.");
    speech?.stop();
  }
  function micFailed(message) {
    micWanted = false;
    liveLine = null;
    heardName = false;
    showMic("off");
    say(meet, message || "The microphone didn’t start. Try typing instead.", true);
  }
  function onState(state, message) {
    if (state === "error") {
      if (micWanted) micFailed(message);
    } else if (state === "off") {
      if (!micWanted) return;
      finishCaption();
      micWanted = false;
      showMic("off");
      say(meet, message || "Microphone off.");
    } else if (!micWanted) speech?.stop();
    else {
      showMic(state);
      say(meet, state === "listening" ? "Listening. Say “Aslan, what are the next steps?”" : "Starting the microphone…");
    }
  }
  mic.onclick = () => {
    if (micWanted) {
      finishCaption();
      heardName = false;
      stopMic();
    } else {
      micAsk.hidden = !micAsk.hidden;
      if (!micAsk.hidden) find(".mic-start").focus({ preventScroll: true });
    }
  };
  function closeMicAsk() {
    micAsk.hidden = true;
    mic.focus({ preventScroll: true });
  }
  find(".mic-cancel").onclick = closeMicAsk;
  micAsk.onkeydown = (event) => { if (event.key === "Escape") closeMicAsk(); };
  find(".mic-start").onclick = () => {
    closeMicAsk();
    clearTimeout(sampleTimer);
    liveLine = null;
    heardName = false;
    showCaptions(true);
    micWanted = true;
    onState("starting");
    try {
      speech ||= window.createDemoSpeech({
        onCaption: (text, final) => { if (micWanted) hear(text, final); },
        onState
      });
      speech.start();
    } catch {
      micFailed("Voice input isn’t available here. Try typing instead.");
    }
  };
  cc.onclick = () => showCaptions(captions.hidden);
  sample.onclick = () => {
    const words = sample.dataset.caption.split(" ");
    sample.disabled = true;
    liveLine = null;
    heardName = false;
    say(meet, "Playing a sample caption. The microphone is off.");
    const speak = (count) => {
      const final = count >= words.length;
      hear(words.slice(0, count).join(" "), final);
      if (final) sample.disabled = false;
      else sampleTimer = setTimeout(() => speak(count + 1), 180);
    };
    speak(reducedMotion.matches ? words.length : 1);
  };
  showMic("off");

  // Carousel
  let active = 0;
  let playing = false;
  let timer;
  function showExample(index) {
    if (index === active) return;
    stopMic();
    active = index;
    find("#example-url").textContent = tabs[index].dataset.url;
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-pressed", String(i === index));
      scenes[i].hidden = i !== index;
    });
  }
  function play(enabled) {
    playing = enabled;
    clearInterval(timer);
    rotate.textContent = playing ? "Ⅱ" : "▶";
    rotate.setAttribute("aria-label", playing ? "Pause examples" : "Play examples");
    if (playing && !document.hidden && !examples.hidden) {
      timer = setInterval(() => {
        // Hold still while someone is reading or using an example.
        if (!find(".conversations:is(:hover, :focus-within)")) showExample((active + 1) % tabs.length);
      }, 7000);
    }
  }
  tabs.forEach((tab, i) => tab.onclick = () => {
    play(false);
    showExample(i);
  });
  for (const type of ["pointerdown", "focusin", "input"]) {
    find(".conversations").addEventListener(type, () => { if (playing) play(false); });
  }
  rotate.onclick = () => play(!playing);
  reducedMotion.onchange = () => { if (reducedMotion.matches) play(false); };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopMic();
    play(playing);
  });
  window.addEventListener("pagehide", stopMic);
  window.addEventListener("hashchange", () => {
    if (examples.hidden) stopMic();
    play(playing);
  });
  // Never keep listening once the call has scrolled out of sight.
  new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) stopMic(); }).observe(examples);
  play(!reducedMotion.matches);
})();
