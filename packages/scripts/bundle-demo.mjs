// Compile the local playground directly from workspace sources, including ws.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const license = readFileSync(join(root, "packages/consumer/node_modules/ws/LICENSE"), "utf8");
await build({
  absWorkingDir: root,
  entryPoints: ["packages/scripts/demo-entry.mjs"],
  alias: { "@aslan/consumer": "./packages/consumer/src/index.ts" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  banner: { js: `/* ws license:\n${license} */\nimport {createRequire} from "node:module"; const require = createRequire(import.meta.url);` },
  outfile: join(process.argv[2], "demo.mjs"),
});
