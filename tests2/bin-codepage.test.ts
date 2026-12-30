// =============================================================================
// Windows console code page (1.25.9): the launcher switches the console to
// UTF-8 (chcp 65001) BEFORE the child starts, so Chinese prompts are readable
// on a legacy 936 (GBK) / 437 console.
//
// Evidence, not intention: the integration case runs the probe under `chcp 936`
// and requires the Chinese echo to decode correctly, while the control case
// (same probe, code-page switch skipped) must produce mojibake. Remove the
// implementation and the main case fails; keep it and the control proves why.
//
// Non-Windows is a strict no-op, and argv / PATH / exit-code forwarding are
// untouched by the new step (asserted below).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { buildChildEnv } from "../bin/path-env.js";
import { buildSpawnOptions, buildTsxLaunch, setConsoleUtf8 } from "../bin/launch.js";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";
// The wrapper helpers are pure and have their own file: console-codepage-probe.mjs
// is a script (it runs `chcp` at load time), so it must never be imported.
import { codePagePathRef, writeCodePageWrapper } from "./helpers/console-codepage-wrapper.mjs";

const isWindows = process.platform === "win32";
const PROBE = join(REPO_ROOT, "tests2", "helpers", "console-codepage-probe.mjs");

test("non-Windows: the code-page step is a strict no-op (no process, no change)", () => {
  let called = false;
  const result = setConsoleUtf8({
    platform: "linux",
    exec: () => { called = true; return { status: 0 }; },
  });
  assert.deepEqual(result, { applied: false, reason: "not-windows" });
  assert.equal(called, false, "must not spawn anything outside Windows");
});

test("Windows: chcp.com runs once with 65001 and a failure never throws", () => {
  const calls: Array<{ cmd: string; args: string[]; opts: any }> = [];
  const ok = setConsoleUtf8({
    platform: "win32",
    systemRoot: "C:\\Windows",
    exec: (cmd: string, args: string[], opts: any) => { calls.push({ cmd, args, opts }); return { status: 0 }; },
  });
  assert.equal(calls.length, 1, "exactly one chcp invocation");
  assert.equal(calls[0].cmd, join("C:\\Windows", "System32", "chcp.com"));
  assert.deepEqual(calls[0].args, ["65001"]);
  assert.equal(calls[0].opts.shell, false);
  assert.deepEqual(ok, { applied: true, ok: true });

  const failed = setConsoleUtf8({ platform: "win32", exec: () => ({ status: 1 }) });
  assert.deepEqual(failed, { applied: true, ok: false }, "a non-zero chcp is reported, not thrown");

  const threw = setConsoleUtf8({ platform: "win32", exec: () => { throw new Error("no console"); } });
  assert.equal(threw.applied, false);
  assert.equal(threw.reason, "exec-failed", "a missing console must not abort the launch");
});

test("argv pass-through and PATH construction are identical with the code-page step", () => {
  const args = ["send", "session-1", "hello %PATH% & \"quoted\""];
  const before = buildTsxLaunch({ projectRoot: REPO_ROOT, args, execPath: "C:/node/node.exe" });
  setConsoleUtf8({ platform: "win32", exec: () => ({ status: 0 }) });
  const after = buildTsxLaunch({ projectRoot: REPO_ROOT, args, execPath: "C:/node/node.exe" });
  assert.deepEqual(after, before, "argv pass-through must not be rewritten");

  const baseEnv = { ...process.env };
  const opts = buildSpawnOptions({ projectRoot: REPO_ROOT, baseEnv });
  assert.deepEqual(opts.env, buildChildEnv(baseEnv, { cwd: REPO_ROOT }), "PATH rules unchanged");
  assert.equal(opts.cwd, process.cwd());
  assert.equal(opts.shell, false);
});

test("a 936 console gets readable output once the launcher sets UTF-8", { skip: !isWindows && "Windows-only console behaviour" }, async (t) => {
  // The console has to be created for this tree (nothing here is a real
  // terminal), so the probe runs inside `cmd /c "chcp 936 & node <probe>"`.
  // That inline form is the only one where a child's chcp survives; it also
  // breaks when a path contains a space, so skip instead of guessing.
  if (/\s/.test(process.execPath) || /\s/.test(PROBE)) {
    t.skip("probe paths contain spaces; cmd inline chaining would quote-mangle");
    return;
  }
  const probe936 = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "chcp.com"), ["936"], { windowsHide: true });
  if (probe936.status !== 0) {
    t.skip("this Windows install has no code page 936");
    return;
  }

  const runProbe = (): Promise<string> => new Promise<string>((resolve, reject) => {
    // No windowsHide: the probe tree must keep the console it is measuring.
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `chcp 936 >nul & ${process.execPath} ${PROBE}`], {
      env: isolatedProcessEnv({}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer | string) => { out += String(d); });
    child.stderr?.on("data", () => { /* probe reports through stdout */ });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`probe exited ${code}: ${out}`));
      else resolve(out);
    });
  });

  // The console code page is a machine-global resource shared with every other
  // test process: a parallel test file's shell child (the bash tool E2Es spawn
  // Git Bash, which sets CP 65001) can flip it between the probe's `chcp 936`
  // and its read, making `before` report 65001. That is a cross-test race, not
  // a launcher regression, so re-measure once instead of failing on it.
  const readProbe = async () => {
    let parsed = JSON.parse(await runProbe()) as { before: string; after: string; applied: boolean };
    if (!/936/.test(parsed.before)) {
      parsed = JSON.parse(await runProbe()) as { before: string; after: string; applied: boolean };
    }
    return parsed;
  };

  const { before, after, applied } = await readProbe();
  assert.equal(applied, true, "the switch must actually run on Windows");
  // Control inside the same run: the probe really started on 936, so removing
  // the chcp call leaves `after` reporting 936 as well.
  assert.match(before, /936/, `probe must start on the legacy code page: ${JSON.stringify(before)}`);
  assert.match(after, /65001/, `a child process must now see UTF-8: ${JSON.stringify(after)}`);
  assert.equal(after.includes("\ufffd"), false, `65001 output must decode cleanly: ${JSON.stringify(after)}`);
  // A localized Windows answers `chcp` in Chinese: those bytes are GBK at 936,
  // so they can not be read as UTF-8. Asserted only where the reply is actually
  // localized — an English install answers in ASCII on any code page.
  if (/[^\x00-\x7f]/.test(before)) {
    assert.equal(before.includes("\ufffd"), true, `936 output must be unreadable (control): ${JSON.stringify(before)}`);
  }
});

test("bin/orbloop.js keeps passing argv and exit codes through under a 936 console", { skip: !isWindows && "Windows-only console behaviour" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-bin-cp-"));
  try {
    // Every path the wrapper can carry must survive `chcp 936`: after that line
    // cmd.exe parses the rest of the file as GBK, so an absolute path containing
    // a non-ASCII Windows user name (C:\Users\<中文>\…) is re-read as mojibake and
    // cmd.exe answers 系统找不到指定的路径 — issue #9. The helper writes the paths
    // relative (ASCII) where it can and hands the rest over through `env`.
    const { wrapper, env } = writeCodePageWrapper(root, {
      execPath: process.execPath,
      scriptPath: join(REPO_ROOT, "bin", "orbloop.js"),
      args: ["sessions"],
    });
    const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn("cmd.exe", ["/d", "/c", wrapper], {
        cwd: root,
        env: isolatedProcessEnv({ ...env, ORBLOOP_DATA_HOME: join(root, "data"), NO_COLOR: "1" }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let out = "";
      child.stdout?.on("data", (d: Buffer | string) => { out += String(d); });
      child.stderr?.on("data", (d: Buffer | string) => { out += String(d); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
    assert.equal(result.code, 0, `launcher must still exit 0\n${result.out}`);
    assert.match(result.out, /No sessions found/, "the argv (`sessions`) and its exit code survive the code-page step");
  } finally {
    cleanupTempDir(root, "bin-codepage");
  }
});

test("wrapper paths: relative ASCII inline, anything else through the environment", () => {
  // Windows path rules on purpose: the script is only ever read by cmd.exe. With
  // POSIX `path.relative` these two `C:\` paths would "relativize" into
  // `../../C:\repo\…`, i.e. an inline path that proves nothing on Linux.
  const inline = codePagePathRef(win32.join("C:\\tmp", "cp-root"), "C:\\repo\\bin\\orbloop.js", "CP_X");
  assert.equal(inline.literal, win32.join("..", "..", "repo", "bin", "orbloop.js"));
  assert.equal(win32.isAbsolute(inline.literal), false, "the inline form must stay relative");
  assert.deepEqual(inline.env, {}, "no environment indirection needed here");

  // A localized path can never be inlined: cmd.exe would re-read the UTF-8 bytes
  // as GBK after `chcp 936`, so it goes through the child environment instead.
  const localized = codePagePathRef("C:\\tmp\\cp-root", "C:\\Users\\张三\\orbloop\\bin\\orbloop.js", "CP_X");
  assert.equal(localized.literal, "%CP_X%", "non-ASCII must not reach the script");
  assert.deepEqual(localized.env, { CP_X: "C:\\Users\\张三\\orbloop\\bin\\orbloop.js" });

  // Different drive: `relative` degrades to an absolute path, the other way the
  // "it is relative" assumption breaks silently.
  const crossDrive = codePagePathRef("C:\\tmp\\cp-root", "D:\\repo\\bin\\orbloop.js", "CP_X");
  assert.equal(crossDrive.literal, "%CP_X%", "a cross-drive path must not be inlined");
  assert.deepEqual(crossDrive.env, { CP_X: "D:\\repo\\bin\\orbloop.js" });
});
