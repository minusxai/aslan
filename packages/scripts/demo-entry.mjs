// Entrypoint for the installed CLI. Rust replaces itself with this Node process.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { startHomeServer } from "../../apps/home/src/server.ts";

const dir = dirname(import.meta.dirname);
if (!/^aslan-demo-[a-f0-9-]{36}$/.test(basename(dir))) throw new Error("Run aslan --demo");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const handle = await startHomeServer({ host: "127.0.0.1" }).catch((error) => {
  console.error(error.code === "EADDRINUSE"
    ? `Port ${error.port} is busy. Stop the other server or run PORT=0 aslan --demo for a free port.`
    : `Could not start the playground: ${error.message}`);
  process.exit(1);
});
const url = `${handle.origin}/demo`;
console.log(`Aslan playground: ${url}
In another terminal, run aslan providers to find a ready provider.
Pair with aslan add ${handle.origin} and approve the code in the browser.
Confirm the grant in the terminal, then run aslan --web if the bridge is stopped. Press Ctrl+C to stop the playground.`);
if (process.env.ASLAN_NO_OPEN === undefined) {
  const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" });
  opener.on("error", () => console.error(`Open ${url} in your browser.`));
  opener.unref();
}

async function shutdown() {
  await handle.close();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
