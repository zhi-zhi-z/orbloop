// bin/launch.js + bin/orbloop.js: the CLI shim spawns node + local tsx
// directly (no npx/cmd.exe/shell:true), so arguments are passed verbatim and
// DEP0190 shell-with-args cannot recur. It also must NOT chdir into the package
// directory: the agent's workspace is process.cwd().
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { buildTsxLaunch, buildSpawnOptions, tsxCliPath, replEntryPath } from "../bin/launch.js";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";

test("bin launch spec passes every argument verbatim to node + local tsx", () => {
  const tsx = tsxCliPath(REPO_ROOT);
  assert.equal(existsSync(tsx), true, "local tsx CLI must be installed");
  const weird = ["send", "session-1", "hello %PATH% & \"quoted\" \\tail\\", "", "two words"];
  const spec = buildTsxLaunch({ projectRoot: REPO_ROOT, args: weird, execPath: "C:/node/node.exe" });
  assert.equal(spec.command, "C:/node/node.exe");
  assert.deepEqual(spec.args, [tsx, replEntryPath(REPO_ROOT), ...weird], "no shell quoting or argument rewriting");
  const defaults = buildTsxLaunch({ projectRoot: REPO_ROOT });
  assert.equal(defaults.command, process.execPath);
  assert.deepEqual(defaults.args, [tsx, replEntryPath(REPO_ROOT)]);
});

test("bin script paths are absolute so a foreign cwd cannot shadow them", () => {
  // A relative "src/repl.ts" would resolve against the child cwd (the user's
  // project) once the shim stops chdir-ing into the package root.
  const spec = buildTsxLaunch({ projectRoot: REPO_ROOT });
  for (const p of [spec.args[0], spec.args[1]]) {
    assert.equal(isAbsolute(p), true, `script path must be absolute: ${p}`);
  }
  assert.equal(spec.args[1], join(REPO_ROOT, "src", "repl.ts"));
});

test("bin spawn options keep the caller's cwd (workspace) and never the package root", () => {
  const opts = buildSpawnOptions({ projectRoot: REPO_ROOT, baseEnv: { ...process.env } });
  assert.equal(opts.cwd, process.cwd(), "child cwd must be the user's directory, not the package dir");
  assert.equal(opts.shell, false);
  assert.equal(opts.stdio, "inherit");
});

test("bin/orbloop.js runs a non-interactive CLI command without shell/DEP0190", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-bin-"));
  const dataHome = join(root, "data");
  // Decoy entry point in the caller's cwd: a relative script path would run this.
  const decoy = join(root, "src");
  mkdirSync(decoy, { recursive: true });
  writeFileSync(join(decoy, "repl.ts"), "console.log('DECOY_REPL_RAN');\n");
  try {
    const child = spawn(process.execPath, [join(REPO_ROOT, "bin", "orbloop.js"), "sessions"], {
      cwd: root,
      env: isolatedProcessEnv({ ORBLOOP_DATA_HOME: dataHome, NO_COLOR: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = ""; let stderr = "";
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } reject(new Error(`bin smoke timeout\nSTDERR:\n${stderr.slice(-2000)}`)); }, 60_000);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("close", (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, `bin smoke failed\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    assert.match(stdout, /No sessions found/);
    assert.doesNotMatch(stdout, /DECOY_REPL_RAN/, "the package entry point must be used, not the caller's relative path");
    assert.doesNotMatch(stderr, /DEP0190|DeprecationWarning/);
  } finally {
    cleanupTempDir(root, "bin-launch");
  }
});
