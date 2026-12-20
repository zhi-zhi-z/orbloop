// =============================================================================
// File lock unit tests — cross-process mutual exclusion for flush rewrites.
// Run: npx tsx tests/file-lock.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnTsx } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { withFileLock } from "../src/coordination/file-lock.js";
import { hostname } from "node:os";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/");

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
  rmSync(dir, { recursive: true, force: true });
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
  rmSync(dir, { recursive: true, force: true });
});

test("two processes serializing read-merge-write under the lock keep both updates", async () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");

  // Each child reads the current content, appends 100 of its own lines, and
  // writes back — all inside withFileLock. Without the lock, both children read
  // the empty file and the last writer clobbers → 100 lines. With the lock they
  // serialize → 200 lines (this is exactly the read-merge-write pattern that
  // memory/history flushToDisk now does).
  const childSrc = `
import { withFileLock } from ${JSON.stringify(`${repoRoot}/src/coordination/file-lock.js`)};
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
  const childPath = join(dir, "child.ts");
  writeFileSync(childPath, childSrc, "utf-8");

  const runChild = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawnTsx([childPath, file], {
        cwd: repoRoot,
        env: isolatedProcessEnv(),
        stdio: "ignore",
      });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
    });

  await Promise.all([runChild(), runChild()]);

  const lines = readFileSync(file, "utf-8").split("\n").filter((l) => l.trim() !== "");
  assert.equal(lines.length, 200, "both children's lines must survive (no lost update)");
  rmSync(dir, { recursive: true, force: true });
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
  rmSync(dir, { recursive: true, force: true });
});

test("bestEffort opt-in preserves legacy unlocked fallback", () => {
  const dir = tempDir();
  const file = join(dir, "data.jsonl");
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), token: "other-live", acquiredAt: Date.now() }), "utf-8");
  let ran = false;
  withFileLock(file, () => { ran = true; return 7; }, { bestEffort: true, retries: 1, retryDelayMs: 1 });
  assert.equal(ran, true, "explicit bestEffort still runs unlocked");
  rmSync(dir, { recursive: true, force: true });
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
  rmSync(dir, { recursive: true, force: true });
});
