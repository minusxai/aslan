// Agent script approvals are separate from Chrome host access and saved scripts.
import { POLICY, getPolicy, domainPattern } from "./lib/script-policy.js";

const byId = id => document.getElementById(id);
const mode = byId("agent-mode");
const input = byId("agent-domain");
const feedback = byId("rule-feedback");
const https = {origins:["https://*/*"]};
let policy;

async function render() {
  policy = await getPolicy();
  mode.value = policy.mode;
  const all = policy.mode === "all";
  const active = all || (policy.mode === "sites" && policy.allow.length > 0);
  byId("auto-bar").hidden = !active;
  byId("auto-label").textContent = all ? "Auto · All permitted sites" : "Auto · Selected sites";
  const permBadge = byId("count-permissions");
  if (permBadge) {
    permBadge.textContent = "Auto";
    permBadge.hidden = !active;
  }
  byId("mode-note").textContent = all
    ? "All agents can run code on permitted sites without asking, including localhost. Blocks still apply."
    : policy.mode === "sites" ? "Only allowed domains skip review. Other sites ask first."
    : "Each agent script needs approval. Allow rules are paused.";
  const broad = chrome?.permissions?.contains ? await chrome.permissions.contains(https) : false;
  byId("every-host").hidden = !all && !broad;
  byId("every-host").dataset.granted = String(broad);
  byId("every-host").textContent = broad
    ? "Remove access to all sites" : "Allow access to all secure sites";
  const list = byId("domain-list");
  list.replaceChildren();
  for (const kind of ["block", "allow"]) {
    for (const host of policy[kind]) {
      const row = document.createElement("div");
      row.className = "connect-meta";
      const label = document.createElement("span");
      label.textContent = (kind === "allow" ? "Allow · " : "Block · ") + host;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn-link-danger";
      remove.textContent = "Remove";
      remove.onclick = () => save({...policy, [kind]:policy[kind].filter(h => h !== host)});
      row.append(label, remove);
      list.append(row);
    }
  }
}

async function save(value) {
  feedback.textContent = "";
  try {
    await chrome.storage.local.set({[POLICY]:value});
    await render();
  } catch (err) {
    feedback.textContent = err.message;
  }
}

mode.onchange = () => save({...policy, mode:mode.value});
byId("stop-auto").onclick = () => save({...policy, mode:"ask"});
byId("every-host").onclick = async () => {
  try {
    const granted = byId("every-host").dataset.granted === "true";
    const changed = granted ? await chrome.permissions.remove(https) : await chrome.permissions.request(https);
    feedback.textContent = changed ? "" : "Site permissions unchanged.";
    await render();
  } catch (err) { feedback.textContent = err.message; }
};
byId("rule-form").onsubmit = async event => {
  event.preventDefault();
  try {
    const host = domainPattern(input.value);
    const kind = event.submitter.value;
    if (kind !== "allow" && kind !== "block") return;
    if (policy[kind].includes(host)) throw Error("That rule already exists.");
    if (kind === "allow" && host !== "localhost" && host !== "127.0.0.1") {
      const granted = await chrome.permissions.request({origins:["https://" + host + "/*"]});
      if (!granted) throw Error("Site access was declined.");
    }
    await save({...policy, [kind]:[...policy[kind], host]});
    input.value = "";
  } catch (err) { feedback.textContent = err.message; }
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[POLICY]) void render();
});
void render();
