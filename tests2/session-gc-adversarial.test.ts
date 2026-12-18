// =============================================================================
// P1 session-GC destructive-path adversarial tests.
//
// Contract: docs/transcript-gc-contract.md.
//   - corrupt/unreadable instance heartbeat protects conservatively; a valid
//     old exited record does not;
//   - foreign dirs and symlink/junction targets are never followed/deleted;
//   - trash name collisions never overwrite an existing trash entry;
//   - second GC pass is idempotent; future mtimes are not "old";
//   - unfinished run-state is NOT a hidden pin (documented policy).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSessionGc } from "../src/session/session-gc.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const BASE = {
  now: NOW,
  maxSessionSizeBytes: 100 * 1024 * 1024,
  sessionRetentionDays: 30,
  keepRecentSessions: 0,
  maxTotalSessionBytes: 2 * 1024 * 1024 * 1024,
  pruneCheckpointsKeep: 10,
  trashRetentionHours: 24,
};

function setMtime(path: string, ms: number): void {
  const d = new Date(ms);
  utimesSync(path, d, d);
}

function makeSession(home: string, id: string, opts: { ageDays?: number; runState?: boolean } = {}) {
  const dir = join(home, "sessions", id);
  mkdirSync(dir, { recursive: true });
  const t = NOW - (opts.ageDays ?? 100) * DAY;
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId: id, createdAt: new Date(t).toISOString() }), "utf-8");
  writeFileSync(join(dir, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", payload: { text: "old" } }) + "\n", "utf-8");
  setMtime(join(dir, "meta.json"), t);
  setMtime(join(dir, "transcript.jsonl"), t);
  if (opts.runState) {
    writeFileSync(join(dir, "session-state.json"), JSON.stringify({ goal: "unfinished", todos: [{ id: 1, content: "pending", status: "pending" }], tasks: [] }), "utf-8");
    setMtime(join(dir, "session-state.json"), t);
  }
  return dir;
}

function writeRecord(home: string, id: string, body: string): void {
  const dir = join(home, "instances");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), body, "utf-8");
}

test("corrupt instance record protects conservatively; a valid old exited record does not", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-corrupt-"));
  try {
    makeSession(home, "s-corrupt");
    makeSession(home, "s-dead");
    writeRecord(home, "s-corrupt", "{not-json");
    writeRecord(home, "s-dead", JSON.stringify({ sessionId: "s-dead", state: "exited", heartbeat: NOW - 10 * DAY }));

    const r = runSessionGc({ ...BASE, sessionsDir: join(home, "sessions"), instancesDir: join(home, "instances"), dryRun: false });
    assert.deepEqual(r.trashedSessionIds, ["s-dead"], "only the session with a provably dead record is trashed");
    assert.ok(existsSync(join(home, "sessions", "s-corrupt")), "unreadable heartbeat must not make a session eligible");
    assert.ok(!existsSync(join(home, "sessions", "s-dead")));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("foreign dirs are untouched; symlink/junction session targets are never followed", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-links-"));
  try {
    // Foreign directory with no session markers: not a session, never GC'd.
    const foreign = join(home, "sessions", "foreign-dir");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "important.txt"), "keep", "utf-8");
    setMtime(join(foreign, "important.txt"), NOW - 100 * DAY);

    // External target that looks like a session; link/junction it into sessions/.
    const outside = join(home, "outside-session");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "meta.json"), JSON.stringify({ sessionId: "link-session" }), "utf-8");
    writeFileSync(join(outside, "transcript.jsonl"), "external-transcript", "utf-8");
    setMtime(join(outside, "meta.json"), NOW - 100 * DAY);
    setMtime(join(outside, "transcript.jsonl"), NOW - 100 * DAY);
    const link = join(home, "sessions", "link-session");
    let linked = false;
    try {
      symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch { /* Windows without junction privilege — foreign-dir check still runs */ }

    const r = runSessionGc({
      ...BASE,
      sessionsDir: join(home, "sessions"),
      dryRun: false,
      // Keep trash entries so link cleanup is not exercised against the target.
      trashRetentionHours: 24,
      keepRecentSessions: 0,
    });
    assert.equal(r.scannedSessions, 0, "foreign dir and link target must not be treated as regular sessions");
    assert.ok(existsSync(join(foreign, "important.txt")), "foreign non-session dir untouched");
    assert.ok(existsSync(join(outside, "meta.json")), "external session target intact");
    assert.equal(readFileSync(join(outside, "transcript.jsonl"), "utf-8"), "external-transcript");
    if (linked) {
      // Whether Node reports the junction as a directory or a symlink, the target
      // must survive. If it was moved to trash, it is only the link itself.
      assert.ok(existsSync(outside), "external target directory still exists");
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("trash name collision never overwrites an existing trash entry", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-collide-"));
  try {
    makeSession(home, "collide");
    const trash = join(home, "sessions", ".trash");
    mkdirSync(join(trash, `collide-${NOW}`), { recursive: true });
    writeFileSync(join(trash, `collide-${NOW}`, "marker.txt"), "pre-existing", "utf-8");
    setMtime(join(trash, `collide-${NOW}`), NOW); // fresh trash entry at the GC clock

    const r = runSessionGc({ ...BASE, sessionsDir: join(home, "sessions"), dryRun: false });
    assert.deepEqual(r.trashedSessionIds, ["collide"]);
    assert.equal(readFileSync(join(trash, `collide-${NOW}`, "marker.txt"), "utf-8"), "pre-existing", "existing trash entry must not be overwritten");
    const names = readdirSync(trash).filter((n) => n.startsWith("collide-"));
    assert.equal(names.length, 2, "collision gets a unique suffix");
    assert.ok(names.includes(`collide-${NOW}-1`));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("second GC pass is idempotent; future mtimes are not treated as old", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-idem-"));
  try {
    makeSession(home, "gone");
    makeSession(home, "future", { ageDays: -10 });
    const opts = { ...BASE, sessionsDir: join(home, "sessions"), dryRun: false };

    const first = runSessionGc(opts);
    assert.deepEqual(first.trashedSessionIds, ["gone"]);
    assert.ok(existsSync(join(home, "sessions", "future")), "future-dated session is not eligible by age");
    const trashBefore = readdirSync(join(home, "sessions", ".trash")).sort();

    const second = runSessionGc(opts);
    assert.deepEqual(second.trashedSessionIds, [], "second pass trashes nothing");
    assert.equal(second.entries.length, 0, "second pass has no mutation entries");
    assert.deepEqual(readdirSync(join(home, "sessions", ".trash")).sort(), trashBefore, "trash is not double-moved or deleted early");
    assert.deepEqual(second.removedTrash, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("trash TTL counts from move time: a very old session dir still gets the full recovery window", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-trashtime-"));
  try {
    const dir = makeSession(home, "ancient");
    // Make the session *directory* itself look ancient too (as an old untouched
    // session would). A rename preserves this mtime unless GC touches the trash entry.
    setMtime(dir, NOW - 200 * DAY);
    const opts = { ...BASE, sessionsDir: join(home, "sessions"), dryRun: false };

    const first = runSessionGc(opts);
    assert.deepEqual(first.trashedSessionIds, ["ancient"]);
    const trashName = `ancient-${NOW}`;
    const trashDir = join(home, "sessions", ".trash", trashName);
    assert.ok(existsSync(trashDir), "session moved to trash");

    // Two hours later (well inside trashRetentionHours=24) it must still be recoverable.
    const second = runSessionGc({ ...opts, now: NOW + 2 * 60 * 60 * 1000 });
    assert.deepEqual(second.removedTrash, [], "old original mtime must not shorten the trash recovery window");
    assert.ok(existsSync(trashDir), "trash entry remains recoverable within TTL");

    // After 25 hours it is deleted as designed.
    const third = runSessionGc({ ...opts, now: NOW + 25 * 60 * 60 * 1000 });
    assert.deepEqual(third.removedTrash, [trashName]);
    assert.ok(!existsSync(trashDir));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("unfinished run-state is not a hidden GC pin (documented policy)", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-gc-state-"));
  try {
    makeSession(home, "with-goal", { runState: true });
    const r = runSessionGc({ ...BASE, sessionsDir: join(home, "sessions"), dryRun: false });
    assert.deepEqual(r.trashedSessionIds, ["with-goal"], "only live/current/recent-exit/top-N protect; run-state does not");
    assert.ok(existsSync(join(home, "sessions", ".trash")));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
