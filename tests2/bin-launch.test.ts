// bin/launch.js + bin/orbloop.js: the CLI shim spawns node + local tsx
// directly (no npx/cmd.exe/shell:true), so arguments are passed verbatim and
// DEP0190 shell-with-args cannot recur.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTsxLaunch, tsxCliPath } from "../bin/launch.js";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";

test("bin launch spec passes every argument verbatim to node + local tsx", () => {
  const tsx = tsxCliPath(REPO_ROOT);
  assert.equal(existsSync(tsx), true, "local tsx CLI must be installed");
  const weird = ["send", "session-1", "hello %PATH% & \"quoted\" \\tail\\", "", "two words"];
  const spec = buildTsxLaunch({ projectRoot: REPO_ROOT, args: weird, execPath: "C:/node/node.exe" });
  assert.equal(spec.command, "C:/node/node.exe");
  assert.deepEqual(spec.args, [tsx, "src/repl.ts", ...weird], "no shell quoting or argument rewriting");
  const defaults = buildTsxLaunch({ projectRoot: REPO_ROOT });
  assert.equal(defaults.command, process.execPath);
  assert.deepEqual(defaults.args, [tsx, "src/repl.ts"]);
});

test("bin/orbloop.js runs a non-interactive CLI command without shell/DEP0190", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-bin-"));
  const dataHome = join(root, "data");
  try {
    const child = spawn(process.execPath, [join(REPO_ROOT, "bin", "orbloop.js"), "sessions"], {
      cwd: REPO_ROOT,
      env: isolatedProcessEnv({ ORBLOOP_DATA_HOME: dataHome, NO_COLOR: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = ""; let stderr = "";
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } reject(new Error(`bin smoke timeout\nSTDERR:\n${stderr.slice(-2000)}`)); }, 60_000);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, `bin smoke failed\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    assert.match(stdout, /No sessions found/);
    assert.doesNotMatch(stderr, /DEP0190|DeprecationWarning/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
