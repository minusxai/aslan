#!/usr/bin/env node
// Exercise the installed CLI and Chrome RPC client with two harnesses sharing
// a synthetic UUID. Everything, including the fake CLI tools, lives in a fresh home.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { AslanRpcClient } from "../../apps/extension/lib/aslan-ws.js";

const isWin = process.platform === "win32";
const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
const system32 = join(systemRoot, "System32");
const realpath = realpathSync.native ?? realpathSync;
const providerCliPattern = /^(codex|claude|pi|agy|t3|ollama)(\.(exe|cmd|bat|com|ps1))?$/i;

const id = "11111111-1111-4111-8111-111111111111";
const threadId = "pi:" + id;
const cliArg = process.argv[2];
const cli = resolve(isWin && !existsSync(cliArg) && existsSync(`${cliArg}.exe`) ? `${cliArg}.exe` : cliArg);

function hasProviderCli(dirPath) {
  try {
    return readdirSync(dirPath).some(name => providerCliPattern.test(name));
  } catch {
    return true;
  }
}

test("native threads require exact grants across discovery, resume and revocation", {timeout: isWin ? 60000 : 30000}, async t => {
  const home = mkdtempSync(join(realpath(!isWin && tmpdir().length > 65 ? "/tmp" : tmpdir()), "ant-"));
  const bin = join(home, ".local", "bin");
  let env;
  if (isWin) {
    const tmp = join(home, "tmp");
    const appData = join(home, "AppData", "Roaming");
    const localAppData = join(home, "AppData", "Local");
    mkdirSync(tmp, { recursive: true });
    mkdirSync(appData, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    const nodeDir = dirname(process.execPath);
    const useNodeDir = !hasProviderCli(nodeDir);
    env = {
      HOME: home,
      USERPROFILE: home,
      ...(/^[A-Za-z]:/.test(home) ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      TEMP: tmp,
      TMP: tmp,
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      COMSPEC: process.env.ComSpec || process.env.COMSPEC || join(system32, "cmd.exe"),
      PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
      PATH: [bin, ...(useNodeDir ? [nodeDir] : []), system32].join(delimiter),
      ASLAN_HOME: join(home, "state"),
      ASLAN_NO_OPEN: "1",
      ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
    };
  } else {
    env = { HOME: home, ASLAN_HOME: join(home, "state"), PATH: "/usr/bin:/bin",
      ASLAN_NO_OPEN: "1", ASLAN_OLLAMA_URL: "http://127.0.0.1:1" };
  }
  const run = (...args) => execFileSync(cli, args, { cwd: home, env, timeout: isWin ? 20000 : 10000, encoding: "utf8" });
  const list = () => JSON.parse(run("ext", "threads", "--json"));
  let daemon, client;
  t.after(async () => {
    client?.close();
    if (daemon?.pid && daemon.exitCode === null && !daemon.signalCode) {
      const done = once(daemon, "exit");
      if (isWin) {
        try {
          execFileSync(join(system32, "taskkill.exe"), ["/PID", String(daemon.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          try { daemon.kill(); } catch {}
        }
      } else {
        daemon.kill("SIGKILL");
      }
      await done;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  const piScriptSource = `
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
  `;
  if (isWin) {
    writeFileSync(join(bin, "claude.cmd"), "@echo off\r\nexit /b 1\r\n");
    writeFileSync(join(bin, "pi.mjs"), piScriptSource);
    writeFileSync(join(bin, "pi.cmd"), `@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\pi.mjs" %*\r\n) ELSE (\r\n  "${process.execPath}" "%~dp0\\pi.mjs" %*\r\n)\r\n`);
  } else {
    writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", {mode:0o755});
    writeFileSync(join(bin,"pi"), `#!/bin/sh
exec "${process.execPath}" "${home}/pi.mjs" "$@"
`, {mode:0o755});
    writeFileSync(join(home,"pi.mjs"), piScriptSource);
  }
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
  const ownerToken = url.searchParams.get("token");
  assert.ok(typeof ownerToken === "string" && ownerToken.length > 0, "expected owner token");
  const ownerHeaders = {"X-Aslan-Token": ownerToken};
  const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const endpoint = url.origin + "/api/control/existing-threads";
  const owner = await (await fetch(endpoint, {headers: ownerHeaders})).json();
  assert.deepEqual(owner.threads.map(row => row.id).sort(), ids);
  assert.equal((await fetch(endpoint, {headers: {...ownerHeaders, origin}})).status, 403);

  const mintPairCode = async () => {
    const res = await fetch(url.origin + "/api/control/chrome-link", {method: "POST", headers: ownerHeaders});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const link = new URL(body.url);
    assert.equal(link.origin, url.origin);
    assert.equal(link.pathname, "/");
    const code = link.searchParams.get("token");
    assert.ok(typeof code === "string" && code.startsWith("pair_") && code.length > 5, "expected pair_ token");
    return code;
  };
  const exchange = async code => {
    const res = await fetch(url.origin + "/api/ext/pair", {method: "POST", headers: {"X-Aslan-Token": code}});
    return {status: res.status, body: await res.json().catch(() => null)};
  };
  const checkCred = (body, code) => {
    assert.equal(body?.ok, true);
    assert.ok(typeof body.token === "string" && body.token.startsWith("chrome_") && body.token.length > 7, "expected chrome_ token");
    assert.ok(body.token !== ownerToken && body.token !== code, "expected fresh chrome_ token");
    assert.ok(typeof body.id === "string" && body.id.length > 0, "expected chrome credential id");
    return body;
  };
  const pairChrome = async () => {
    const code = await mintPairCode();
    const res = await exchange(code);
    assert.equal(res.status, 200);
    return checkCred(res.body, code);
  };
  const assertWsDenied = async tok => {
    const c = new AslanRpcClient({baseUrl: url.origin, token: tok, probeBeforeConnect:false, reconnect: false});
    try { await assert.rejects(c.connect(), {code: -32001}); } finally { c.close(); }
  };

  // Race two exchanges for the same one-time pair code; only one may succeed.
  const raceCode = await mintPairCode();
  await assertWsDenied(raceCode);
  assert.equal((await exchange(ownerToken)).status, 401);
  const raced = await Promise.all([exchange(raceCode), exchange(raceCode)]);
  const won = raced.filter(r => r.status === 200 && r.body?.ok === true);
  const lost = raced.filter(r => r.status >= 400 && r.status < 500 && r.body?.ok !== true);
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  const cred = checkCred(won[0].body, raceCode);
  assert.equal((await exchange(cred.token)).status, 401);
  const chromeHeaders = {"X-Aslan-Token": cred.token};

  assert.ok([401, 403].includes((await fetch(endpoint, {headers: chromeHeaders})).status));
  const overviewRes = await fetch(url.origin + "/api/overview", {headers: chromeHeaders});
  assert.equal(overviewRes.status, 200);
  assert.deepEqual(Object.keys(await overviewRes.json()).sort(), ["bridgeName", "ok", "pid"]);
  const scriptsRes = await fetch(url.origin + "/api/ext/scripts", {headers: chromeHeaders});
  assert.equal(scriptsRes.status, 200);
  assert.equal((await scriptsRes.json()).ok, true);
  await assertWsDenied(ownerToken);

  async function connect(tok = cred.token) {
    client?.close();
    client = new AslanRpcClient({baseUrl: url.origin, token: tok, probeBeforeConnect:false, reconnect: false});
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

  // Owner revocation drops the active WS and rejects reconnect and HTTP reuse.
  const revokeRes = await fetch(url.origin + "/api/control/revoke-chrome", {
    method: "POST",
    headers: {...ownerHeaders, "Content-Type": "application/json"},
    body: JSON.stringify({id: cred.id}),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await revokeRes.json()).ok, true);
  await assert.rejects(visible);
  await assertWsDenied(cred.token);
  assert.ok([401, 403].includes((await fetch(url.origin + "/api/ext/scripts", {headers: chromeHeaders})).status));

  // Self-disconnect revokes only the caller's credential.
  const credA = await pairChrome();
  const credB = await pairChrome();
  assert.ok(credA.id !== credB.id && credA.token !== credB.token, "expected distinct chrome credentials");
  await connect(credA.token);
  const discRes = await fetch(url.origin + "/api/ext/disconnect", {
    method: "POST",
    headers: {"X-Aslan-Token": credA.token},
  });
  assert.equal(discRes.status, 200);
  assert.equal((await discRes.json()).ok, true);
  await assert.rejects(visible);
  await assertWsDenied(credA.token);
  assert.ok([401, 403].includes((await fetch(url.origin + "/api/ext/scripts", {headers: {"X-Aslan-Token": credA.token}})).status));
  assert.equal((await fetch(url.origin + "/api/ext/scripts", {headers: {"X-Aslan-Token": credB.token}})).status, 200);
  await connect(credB.token);
  assert.deepEqual(await visible(), []);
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
