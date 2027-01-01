// Exercise login, replay and removal on disposable hosted runners only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (
  process.env.GITHUB_ACTIONS !== "true" ||
  process.env.RUNNER_ENVIRONMENT !== "github-hosted"
) {
  console.error("Login tests require a disposable GitHub-hosted runner.");
  process.exit(2);
}
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const root = mkdtempSync(join(tmpdir(), "Aslan test "));
const home = join(root, "service state");
const cli = join(root, windows ? "aslan.exe" : "aslan");
copyFileSync(process.argv[2], cli);
const env = { ...process.env, ASLAN_HOME: home, ASLAN_NO_OPEN: "1" };
const registration = windows
  ? join(
      env.APPDATA,
      "Microsoft/Windows/Start Menu/Programs/Startup/dev.aslan.daemon.cmd",
    )
  : join(
      homedir(),
      mac
        ? "Library/LaunchAgents/dev.aslan.daemon.plist"
        : ".config/systemd/user/aslan.service",
    );
assert(
  !existsSync(registration),
  "Refusing to overwrite an existing login registration",
);
const run = (exe, args, vars = env) =>
  execFileSync(exe, args, {
    env: vars,
    encoding: "utf8",
    timeout: 45000,
    stdio: ["ignore", "pipe", "inherit"],
  });
const service = (action) => run(cli, ["service", action]);
const read = (name) => readFileSync(join(home, name), "utf8").trim();

async function until(condition, message) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await condition();
    if (result) return result;
    await delay(200);
  }
  throw new Error(message);
}

async function ready(previousPid) {
  return until(async () => {
    try {
      const { pid, webUrl } = JSON.parse(read("runtime.json"));
      if (
        !Number.isInteger(pid) ||
        pid <= 4 ||
        pid === previousPid ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(webUrl)
      )
        return;
      const response = await fetch(webUrl + "/api/overview", {
        headers: { "X-Aslan-Token": read("panel-token") },
        signal: AbortSignal.timeout(2000),
      });
      const data = await response.json();
      if (data.ok && data.pid === pid) return { pid, webUrl };
    } catch {
      /* The runtime file and listener are created separately. */
    }
  }, "No authenticated control panel for this service");
}

async function stopped({ pid, webUrl }) {
  await until(async () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    try {
      await fetch(webUrl, { signal: AbortSignal.timeout(1000) });
      return false;
    } catch {
      return true;
    }
  }, "Daemon or listener stayed up");
}

try {
  service("install");
  assert(existsSync(registration));
  const first = await ready();
  assert.match(service("status"), /RUNNING/i);
  service("install");
  const second = await ready();
  if (second.pid !== first.pid)
    assert.throws(() => process.kill(first.pid, 0), { code: "ESRCH" });
  const login = { ...process.env };
  delete login.ASLAN_HOME;
  delete login.ASLAN_NO_OPEN;
  if (windows) {
    process.kill(second.pid);
    await stopped(second);
    // Explorer launches the Startup file without a console or output pipes.
    execFileSync(env.ComSpec || "cmd.exe", ["/d", "/c", "call", registration], {
      env: login, stdio: "ignore", timeout: 30000,
    });
  } else if (mac) {
    run("plutil", ["-lint", registration]);
    run("launchctl", [
      "kickstart",
      "-k",
      "gui/" + process.getuid() + "/dev.aslan.daemon",
    ]);
  } else {
    run("systemctl", ["--user", "is-enabled", "aslan.service"]);
    run("systemctl", ["--user", "restart", "aslan.service"]);
  }
  const restarted = await ready(second.pid);
  for (const file of ["daemon.stdout.log", "daemon.stderr.log"]) {
    if (existsSync(join(home, file)))
      assert(!read(file).includes(read("panel-token")), "Panel secret logged");
  }
  service("uninstall");
  await stopped(restarted);
  assert(!existsSync(registration));
  assert.match(service("status"), /STOPPED/i);
  service("uninstall");
  console.log(
    "Startup, reinstall, login launcher, authenticated panel and shutdown passed",
  );
} finally {
  if (existsSync(registration)) service("uninstall");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
