// The walkthrough illustrates local actions without running commands or changing grants.
const byId = (id) => document.getElementById(id);
const menu = byId("menu");
function showMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  byId("links").classList.toggle("open", open);
}
menu.onclick = () => showMenu(menu.getAttribute("aria-expanded") !== "true");
byId("links").onclick = () => showMenu(false);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") showMenu(false);
});

const steps = [
  ["Aslan CLI", "Install", "Your computer"],
  ["Aslan CLI", "Starts", "Control panel"],
  ["Aslan folder", "Load into", "Chrome"],
  ["Extension", "Pair once", "Aslan CLI"],
  ["Your agent", "Reply", "Chrome"],
];
const buttons = document.querySelectorAll(".steps button");
let current = 0;
function selectStep(index) {
  current = index;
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
  byId("mark").hidden = index !== 0;
  byId("local").querySelector("svg").toggleAttribute("hidden", index === 0);
  byId("remote").querySelector("svg").toggleAttribute("hidden", index === 2);
  byId("code-sample").hidden = index !== 2;
  byId("remote").classList.toggle("forest", index === 4);
}
buttons.forEach((button, i) => button.onclick = () => selectStep(i));
byId("next").onclick = () => selectStep((current + 1) % steps.length);
byId("back").onclick = () => selectStep(current - 1);
selectStep(0);

function showAudience() {
  const developer = ["#websites", "#example", "#permissions", "#how-it-works"].includes(location.hash);
  document.querySelectorAll("[data-chrome]").forEach(el => el.hidden = developer);
  document.querySelectorAll("[data-dev]").forEach(el => el.hidden = !developer);
  for (const link of document.querySelectorAll("#links a")) {
    if ((link.hash === "#websites") === developer) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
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
