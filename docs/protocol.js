// The walkthrough illustrates local actions without running commands or changing grants.
const byId = (id) => document.getElementById(id);

const os = byId("os");
const ai = byId("ai");
const platform = navigator.userAgentData?.platform || navigator.platform;
os.value = /Android|iPhone|iPad|CrOS/.test(navigator.userAgent) || (/mac/i.test(platform) && navigator.maxTouchPoints > 1)
  ? "" : /^Win/i.test(platform) ? "windows" : /mac/i.test(platform) ? "mac" : /Linux/.test(platform) ? "linux" : "";

const unixInstall = byId("install").textContent;


function updateSetup() {
  const mac = os.value === "mac";
  const windows = os.value === "windows";
  const supported = windows || mac || os.value === "linux";
  document.querySelectorAll("[data-shell]").forEach(label => label.textContent = windows ? "PowerShell" : "Terminal");
  byId("install").textContent = windows ? "irm https://minusxai.github.io/aslan/install.ps1 | iex" : unixInstall;
  const executable = windows ? String.raw`& "$HOME\Aslan\aslan.exe"` : "~/.local/bin/aslan";
  byId("bridge").textContent = executable + " service install";
  byId("reopen").textContent = executable + " service open";
  byId("stop-service").textContent = executable + " service uninstall";
  byId("systemd-help").hidden = os.value !== "linux";
  ai.hidden = byId("checks").hidden = byId("next").hidden = !supported;
  byId("try-demo").hidden = supported;
  const selected = [...ai.querySelectorAll("input:checked")].map(input => input.value);
  if (current < 2) renderSetupPreview(byId("diagram"), stages[current][0], os.value, supported ? selected : []);
  const hints = [];
  if (selected.includes("Codex")) hints.push(mac ? "Aslan can find the Codex app on your Mac." : windows ? "Sign in to Codex in PowerShell." : "Sign in to Codex in Terminal.");
  if (selected.includes("Claude Code")) hints.push("Claude Desktop also needs Claude Code.");
  if (selected.includes("Ollama")) hints.push("Open Ollama and download a model first.");
  if (selected.includes("T3 Code") || selected.includes("Antigravity")) hints.push("T3 Code and Antigravity need permission to work with files on your computer.");
  const accounts = selected.filter(name => name !== "Ollama");
  const tools = accounts.length === 1 ? accounts[0] : "my AI tools";
  const signIn = "I’ve signed in to " + tools;
  byId("ai-check").textContent = !selected.includes("Ollama") ? signIn + "." :
    accounts.length ? signIn + " and started Ollama with a model." : "Ollama is running with a model.";
  byId("hint").textContent = !supported ?
    "Use a Mac, a Windows PC or a Linux computer to install Aslan, or try the demo here without installing anything." :
    !selected.length ? "Choose at least one AI tool you use on this computer." :
    hints.join(" ") || "Aslan finds supported AI tools automatically.";
  byId("terminal-help").textContent = windows ? "Open Start, type “PowerShell” and press Enter." : mac ? "Press Command + Space, type “Terminal” and press Return." : "Search your apps for “Terminal”.";
  const ready = supported && selected.length > 0 && byId("chrome-ready").checked && byId("signed").checked;
  byId("next").disabled = current === 0 && !ready;
  buttons.forEach((button, index) => { button.disabled = index > 0 && !ready; });
}
ai.onchange = () => { byId("signed").checked = false; updateSetup(); };
os.onchange = updateSetup;
byId("checks").onchange = updateSetup;

const stages = [
  ["ready"], ["install"], ["developer", "load", "folder"], ["copy", "paste"], ["try"]
];
const buttons = document.querySelectorAll(".steps button");
let current = 0;
let part = 0;
function selectStep(index, position = 0) {
  current = index;
  part = position;
  const stage = stages[index][part];
  const preview = byId("diagram");
  preview.replaceChildren();
  buttons.forEach((button, i) => {
    byId(button.getAttribute("aria-controls")).hidden = i !== index;
    if (i === index) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  });
  document.querySelectorAll("[data-stage]").forEach(el => el.hidden = el.dataset.stage !== stage);
  byId("back").disabled = index === 0;
  byId("next").textContent = stage === "try" ? "Start over" : "Next →";
  byId("progress").textContent = stages[index].length > 1 ? (part + 1) + " of " + stages[index].length : "";
  byId("folder-help").textContent = os.value === "windows" ?
    String.raw`In the folder window, press Alt+D, type %USERPROFILE%\Aslan and press Enter. Select extension and click Select Folder.` : os.value === "mac" ?
    "On a Mac, press ⌘ Shift H to open your home folder." : "Choose Home in the sidebar to find Aslan.";
  updateSetup();
  if (index === 2 || index === 3) renderChromeGuide(preview, stage, os.value);
  if (stage === "try") {
    byId("task-choices").replaceChildren();
    renderTryTasks(byId("task-choices"), preview);
  }
}
buttons.forEach((button, i) => button.onclick = () => selectStep(i));
byId("next").onclick = () => part + 1 < stages[current].length
  ? selectStep(current, part + 1) : selectStep((current + 1) % stages.length);
byId("back").onclick = () => part ? selectStep(current, part - 1)
  : selectStep(current - 1, stages[current - 1].length - 1);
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
