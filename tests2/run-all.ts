// =============================================================================
// Cross-platform entry for `npm run test:tests2`.
// Discovers tests2/*.test.ts and hands the explicit file list to Node's test
// runner (which still isolates each file in its own child process). Avoids
// relying on shell glob expansion, which cmd.exe/PowerShell do not do.
// =============================================================================

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { REPO_ROOT, resolveTsxInvocation } from "./helpers/tsx-spawn.js";

const dir = path.join(REPO_ROOT, "tests2");
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => path.join(dir, f));

if (files.length === 0) {
  console.error("tests2: no *.test.ts found");
  process.exit(2);
}

const inv = resolveTsxInvocation();
if (!inv) {
  console.error("tests2: cannot find tsx; run `npm install` first");
  process.exit(2);
}

const r = spawnSync(inv.cmd, [...inv.prefix, "--test", ...files], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: process.env,
});
if (r.error) {
  console.error(r.error);
  process.exit(1);
}
process.exit(r.status ?? 1);
