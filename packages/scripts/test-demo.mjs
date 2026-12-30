// Exercise an installed CLI with no workspace, pnpm or development server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("installed aslan --demo opens a live loopback playground", { timeout: 20000 }, async (t) => {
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

  const env = {
    PATH: dir, HOME: dir, ASLAN_HOME: join(dir, "state"), PORT: "0",
    HOST: "0.0.0.0", ASLAN_ORIGIN: "https://example.org",
    ASLAN_OLLAMA_URL: "http://127.0.0.1:1",
    ASLAN_OPENAI_URL: "http://127.0.0.1:1", ASLAN_OPENAI_KEY: "unused",
  };
  function run(...args) {
    const child = spawn(cli, args, { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    return child;
  }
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
  for (const path of ["/demo", "/pair", "/app.js", "/styles.css", "/theme.css", "/copy.js", "/aslan.svg", "/dm-sans.woff2"]) {
    const response = await fetch(new URL(path, url));
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(body.length > 0);
    assert.doesNotMatch(body, /preview\.js/);
  }
  const discovery = await (await fetch(new URL("/.well-known/aslan.json", url))).json();
  assert.equal(discovery.protocolVersion, "0.1");
  const state = await (await fetch(new URL("/api/state", url))).json();
  assert.deepEqual(state.connections, []);
  assert.equal(state.origin, new URL(url).origin);

  // Use the actual bundled consumer and CLI pairing protocol, with no model requests.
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
    if (updated.connections.some((c) => c.online)) break;
  }
  const connected = await (await fetch(new URL("/api/state", url))).json();
  assert.equal(connected.connections[0].online, true);
  daemon.kill("SIGTERM");
  await stopped;
  assert.equal((await readFile(join(dir, "opened"), "utf8")).trim(), url);
  child.kill("SIGTERM");
  assert.deepEqual(await exit, [0, null]);
  await assert.rejects(fetch(url));
});
