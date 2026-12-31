// =============================================================================
// Issue #113 — the turn's auto-commit must not shout in a non-repo directory.
//
// A directory that is not a git repository is the normal shape of a trial run.
// The old code ran `git add -A` there anyway and reported the non-zero exit as
// `[orbloop:error] repl: Command failed: git add -A`, one line below `Saved`,
// every single turn. What is pinned here:
//   * a non-repo directory produces NO output at all: no `[orbloop:error]` line,
//     no commit line, no recorded failure — the repository is probed first;
//   * a real repository keeps committing exactly as before, with the same
//     `git: committed [orbloop] <summary>` system line, and stays silent when
//     the tree is already clean;
//   * the probe only swallows "not a git repository": when a repository is
//     there but git cannot answer (stripped PATH, dubious ownership), one
//     report still reaches the terminal — otherwise commits would stop and
//     nobody would ever hear about it.
// =============================================================================
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-autocommit-"));
process.env.ORBLOOP_DATA_HOME = HOME;
process.env.ORBLOOP_ERROR_DEDUPE_MS = "0"; // every report would print — a silent skip must stay silent

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;

const { clearErrorReports, recentErrorReports } = await import("../src/util/error-report.js");
const { noteScreenBlock } = await import("../src/tui/system-line.js");
const { cleanupTempDir } = await import("./helpers/test-cleanup.js");

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Capture everything the CLI would put on the terminal for one call. */
function captureOutput() {
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  const out: string[] = [];
  const err: string[] = [];
  (process.stdout as any).write = (chunk: unknown) => { out.push(String(chunk)); return true; };
  (process.stderr as any).write = (chunk: unknown) => { err.push(String(chunk)); return true; };
  return {
    out,
    err,
    restore() {
      (process.stdout as any).write = stdoutWrite;
      (process.stderr as any).write = stderrWrite;
    },
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Run one turn's auto-commit from `dir`, collecting stdout + stderr. */
function runAutoCommit(dir: string, input: string) {
  const cap = captureOutput();
  const prevCwd = process.cwd();
  try {
    process.chdir(dir);
    clearErrorReports();
    noteScreenBlock("system"); // the line lands right below `Saved`
    seam.autoCommitTurnProgress(input);
  } finally {
    process.chdir(prevCwd);
    cap.restore();
  }
  return { out: cap.out.join(""), err: cap.err.join(""), reports: recentErrorReports() };
}

test("#113 a directory that is not a git repository swallows nothing and prints nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-not-a-repo-"));
  try {
    writeFileSync(join(dir, "notes.txt"), "a trial folder\n", "utf-8");
    const r = runAutoCommit(dir, "写了一份试用笔记");
    assert.equal(r.err, "", "no [orbloop:error] line reaches the terminal");
    assert.equal(r.out, "", "the skip is silent: no commit line either");
    assert.deepEqual(r.reports, [], "the skip is not recorded as a failure");
    assert.equal(existsSync(join(dir, ".git")), false, "no repository was created as a side effect");
  } finally {
    cleanupTempDir(dir, "auto-commit non-repo");
  }
});

test("#113 a git repository still commits the turn's changes, and stays quiet when clean", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-auto-commit-repo-"));
  try {
    git(dir, ["init", "--quiet"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "orbloop test"]);
    // No background maintenance/gc: its detached child keeps a handle on the temp
    // repo on Windows, so the cleanup below would leave the directory behind.
    git(dir, ["config", "gc.auto", "0"]);
    git(dir, ["config", "maintenance.auto", "false"]);
    writeFileSync(join(dir, "trial.txt"), "first line\n", "utf-8");

    const r = runAutoCommit(dir, "add the trial file");
    assert.equal(r.err, "", "a working commit reports no error");
    assert.match(stripAnsi(r.out), /git: committed \[orbloop\] add the trial file/, "the success system line is unchanged");
    assert.deepEqual(r.reports, [], "a normal commit records no error report");
    assert.equal(git(dir, ["log", "-1", "--pretty=%s"]).trim(), "[orbloop] add the trial file");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "", "everything was staged and committed");

    // Second turn on a clean tree: nothing to record, so nothing is printed.
    const clean = runAutoCommit(dir, "nothing changed this time");
    assert.deepEqual([clean.out, clean.err], ["", ""], "a clean repository is silent too");
    assert.deepEqual(clean.reports, []);
  } finally {
    cleanupTempDir(dir, "auto-commit repo");
  }
});

test("#113 a probe failure that is NOT 'not a repo' still reports once", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-auto-commit-owned-"));
  const shim = mkdtempSync(join(tmpdir(), "ouro-git-shim-"));
  const savedPath = process.env.PATH;
  const fatal = "fatal: detected dubious ownership in repository at 'C:/work/proj'";
  try {
    writeFileSync(join(dir, "notes.txt"), "a real repo git refuses to inspect\n", "utf-8");
    // A stand-in for the cases that are NOT "no repository": here git exists and
    // answers, but refuses the repository (ownership/safe.directory). Silence
    // would mean "auto-commit stopped" with no trace at all.
    const gitPath = join(shim, process.platform === "win32" ? "git.cmd" : "git");
    writeFileSync(gitPath, process.platform === "win32"
      ? `@echo off\r\n1>&2 echo ${fatal}\r\nexit /b 128\r\n`
      : `#!/bin/sh\nprintf '%s\\n' "${fatal}" >&2\nexit 128\n`, "utf-8");
    if (process.platform !== "win32") chmodSync(gitPath, 0o755);
    process.env.PATH = `${shim}${delimiter}${savedPath ?? ""}`;

    const r = runAutoCommit(dir, "触发了被拒绝的仓库");
    assert.match(stripAnsi(r.err), /\[orbloop:error\] repl: /, "a repository we cannot read is worth one line");
    assert.match(stripAnsi(r.err), /dubious ownership/, "the line carries git's reason, not just 'Command failed'");
    assert.equal(r.out, "", "nothing was committed, so no commit line");
    assert.equal(r.reports.length, 1, "recorded exactly once (reportError dedupes the rest)");
  } finally {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    cleanupTempDir(shim, "auto-commit git shim");
    cleanupTempDir(dir, "auto-commit refused repo");
  }
});
