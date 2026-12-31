#!/usr/bin/env node
// Exercise the installed CLI and Chrome RPC client with two harnesses sharing
// a synthetic UUID. Everything, including the fake CLI tools, lives in a fresh home.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AslanRpcClient } from "../../apps/extension/lib/aslan-ws.js";

const id = "11111111-1111-4111-8111-111111111111";
const threadId = "pi:" + id;
const cli = resolve(process.argv[2]);

test("native threads require exact grants across discovery, resume and revocation", {timeout: 30000}, async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir().length > 65 ? "/tmp" : tmpdir()), "ant-"));
  const bin = join(home, ".local/bin");
  const env = { HOME: home, ASLAN_HOME: join(home, "state"), PATH: "/usr/bin:/bin",
    ASLAN_NO_OPEN: "1", ASLAN_OLLAMA_URL: "http://127.0.0.1:1" };
  const run = (...args) => execFileSync(cli, args, { cwd: home, env, timeout: 10000, encoding: "utf8" });
  const list = () => JSON.parse(run("ext", "threads", "--json"));
  let daemon, client;
  t.after(async () => {
    client?.close();
    if (daemon && daemon.exitCode === null && !daemon.signalCode) {
      const done = once(daemon, "exit");
      daemon.kill("SIGKILL");
      await done;
    }
    rmSync(home, { recursive: true, force: true });
  });

  function fixture(file, ...rows) {
    const path = join(home, file);
    mkdirSync(resolve(path, ".."), {recursive:true});
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  const timestamp = "2026-01-01T00:00:00Z";
  fixture(".pi/agent/sessions/--fixture--/session.jsonl",
    {type:"session", version:3, id, timestamp, cwd:home},
    {type:"model_change", provider:"fixture", modelId:"local", timestamp},
    {type:"message", message:{role:"user", content:"Pi question"}, timestamp});
  fixture(".claude/projects/fixture/" + id + ".jsonl",
    {type:"user", sessionId:id, cwd:home, message:{content:"Claude question"}, timestamp});
  assert.deepEqual(list(), [], "session files alone do not provide a runnable harness");
  mkdirSync(bin, {recursive:true});
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", {mode:0o755});
  writeFileSync(join(bin,"pi"), `#!/bin/sh
exec "${process.execPath}" "${home}/pi.mjs" "$@"
`, {mode:0o755});
  writeFileSync(join(home,"pi.mjs"), `
    import readline from "node:readline";
    const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
    if (!process.argv.includes("--session")) process.exit(0);
    const send = obj => console.log(JSON.stringify(obj));
    for await (const line of readline.createInterface({input:process.stdin})) {
      const msg = JSON.parse(line);
      if (msg.type === "get_state") send({type:"response", command:"get_state", success:true,
        data:{sessionId:"${id}", sessionFile, messageCount:1, model:{provider:"fixture",id:"local"}}});
      if (msg.type === "prompt") {
        send({type:"message_end", message:{role:"assistant",content:[{type:"text",text:"answer: "+msg.message}]}});
        send({type:"agent_settled",aborted:false});
      }
    }
  `);
  const ids = list().map(row => row.id).sort();
  assert.deepEqual(ids, ["claude:" + id, threadId]);
  assert.ok(run("ext", "threads").includes(threadId));
  daemon = spawn(cli, ["--web", "--web-port", "0"], {env, cwd:home, stdio:["ignore","pipe","ignore"]});
  let output = "", url;
  for await (const chunk of daemon.stdout.iterator({destroyOnReturn:false})) {
    output += chunk;
    const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+(?=\s)/);
    if (match) { url = new URL(match[0]); break; }
  }
  daemon.stdout.resume();
  assert.ok(url);
  const token = url.searchParams.get("token");
  const headers = {"X-Aslan-Token":token};
  const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const endpoint = url.origin + "/api/control/existing-threads";
  const owner = await (await fetch(endpoint, {headers})).json();
  assert.deepEqual(owner.threads.map(row => row.id).sort(), ids);
  assert.equal((await fetch(endpoint, {headers:{...headers, origin}})).status, 403);
  const overview = await (await fetch(url.origin + "/api/overview", {headers:{...headers, origin}})).json();
  assert.deepEqual(Object.keys(overview).sort(), ["bridgeName","ok","pid"]);

  async function connect() {
    client?.close();
    client = new AslanRpcClient({baseUrl:url.origin,token,reconnect:false});
    assert.ok((await client.connect()).ok);
  }
  const visible = async () => (await client.call("thread.list", {})).threads;
  const denied = tid => assert.rejects(client.call("turn.start", {threadId:tid,content:"blocked"}), {code:-32004});
  await connect();
  assert.deepEqual(await visible(), []);
  await denied(threadId);
  run("ext","allow-thread",threadId);
  await assert.rejects(visible);
  await connect();
  const shared = await visible();
  assert.deepEqual(shared.map(row => row.id), [threadId]);
  assert.equal(shared[0].model, "fixture/local");
  assert.equal(shared[0].title, "Pi question");
  assert.equal(shared[0].source, "existing");
  await denied("claude:" + id);
  const finished = new Promise(resolve => client.onNotification(({method,params}) => {
    if (method === "turn.event" && params.threadId === threadId &&
        ["turn.completed","turn.failed","turn.cancelled"].includes(params.type)) resolve(params);
  }));
  const turn = await client.call("turn.start", {threadId,content:"continue"});
  const event = await finished;
  assert.equal(event.turnId, turn.turnId);
  assert.equal(event.payload.text, "answer: continue");
  run("ext","disallow-thread",threadId);
  await assert.rejects(visible);
  await connect();
  assert.deepEqual(await visible(), []);
  await denied(threadId);
  assert.deepEqual(JSON.parse(run("ext","allowed-threads","--json")), []);
  assert.deepEqual(list().map(row => row.id).sort(), ids);
});

test("macOS desktop discovery with no standalone CLI on PATH", {skip:process.platform !== "darwin"}, t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "desktop-"));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {HOME:home, PATH:"/usr/bin:/bin", ASLAN_HOME:join(home,"state"),
    ASLAN_OLLAMA_URL:"http://127.0.0.1:1", ASLAN_NO_OPEN:"1"};
  const providers = () => execFileSync(cli, ["providers"], {cwd:home, env, encoding:"utf8", timeout:10000});
  mkdirSync(join(home, "Applications/Claude.app"), {recursive:true});
  const bundled = join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin");
  mkdirSync(bundled, {recursive:true});
  writeFileSync(join(bundled,"codex"), '#!/bin/sh\ncase "$1" in --version) echo desktop-fixture ;; login) exit 1 ;; esac\n', {mode:0o755});
  const detected = providers();
  assert.match(detected, /codex\s+detected\s+tools_only\s+desktop-fixture/);
  assert.match(detected, /Claude Desktop detected.*claude auth login/);
  const standalone = join(home, ".local/bin");
  mkdirSync(standalone, {recursive:true});
  writeFileSync(join(standalone,"codex"), '#!/bin/sh\necho standalone-fixture\n', {mode:0o755});
  assert.match(providers(), /codex\s+ready\s+tools_only\s+standalone-fixture/);
});
