// =============================================================================
// File lock unit tests — cross-process mutual exclusion for flush rewrites.
// Run: npx tsx tests/file-lock.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnTsx } from "./helpers/tsx-spawn.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { withFileLock } from "../src/coordination/file-lock.js";
import { hostname } from "node:os";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/");
// Temp children are ESM (.mts) so they share the ESM module graph with the
// test run. ESM requires URL imports on Windows — a bare `D:/...` specifier is
// parsed as URL scheme `d:`; a relative path would be wrong for a temp dir.
const fileLockImportUrl = pathToFileURL(join(repoRoot, "src", "coordination", "file-lock.js")).href;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ouro-lock-"));
}

test("withFileLock runs fn and releases the lock", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  let ran = false;
  const out = withFileLock(file, () => { ran = true; return 42; });
  assert.equal(out, 42);
  assert.ok(ran);
  assert.ok(!existsSync(`${file}.lock`), "lock file must be released");
  cleanupTempDir(dir, "file-lock");
});

test("withFileLock breaks a stale lock older than ttlMs", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  const lockPath = `${file}.lock`;
  writeFileSync(lockPath, "stale-owner");
  // backdate the lock so it reads as abandoned
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);

  let ran = false;
  withFileLock(file, () => { ran = true; }, { ttlMs: 10_000 });
  assert.ok(ran, "fn must run even when a stale lock exists");
  assert.ok(!existsSync(lockPath), "stale lock must be broken");
  cleanupTempDir(dir, "file-lock");
});

test("two processes serializing read-merge-write under the lock keep both updates", { timeout: 60_000 }, async () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");

  // Each child reads the current content, appends 100 of its own lines, and
  // writes back — all inside withFileLock. Without the lock, both children read
  // the empty file and the last writer clobbers → 100 lines. With the lock they
  // serialize → 200 lines (this is exactly the read-merge-write pattern that
  // memory/history flushToDisk now does).
  const childSrc = `
import { withFileLock } from ${JSON.stringify(fileLockImportUrl)};
import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
withFileLock(file, () => {
  let existing = "";
  try { existing = readFileSync(file, "utf-8"); } catch {}
  const lines = existing.split("\\n").filter((l) => l.trim() !== "");
  for (let i = 0; i < 100; i++) lines.push("line-" + process.pid + "-" + i);
  writeFileSync(file, lines.join("\\n") + "\\n", "utf-8");
});

`;
  // Use .mts: this temp dir is outside the repo's package.json ("type":"module").
  // A .ts child would be compiled as CJS by tsx, which also compiles transitive
  // imports (file-lock.ts/error-report.ts) as CJS under the same file URL as the
  // ESM test run. c8 then has two incompatible source maps for that URL and picks
  // whichever raw report sorts last — the historical intermittent coverage drop.
  const childPath = join(dir, "child.mts");
  writeFileSync(childPath, childSrc, "utf-8");

  const runChild = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawnTsx([childPath, file], {
        cwd: repoRoot,
        env: isolatedProcessEnv(),
        stdio: "ignore",
      });
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish(new Error("file-lock child did not exit within 25s"));
      }, 25_000);
      child.on("error", (e) => finish(e));
      child.on("exit", (code) => finish(code === 0 ? undefined : new Error(`child exited ${code}`)));
    });

  await Promise.all([runChild(), runChild()]);

  const lines = readFileSync(file, "utf-8").split("\n").filter((l) => l.trim() !== "");
  assert.equal(lines.length, 200, "both children's lines must survive (no lost update)");
  cleanupTempDir(dir, "file-lock");
});

test("strict lock: live owner is never stolen by TTL; fn is not executed", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  const lockPath = `${file}.lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), token: "other-live", acquiredAt: Date.now() }), "utf-8");
  // Even if the lock is old, same-host live pid must not be broken.
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  let ran = false;
  assert.throws(() => withFileLock(file, () => { ran = true; }, { ttlMs: 1, retries: 2, retryDelayMs: 1 }), /lock busy|EFILELOCK|cannot create lock/i);
  assert.equal(ran, false, "strict lock failure must not run the critical section");
  assert.ok(existsSync(lockPath), "live lock must remain");
  cleanupTempDir(dir, "file-lock");
});

test("bestEffort opt-in preserves legacy unlocked fallback", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), token: "other-live", acquiredAt: Date.now() }), "utf-8");
  let ran = false;
  withFileLock(file, () => { ran = true; return 7; }, { bestEffort: true, retries: 1, retryDelayMs: 1 });
  assert.equal(ran, true, "explicit bestEffort still runs unlocked");
  cleanupTempDir(dir, "file-lock");
});

test("waits out a lock held longer than the old fixed ~750ms budget", { timeout: 60_000 }, async () => {
  // Regression guard for the Windows flake: the retry budget used to be
  // attempts×delay = 31×25ms ≈ 750ms, so a holder that kept the lock for ~1s
  // made every waiter die with "lock busy after 31 attempts". Backoff + a
  // wall-clock budget must survive that without loosening the strictness.
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  const holdMs = 1_200;
  const childSrc = `
import { withFileLock } from ${JSON.stringify(fileLockImportUrl)};
const file = process.argv[2];
const holdMs = Number(process.argv[3]);
withFileLock(file, () => {
  process.stdout.write("held\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
});
`;
  // .mts keeps this temp child ESM too (see child.mts comment above).
  const childPath = join(dir, "holder.mts");
  writeFileSync(childPath, childSrc, "utf-8");
  const child = spawnTsx([childPath, file, String(holdMs)], {
    cwd: repoRoot,
    env: isolatedProcessEnv(),
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(new Error("holder did not report 'held' within 20s")), 20_000);
      child.on("error", (e) => finish(e));
      child.on("exit", (code) => { if (!settled) finish(new Error(`holder exited before acquiring lock (code ${code})`)); });
      child.stdout!.on("data", (d) => { if (String(d).includes("held")) finish(); });
    });
    const t0 = Date.now();
    let ran = false;
    withFileLock(file, () => { ran = true; });
    assert.ok(ran, "critical section must run once the holder releases");
    assert.ok(Date.now() - t0 >= 500, "must keep retrying while the lock is genuinely held");
  } finally {
    await stopChild(child);
    cleanupTempDir(dir, "file-lock-holder");
  }
});

test("release only removes its own lock token", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  const lockPath = `${file}.lock`;
  withFileLock(file, () => {
    // Another owner replaced the lock while we were running.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, host: "other-host", token: "new-owner", acquiredAt: Date.now() }), "utf-8");
  });
  assert.ok(existsSync(lockPath), "must not delete a lock with a different token");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, "new-owner");
  cleanupTempDir(dir, "file-lock");
});
