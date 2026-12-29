// =============================================================================
// UI log (ORBLOOP_UI_LOG=1) — a trial feedback pack has to reconstruct the
// screen the user saw, so these cases pin what makes that dependable:
//   - off means nothing at all (no patch, no dir, no file, identical stdout);
//   - on means byte-exact streams in one per-session file, flushed at exit
//     *after* redaction: the screen keeps the credentials and the real path,
//     the shipped file has placeholders (ui-log-redact.ts);
//   - a disk that cannot be written never reaches the terminal;
//   - one file stays below the collector's 300 KB tail-trim threshold, with and
//     without redaction;
//   - engine mode keeps stdout as JSONL (only stderr is recorded).
// The tee patches process streams, so every case runs in its own child process
// (tests2/helpers/ui-log-probe.ts) instead of inside the test runner.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { runTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";

const PROBE = join(REPO_ROOT, "tests2", "helpers", "ui-log-probe.ts");
/** Mirrors MAX_BYTES in src/observability/ui-log.ts. */
const MAX_BYTES = 256 * 1024;
const SESSION = "sess-ui-log";
/** Mirrors PROBE_KEY in tests2/helpers/ui-log-probe.ts. */
const PROBE_KEY = "A1b2C3d4E5f6G7h8I9j0";
/** What the probe wrote as its home path; the same machine, so the same home. */
const HOME_PATH = homedir();

/** The terminal bytes the probe prints — unchanged by the tee, on or off. */
function expectedStdout(installed: boolean): string {
  return `BEFORE-SESSION \u001b[31mred\u001b[0m no-newline\nAFTER-SESSION\ninstalled=${installed}\n`;
}

function runProbe(home: string, mode: string, uiLog: boolean) {
  return runTsx([PROBE, SESSION, mode], {
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: home,
      ORBLOOP_UI_LOG: uiLog ? "1" : undefined,
    }),
  });
}

function logFile(home: string): string {
  return join(home, "logs", `ui-${SESSION}.log`);
}

test("ORBLOOP_UI_LOG off: no directory, no file, stdout byte-identical", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-off-"));
  try {
    const r = await runProbe(home, "plain", false);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, expectedStdout(false), "a disabled tee must not change one byte");
    assert.equal(existsSync(join(home, "logs")), false, "nothing may be created when the switch is off");
  } finally {
    cleanupTempDir(home, "uilog-off");
  }
});

test("ORBLOOP_UI_LOG on: both streams land verbatim, in order, flushed at exit", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-on-"));
  try {
    const r = await runProbe(home, "plain", true);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, expectedStdout(true), "the tee must not alter terminal output");

    const text = readFileSync(logFile(home), "utf8");
    assert.ok(
      text.includes("BEFORE-SESSION \u001b[31mred\u001b[0m no-newline"),
      "ANSI escapes are the evidence of the screen and must survive verbatim",
    );
    assert.ok(text.includes("ERR line\n"), "stderr is part of the screen too");
    // Output printed before the session id existed still lands, in order.
    const before = text.indexOf("BEFORE-SESSION");
    const err = text.indexOf("ERR line");
    const after = text.indexOf("AFTER-SESSION");
    assert.ok(before >= 0 && before < err && err < after, `order must match the terminal: ${JSON.stringify(text.slice(0, 200))}`);
    assert.ok(text.endsWith("installed=true\n"), "exit flush must leave no half-written tail");
  } finally {
    cleanupTempDir(home, "uilog-on");
  }
});

test("engine mode: stdout is protocol, so only stderr is recorded", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-engine-"));
  try {
    const r = await runProbe(home, "no-stdout", true);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, expectedStdout(true));
    const text = readFileSync(logFile(home), "utf8");
    assert.equal(text.includes("BEFORE-SESSION"), false, "engine stdout is JSONL and must never be teed");
    assert.ok(text.includes("ERR line\n"));
  } finally {
    cleanupTempDir(home, "uilog-engine");
  }
});

test("no session id yet: output is held in memory, never written early", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-nosession-"));
  try {
    const r = await runProbe(home, "no-session", true);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, expectedStdout(true));
    assert.equal(existsSync(join(home, "logs")), false, "no session → no file to name it after");
  } finally {
    cleanupTempDir(home, "uilog-nosession");
  }
});

test("unwritable data dir: the terminal keeps working and the failure stays silent", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-uilog-iofail-"));
  const blocked = join(root, "not-a-dir");
  writeFileSync(blocked, "a file where the data directory should be", "utf-8");
  try {
    const r = await runProbe(blocked, "plain", true);
    assert.equal(r.code, 0, "a broken log must not change the exit path");
    assert.equal(r.stdout, expectedStdout(true), "stdout must be untouched by the write failure");
    assert.equal(r.stderr, "ERR line\n", "no stack, no retry noise on stderr");
  } finally {
    cleanupTempDir(root, "uilog-iofail");
  }
});

test("one file stays under the collector's tail-trim threshold", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-cap-"));
  try {
    const r = await runProbe(home, "big", true);
    assert.equal(r.code, 0, r.stderr);
    const size = statSync(logFile(home)).size;
    assert.ok(size <= MAX_BYTES + 200, `ui log must stay below 300 KB (the collector tails bigger files), got ${size}`);
    const text = readFileSync(logFile(home), "utf8");
    assert.ok(text.includes("[orbloop] ui log capped at"), "dropping output must be explained in one line");
    assert.ok(text.includes("chunk-0399"), "the newest output has to survive");
    assert.equal(text.includes("chunk-0000"), false, "the oldest output is what gets dropped");
    assert.ok(text.endsWith("installed=true\n"), "still ends on a complete write");
  } finally {
    cleanupTempDir(home, "uilog-cap");
  }
});

test("the file the maintainer gets carries no credential and no home path", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-redact-"));
  try {
    const r = await runProbe(home, "redact", true);
    assert.equal(r.code, 0, r.stderr);
    // The screen is the evidence: the tee must not soften what the user saw…
    assert.ok(r.stdout.includes(PROBE_KEY), "terminal output must stay exactly as written");
    // The probe splits the path inside a character, so the captured stdout decodes
    // that one character as a replacement byte — the rest is the real path.
    assert.ok(r.stdout.includes(`${HOME_PATH}\\`), "the terminal keeps the real path");
    assert.ok(r.stdout.includes("报告.html"), "the terminal keeps the whole path");
    // …but the file is shipped, so it may not carry either.
    const text = readFileSync(logFile(home), "utf8");
    assert.equal(text.includes(PROBE_KEY), false, "a key split across two writes must not survive");
    assert.ok(text.includes("sk-***"), "the key keeps its shape, not its value");
    assert.equal(text.includes(HOME_PATH), false, "the real home path must be gone");
    assert.ok(text.includes("<home>\\项目\\报告.html"), `home path normalized despite the byte split: ${JSON.stringify(text.slice(0, 400))}`);
    assert.equal(text.includes("\uFFFD"), false, "the character split across writes must not be lost");
    assert.ok(text.includes("Authorization: ***"), "header value redacted");
    assert.ok(text.includes("https://***@example.com/x"), "url userinfo redacted, host kept");
  } finally {
    cleanupTempDir(home, "uilog-redact");
  }
});

test("redaction keeps the file below the collector's 300 KB tail-trim", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "orbloop-uilog-redact-cap-"));
  try {
    const r = await runProbe(home, "redact-big", true);
    assert.equal(r.code, 0, r.stderr);
    const size = statSync(logFile(home)).size;
    assert.ok(size <= MAX_BYTES + 200, `redacted ui log must stay below 300 KB, got ${size}`);
    const text = readFileSync(logFile(home), "utf8");
    assert.ok(text.includes("chunk-0399"), "the newest output has to survive");
    assert.equal(text.includes(HOME_PATH), false, "every line's home path must be replaced");
    assert.equal(text.includes(`sk-${"A".repeat(24)}`), false, "every line's key must be replaced");
    assert.ok(text.includes("<home>\\项目\\报告.html"), "the home path keeps one spelling");
    assert.ok(text.endsWith("installed=true\n"), "still ends on a complete write");
  } finally {
    cleanupTempDir(home, "uilog-redact-cap");
  }
});
