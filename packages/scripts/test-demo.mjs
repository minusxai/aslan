// Exercise an installed CLI with no workspace, pnpm or development server.
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("installed aslan --demo opens a loopback Notes example", { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "aslan-demo-test-"));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  });
  const cli = join(dir, "aslan");
  await copyFile(process.argv[2], cli);
  await symlink(process.execPath, join(dir, "node"));
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  await writeFile(join(dir, opener), '#!/bin/sh\necho "$1" > opened\n', { mode: 0o755 });

  // Deterministic OpenAI-compatible provider. The second request must carry
  // the result from the website tool before the model can finish its reply.
  let toolReturned = false;
  const model = createServer(async (req, res) => {
    if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    toolReturned = JSON.parse(body).messages.some(m => m.role === "tool" && m.content.includes("forest"));
    const message = toolReturned ? { role: "assistant", content: "Forest applied." } :
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function",
        function: { name: "page_set_theme", arguments: JSON.stringify({ theme: "forest" }) } }] };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: toolReturned ? "stop" : "tool_calls", message }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => model.close());
  const env = {
    PATH: dir, HOME: dir, ASLAN_HOME: join(dir, "state"), PORT: "0",
    HOST: "0.0.0.0", ASLAN_ORIGIN: "https://example.org",
    ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
    ASLAN_OPENAI_URL: `http://127.0.0.1:${model.address().port}/v1`, ASLAN_OPENAI_MODEL: "qa", ASLAN_OPENAI_KEY: "unused",
  };
  function run(...args) {
    const child = spawn(cli, args, { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    return child;
  }
  const cleanEnv = { ...env };
  delete cleanEnv.ASLAN_OPENAI_KEY;
  const intro = execFileSync(cli, ["init"], { cwd: dir, env: cleanEnv, encoding: "utf8" });
  assert.match(intro, /No ready provider/);
  assert.match(intro, /ollama pull llama3\.2/);
  assert.match(intro, /~\/Aslan\/extension/);
  assert.match(intro, /private URL/);
  assert.doesNotMatch(intro, /--demo|install-host/);
  const child = run("--demo");
  const exit = once(child, "exit");
  let output = "";
  let url;
  for await (const chunk of child.stdout) {
    output += chunk;
    url = output.match(/http:\/\/127\.0\.0\.1:\d+\/demo/)?.[0];
    if (url) break;
  }
  assert.ok(url, output);
  for (const path of ["/", "/demo", "/pair"]) {
    const response = await fetch(new URL(path, url));
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(body.length > 0);
    assert.match(body, /Approve Bridge/);
    assert.match(body, /Switch to a forest theme/);
  }
  const discovery = await (await fetch(new URL("/.well-known/aslan.json", url))).json();
  assert.equal(discovery.protocolVersion, "0.1");
  const state = await (await fetch(new URL("/api/state", url))).json();
  assert.deepEqual(state.models, []);
  assert.equal(state.origin, new URL(url).origin);

  const post = (path, origin, body) => fetch(new URL(path, url), {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
  assert.equal((await post("/api/pair/approve", "https://example.org", {})).status, 403);
  assert.equal((await post("/chat", state.origin, {model:"unknown"})).status, 400);
  assert.equal(discovery.requestedCapabilities.maxIsolationTier, "tools_only");
  // Pair with the actual bundled consumer and CLI.
  const add = run("add", state.origin, "--providers", "openai-http", "--yes");
  const paired = once(add, "exit");
  let lines = "";
  for await (const chunk of add.stdout) {
    lines += chunk;
    const userCode = lines.match(/Type code: (\S+)\n/)?.[1];
    if (userCode) {
      const approval = await fetch(new URL("/api/pair/approve", url), {
        method: "POST", headers: { "Content-Type": "application/json", Origin: state.origin },
        body: JSON.stringify({ userCode }),
      });
      assert.equal(approval.status, 200);
      lines = "";
    }
  }
  assert.deepEqual(await paired, [0, null]);
  const events = await fetch(new URL("/api/events", url), { signal: t.signal });
  const daemon = run("up");
  const stopped = once(daemon, "exit");
  for await (const _ of events.body) {
    const updated = await (await fetch(new URL("/api/state", url))).json();
    if (updated.models.length) break;
  }
  const connected = await (await fetch(new URL("/api/state", url))).json();
  assert.equal(connected.models[0].providerId, "openai-http");
  const replies = await fetch(new URL("/api/events", url), { signal: t.signal });
  const response = await post("/chat", state.origin, { ...connected.models[0], content: "Switch to a forest theme" });
  assert.equal(response.status, 200);
  let finished = false;
  for await (const _ of replies.body) {
    const view = await (await fetch(new URL("/api/state", url))).json();
    if (view.messages.some(m => m.content === "Forest applied.")) {
      assert.equal(view.theme, "forest");
      finished = true;
      break;
    }
  }
  assert.ok(finished && toolReturned);
  daemon.kill("SIGTERM");
  await stopped;
  assert.equal((await readFile(join(dir, "opened"), "utf8")).trim(), url);
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
  await assert.rejects(fetch(url));
});
