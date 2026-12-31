// The walkthrough illustrates local actions without running commands or changing grants.
const byId = (id) => document.getElementById(id);

const os = byId("os");
const ai = byId("ai");
const platform = navigator.userAgentData?.platform || navigator.platform;
os.value = /Android|iPhone|iPad|CrOS/.test(navigator.userAgent) || (/mac/i.test(platform) && navigator.maxTouchPoints > 1)
  ? "other" : /mac/i.test(platform) ? "mac" : /Linux/.test(platform) ? "linux" : "other";

function updateSetup() {
  const mac = os.value === "mac";
  const selected = [...ai.querySelectorAll("input:checked")].map(input => input.value);
  const hints = [];
  if (selected.includes("Codex")) hints.push(mac ? "Aslan can find the Codex app on your Mac." : "Sign in to Codex in Terminal.");
  if (selected.includes("Claude Code")) hints.push("Claude Desktop also needs Claude Code.");
  if (selected.includes("Ollama")) hints.push("Open Ollama and download a model first.");
  if (selected.includes("T3 Code") || selected.includes("Antigravity")) hints.push("T3 Code and Antigravity need permission to work with files on your computer.");
  byId("ai-check").textContent = selected.length === 1 && selected[0] === "Ollama" ? "Ollama is running with a model." :
    selected.length === 1 && selected[0] !== "Other" ? "I’m signed in to " + selected[0] + " on this computer." : "My AI tools are ready on this computer.";
  byId("hint").textContent = os.value === "other" ? "You’ll need a Mac or Linux computer to install Aslan." :
    hints.join(" ") || "Aslan finds supported AI tools automatically.";
  byId("terminal-help").textContent = mac ? "Press Command + Space, type “Terminal” and press Return." : "Search your apps for “Terminal”.";
  const ready = os.value !== "other" && byId("chrome-ready").checked && byId("signed").checked;
  byId("next").disabled = current === 0 && !ready;
  buttons.forEach((button, index) => { button.disabled = index > 0 && !ready; });
}
ai.onchange = () => { byId("signed").checked = false; updateSetup(); };
os.onchange = updateSetup;
byId("checks").onchange = updateSetup;

const steps = [
  ["Your computer", "Runs", "Chrome"],
  ["Aslan", "Install", "Your computer"],
  ["Terminal", "Opens", "Aslan page"],
  ["Aslan folder", "Load into", "Chrome"],
  ["Aslan page", "Copy link", "Chrome"],
  ["Your AI", "Replies", "Chrome"],
];
const buttons = document.querySelectorAll(".steps button");
let current = 0;
function selectStep(index) {
  current = index;
  updateSetup();
  buttons.forEach((button, i) => {
    byId(button.getAttribute("aria-controls")).hidden = i !== index;
    if (i === index) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  });
  byId("back").disabled = index === 0;
  byId("next").textContent = index === steps.length - 1 ? "Start over" : "Next →";
  const [local, label, remote] = steps[index];
  byId("local-label").textContent = local;
  byId("edge-label").textContent = label;
  byId("remote-label").textContent = remote;
  byId("mark").hidden = index !== 1;
  byId("local").querySelector("svg").toggleAttribute("hidden", index === 1);
  byId("remote").querySelector("svg").toggleAttribute("hidden", index === 3);
  byId("code-sample").hidden = index !== 3;
  byId("remote").classList.toggle("forest", index === 5);
}
buttons.forEach((button, i) => button.onclick = () => selectStep(i));
byId("next").onclick = () => selectStep((current + 1) % steps.length);
byId("back").onclick = () => selectStep(current - 1);
selectStep(0);

function showAudience() {
  const developer = ["#websites", "#example", "#permissions", "#how-it-works"].includes(location.hash);
  document.querySelectorAll("[data-chrome]").forEach(el => el.hidden = developer);
  document.querySelectorAll("[data-dev]").forEach(el => el.hidden = !developer);
  if (["#websites", "#extension"].includes(location.hash)) window.scrollTo(0, 0);
  else if (location.hash) byId(location.hash.slice(1))?.scrollIntoView();
}
window.addEventListener("hashchange", showAudience);
showAudience();

byId("sdk").closest("details").addEventListener("toggle", async function () {
  const button = this.querySelector('[data-copy-target="sdk"]');
  if (!this.open || !button.disabled) return;
  try {
    const response = await fetch("./notes.mjs");
    if (!response.ok) throw Error();
    byId("sdk").textContent = await response.text();
    button.disabled = false;
  } catch {
    byId("sdk").textContent = "Use the download link above to open the source.";
  }
});

function bindSwitch(section, onChange) {
  const choices = document.querySelectorAll(`#${section} .switch button`);
  choices.forEach((button, index) => {
    button.onclick = () => {
      choices.forEach((choice) => choice.setAttribute("aria-pressed", String(choice === button)));
      onChange(index === 1);
    };
  });
}
const safeTitle = byId("tier-title").textContent;
const safeText = [...byId("tier-text").childNodes];
bindSwitch("permissions", (full) => {
  byId("host").classList.toggle("deny", !full);
  byId("tier-title").textContent = full ? "Local tools and workspace access" : safeTitle;
  const tier = document.createElement("code");
  tier.textContent = "controls_host";
  if (full) byId("tier-text").replaceChildren("Explicitly choosing a ", tier,
    " provider lets a site ask the agent to use its local tools. This can include editing files or running commands. Only grant it to a site you trust.");
  else byId("tier-text").replaceChildren(...safeText);
});
bindSwitch("how-it-works", (technical) => {
  for (const stage of document.querySelectorAll(".flow > div")) {
    const [simple, protocol] = stage.querySelectorAll("p");
    simple.hidden = technical;
    protocol.hidden = !technical;
  }
});

// These simulated tasks run entirely in the page. They never contact Aslan or the apps shown.
const examples = document.querySelector(".examples");
const tabs = examples.querySelectorAll(".example-tab");
const conversations = examples.querySelectorAll("article");
const rotate = byId("rotate");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let active = 0;
let playing = !reducedMotion.matches;
let timer;
let demoTimer;
function resetDemo(article) {
  clearTimeout(demoTimer);
  delete article.dataset.state;
  article.querySelector(".ask-status").textContent = "";
  article.querySelector(".draft")?.replaceChildren();
  const button = article.querySelector(".ask-button");
  button.textContent = "Ask Aslan";
  button.removeAttribute("aria-disabled");
}
function runDemo(article) {
  const status = article.querySelector(".ask-status");
  const button = article.querySelector(".ask-button");
  const draft = article.querySelector(".draft");
  const words = draft?.dataset.draft.split(" ") || [];
  article.dataset.state = "thinking";
  status.textContent = status.dataset.thinking;
  button.textContent = "Working…";
  // Keep focus on the button while it cannot be used.
  button.setAttribute("aria-disabled", "true");
  function finish() {
    article.dataset.state = "done";
    status.textContent = status.dataset.done;
    // The scene is a picture to screen readers, so announce the result here.
    const result = document.createElement("span");
    result.className = "spoken";
    result.textContent = " " + (draft?.dataset.draft || status.dataset.result);
    status.append(result);
    button.textContent = "↺ Reset";
    button.removeAttribute("aria-disabled");
  }
  function write(count) {
    article.dataset.state = "writing";
    draft.textContent = words.slice(0, count).join(" ");
    if (count < words.length) demoTimer = setTimeout(() => write(count + 1), 55);
    else finish();
  }
  demoTimer = setTimeout(() => {
    if (draft) write(reducedMotion.matches ? words.length : 1);
    else finish();
  }, 1200);
}
function showExample(index) {
  resetDemo(conversations[active]);
  active = index;
  byId("example-url").textContent = tabs[index].dataset.url;
  tabs.forEach((tab, i) => {
    tab.setAttribute("aria-pressed", String(i === index));
    conversations[i].hidden = i !== index;
  });
}
function playExamples(enabled) {
  playing = enabled;
  clearInterval(timer);
  rotate.textContent = playing ? "Ⅱ" : "▶";
  rotate.setAttribute("aria-label", playing ? "Pause examples" : "Play examples");
  if (playing && !document.hidden && !examples.hidden) {
    timer = setInterval(() => {
      // Hold still while someone is pointing at or tabbing through an example.
      if (!examples.querySelector(".conversations:is(:hover, :focus-within)")) showExample((active + 1) % tabs.length);
    }, 7000);
  }
}
tabs.forEach((tab, i) => tab.onclick = () => {
  playExamples(false);
  if (i !== active) showExample(i);
});
conversations.forEach((article) => article.querySelector(".ask-button").onclick = () => {
  playExamples(false);
  if (article.dataset.state === "done") resetDemo(article);
  else if (!article.dataset.state) runDemo(article);
});
rotate.onclick = () => playExamples(!playing);
reducedMotion.onchange = () => playExamples(!reducedMotion.matches);
document.addEventListener("visibilitychange", () => playExamples(playing));
window.addEventListener("hashchange", () => playExamples(playing));
playExamples(playing);
