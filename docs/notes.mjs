// A single-user website. Run with Node 22+ and @aslan/consumer installed.
import { createServer } from "node:http";
import { once } from "node:events";
import { createAslanConsumer, FileConsumerStore } from "@aslan/consumer";

const server = createServer();
server.listen(Number(process.env.PORT ?? 4310), "127.0.0.1");
await once(server, "listening");
export const origin = "http://127.0.0.1:" + server.address().port;

// 1. Give the agent one app action. Validate the arguments in your handler.
let theme = "light";
const app = createAslanConsumer({
  appId: "notes", appName: "Notes", origin, maxIsolationTier: "tools_only",
  connectionTtlMs: 3600000,
  store: process.env.ASLAN_HOME_STATE_FILE ? new FileConsumerStore(process.env.ASLAN_HOME_STATE_FILE) : undefined,
  tools: [{
    name: "page_set_theme", access: "write", description: "Change the page theme",
    inputSchema: { type: "object", properties: { theme: { type: "string", enum: ["light", "forest"] } }, required: ["theme"] },
    handler(args) {
      if (!["light", "forest"].includes(args.theme)) throw Error("Unknown theme");
      theme = args.theme;
      return { theme };
    },
  }],
});

// 2. Mount the SDK on your server. For deployment use your public HTTPS origin,
// a signed-in account instead of "local", and scope all state to that account.
app.attachWebSocketServer(server);
let thread;
function state() {
  const connections = app.listConnections().filter(c => c.online && c.accountSubject === "local");
  const messages = thread ? app.listThreads(thread.connectionId).find(t => t.threadId === thread.threadId)?.messages : [];
  return { origin, theme, messages,
    models: connections.flatMap(c => c.providers.flatMap(p => p.models.map(m =>
      ({ connectionId: c.connectionId, providerId: p.id, model: m.id })))) };
}

server.on("request", async (req, res) => {
  try {
    if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end();
    if (await app.handleHttp(req, res)) return;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    if (req.method === "GET" && ["/", "/pair", "/demo"].includes(req.url.split("?")[0]))
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
    if (req.method === "GET" && req.url === "/api/state")
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(state()));
    if (req.method === "GET" && req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const update = () => res.write("data: " + JSON.stringify(state()) + "\n\n");
      const unsubscribe = app.subscribe(event => { if (event.type !== "wire.frame") update(); });
      res.on("close", unsubscribe);
      return update();
    }
    if (req.method !== "POST" || req.headers.origin !== origin) return res.writeHead(403).end();
    let data = "";
    for await (const chunk of req.setEncoding("utf8")) {
      data += chunk;
      if (data.length > 8192) return res.writeHead(413).end();
    }
    const body = JSON.parse(data);
    if (req.url === "/api/pair/approve") {
      const result = app.approvePairing(body.userCode, "local");
      return result.ok ? res.end() : res.writeHead(400).end(result.error);
    }
    // 3. Start a conversation and reuse it for follow-up questions.
    if (req.url !== "/chat") return res.writeHead(404).end();
    const selected = state().models.find(m => m.connectionId === body.connectionId &&
      m.providerId === body.providerId && m.model === body.model);
    if (!selected || !body.content?.trim()) return res.writeHead(400).end("Choose a model and enter a message.");
    if (!thread || Object.keys(selected).some(key => selected[key] !== thread[key]))
      thread = await app.createThread(selected);
    await app.sendTurn({ connectionId: selected.connectionId, threadId: thread.threadId, content: body.content });
    res.end();
  } catch (error) { res.writeHead(400).end(error.message); }
});

// A small browser client. Swap this part for your own UI.
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Notes · Aslan</title><link rel="icon" href="data:,">
<style>
body{margin:8vh auto;padding:0 5%;max-width:640px;font:17px/1.5 system-ui;color:#152044;background:#f3f6ff}
body[data-theme=forest]{color:#074c37;background:#d2f4df}
form{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0}input,select,button{font:inherit;border:1px solid #bbc6ea;border-radius:10px;padding:10px;min-width:0;max-width:100%}
input{flex:1 1 230px}button{background:#364dea;color:white;cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>Notes</h1><p id="status">Connecting…</p>
<details open id="pair"><summary>Pair this website</summary>
<p>Run <code>aslan add ${origin}</code> in a second terminal. Enter your code here, confirm in the terminal and run <code>aslan --web</code> if needed.</p>
<form id="approve"><input required placeholder="Pairing code" aria-label="Pairing code"><button>Approve Bridge</button></form></details>
<section hidden id="chat"><select aria-label="Model"></select><pre></pre>
<form><input required aria-label="Message" value="Switch to a forest theme"><button>Send</button></form>
<small></small></section><output role="status"></output>
<script>
const $ = selector => document.querySelector(selector);
new EventSource("/api/events").onmessage = event => {
  const {models, messages, theme} = JSON.parse(event.data);
  document.body.dataset.theme = theme;
  $("#status").textContent = models.length ? "Ready to chat" : "Waiting for an agent";
  $("#chat").hidden = !models.length;
  if (models.length) $("#pair").open = false;
  const previous = $("select").value;
  $("select").replaceChildren(...models.map(m => new Option(m.providerId + " / " + m.model, JSON.stringify(m))));
  if (models.some(m => JSON.stringify(m) === previous)) $("select").value = previous;
  $("pre").textContent = (messages || []).map(m => m.role + " · " + m.content).join("\\n");
  $("small").textContent = "Theme · " + theme;
};
async function post(event, path, body) {
  event.preventDefault();
  const response = await fetch(path, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)});
  $("output").textContent = response.ok ? (path === "/chat" ? "" : "Now confirm in your terminal.") : await response.text();
  if (response.ok) event.target.querySelector("input").value = "";
}
$("#approve").onsubmit = e => post(e, "/api/pair/approve", {userCode: $("#approve input").value});
$("#chat form").onsubmit = e => post(e, "/chat", {...JSON.parse($("select").value), content: $("#chat input").value});
</script>`;
console.log("Notes: " + origin + "/demo");
