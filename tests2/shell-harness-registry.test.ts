// =============================================================================
// Registry probe contract (registryGitRoots / scanGitRegistryRoots in
// src/tools/shell-harness.ts).
//
// A missing Git-for-Windows registry key is the NORMAL case: CHANGELOG v1.14.0
// ("absent registry key is normal") and docs/security-audit-2026-12-20.md both
// promise silence, and v1.14 shipped an empty catch for it. v1.24.0 turned that
// catch into reportError(), so every Windows start printed two
// `[orbloop:error]` lines. The probe now reports those misses with
// `expected: true` — recorded for diagnostics, never written to stderr — while
// a genuine failure (timeout kill, non-ENOENT spawn error) is still surfaced.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { GIT_REGISTRY_KEYS, scanGitRegistryRoots } from "../src/tools/shell-harness.js";
import { clearErrorReports, recentErrorReports } from "../src/util/error-report.js";

/** Reg.exe exits 1 for an absent key: execFileSync reports `status`, never `code`. */
const absentKeyError = (): never => {
  throw Object.assign(new Error("Command failed: reg query HKLM\\SOFTWARE\\GitForWindows /v InstallPath"), { status: 1, signal: null });
};

function captureStderr<T>(fn: () => T): { result: T; lines: string[] } {
  const orig = process.stderr.write;
  const lines: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  try {
    return { result: fn(), lines };
  } finally {
    (process.stderr as unknown as { write: typeof orig }).write = orig;
  }
}

function withVerboseErrors<T>(fn: () => T): T {
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  const oldDedupe = process.env.ORBLOOP_ERROR_DEDUPE_MS;
  delete process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_ERROR_DEDUPE_MS = "0";
  try {
    return fn();
  } finally {
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.ORBLOOP_ERROR_DEDUPE_MS; else process.env.ORBLOOP_ERROR_DEDUPE_MS = oldDedupe;
    clearErrorReports();
  }
}

test("absent Git for Windows keys are expected: no [orbloop:error] on stderr", () => {
  withVerboseErrors(() => {
    clearErrorReports();
    const queried: string[] = [];
    const { result, lines } = captureStderr(() => scanGitRegistryRoots({
      platform: "win32",
      sysRoot: "C:\\Windows",
      existsFile: () => true,
      exec: (_file, args) => { queried.push(args[1]); return absentKeyError(); },
    }));

    assert.deepEqual(result, [], "no InstallPath means no registry roots");
    assert.deepEqual(queried, [...GIT_REGISTRY_KEYS], "all keys are still probed (a later one may exist)");
    assert.equal(
      lines.filter((l) => l.includes("[orbloop:error]")).length,
      0,
      `absent registry keys must stay silent; got:\n${lines.join("")}`,
    );

    // Silent, not invisible: the miss stays in the diagnostic ring buffer.
    const recorded = recentErrorReports(50);
    assert.equal(recorded.length, 3, "one record per probed key");
    assert.ok(recorded.every((r) => r.expected === true), "records are marked expected");
    assert.ok(recorded.every((r) => r.code === "EXIT_1"), "a non-zero child exit has no `code`; reportError synthesises EXIT_<status>");
  });
});

test("a real registry probe failure is still reported", () => {
  withVerboseErrors(() => {
    clearErrorReports();
    const killed = (): never => {
      throw Object.assign(new Error("reg.exe did not finish within 4000ms"), { signal: "SIGTERM" });
    };
    const { result, lines } = captureStderr(() => scanGitRegistryRoots({
      platform: "win32",
      sysRoot: "C:\\Windows",
      existsFile: () => true,
      exec: killed,
    }));

    assert.deepEqual(result, []);
    const reported = lines.filter((l) => l.includes("[orbloop:error] tools.shell-harness:"));
    assert.equal(reported.length, 3, "a timeout is not an absence: every key failure is surfaced");
    assert.match(reported[0], /did not finish within 4000ms/);
    assert.ok(!recentErrorReports(50).some((r) => r.expected), "genuine failures are never marked expected");
  });
});

test("InstallPath values are parsed, deduped, and non-REG_SZ output is ignored", () => {
  const stdoutFor = (path: string): string =>
    "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    " + path + "\r\n\r\n";
  const roots = scanGitRegistryRoots({
    platform: "win32",
    sysRoot: "C:\\Windows",
    existsFile: () => true,
    exec: (_file, args) => {
      const key = args[1];
      if (key === GIT_REGISTRY_KEYS[0]) return stdoutFor("C:\\Program Files\\Git");
      if (key === GIT_REGISTRY_KEYS[1]) return stdoutFor("C:\\Program Files\\Git");
      return "ERROR: The system was unable to find the specified registry key or value.";
    },
  });
  assert.deepEqual(roots, ["C:\\Program Files\\Git"], "two identical keys yield one root; a miss yields none");
});

test("non-Windows and missing reg.exe short-circuit without probing", () => {
  let calls = 0;
  const exec = (): string => { calls++; return ""; };
  assert.deepEqual(scanGitRegistryRoots({ platform: "linux", existsFile: () => true, exec }), []);
  assert.deepEqual(scanGitRegistryRoots({ platform: "win32", sysRoot: "C:\\Windows", existsFile: () => false, exec }), []);
  assert.equal(calls, 0, "no reg.exe process is spawned when it cannot exist");
});
