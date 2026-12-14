// =============================================================================
// Session GC (item 1): retention, keepRecent floor, live/current protection,
// size eviction, checkpoint pruning, oversized warnings, trash TTL, dry-run.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSessionGc } from "../src/session/session-gc.js";
import { getDefaults } from "../src/config/defaults.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const BASE = {
  now: NOW,
  maxSessionSizeBytes: 100 * 1024 * 1024,
  sessionRetentionDays: 30,
  keepRecentSessions: 20,
  maxTotalSessionBytes: 2 * 1024 * 1024 * 1024,
  pruneCheckpointsKeep: 10,
  trashRetentionHours: 24,
};

function setMtime(path: string, ms: number): void {
  const d = new Date(ms);
  utimesSync(path, d, d);
}

function writeSession(home: string, id: string, opts: { ageDays?: number; transcriptBytes?: number; checkpoints?: number } = {}) {
  const sessionsDir = join(home, "sessions");
  const dir = join(sessionsDir, id);
  mkdirSync(dir, { recursive: true });
  const ageMs = (opts.ageDays ?? 1) * DAY;
  const mtime = NOW - ageMs;
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId: id, createdAt: new Date(NOW - ageMs).toISOString() }), "utf-8");
  writeFileSync(join(dir, "transcript.jsonl"), "t".repeat(opts.transcriptBytes ?? 120), "utf-8");
  setMtime(join(dir, "meta.json"), mtime);
  setMtime(join(dir, "transcript.jsonl"), mtime);
  const cpDir = join(dir, "checkpoints");
  const cpIds: string[] = [];
  for (let i = 0; i < (opts.checkpoints ?? 0); i++) {
    const cid = `ckpt-${String(i).padStart(2, "0")}`;
    cpIds.push(cid);
    const d = join(cpDir, cid);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "messages.json"), "m".repeat(100), "utf-8");
    // cp index 0 is oldest, last is newest
    setMtime(join(d, "messages.json"), mtime + i * 1000);
    setMtime(d, mtime + i * 1000);
  }
  return { dir, cpIds };
}

function writeRecord(home: string, id: string, state: "idle" | "exited", heartbeatAgoMs = 0): void {
  const dir = join(home, "instances");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sessionId: id, name: id, state, heartbeat: NOW - heartbeatAgoMs }), "utf-8");
}

test("defaults: GC config is the session/maintenance policy (not dead agent fields)", () => {
  const gc = getDefaults().garbageCollection;
  assert.ok(gc.sweepIntervalMinutes > 0);
  assert.ok(gc.sessionRetentionDays > 0);
  assert.ok(gc.keepRecentSessions > 0);
  assert.ok(gc.maxTotalSessionBytes > 0);
  assert.ok(gc.pruneCheckpointsKeep >= 0);
  assert.ok(gc.trashRetentionHours > 0);
});

test("age retention: trashes only inactive sessions beyond keepRecent; protects current/live/recently-exited; dry-run mutates nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-gc-age-"));
  try {
    writeSession(home, "current", { ageDays: 100, transcriptBytes: 200 });
    writeSession(home, "live", { ageDays: 100, transcriptBytes: 200 });
    writeSession(home, "recent-exit", { ageDays: 100, transcriptBytes: 200 });
    writeSession(home, "recent", { ageDays: 5, transcriptBytes: 200 });
    writeSession(home, "old-a", { ageDays: 60, transcriptBytes: 200 });
    writeSession(home, "old-b", { ageDays: 90, transcriptBytes: 200 });
    writeSession(home, "old-c", { ageDays: 100, transcriptBytes: 200 });
    writeRecord(home, "live", "idle", 1000);
    writeRecord(home, "recent-exit", "exited", 10_000);

    const opts = {
      ...BASE,
      sessionsDir: join(home, "sessions"),
      instancesDir: join(home, "instances"),
      protectedSessionIds: ["current"],
      keepRecentSessions: 2,
    };
    const dry = runSessionGc({ ...opts, dryRun: true });
    assert.deepEqual(dry.trashedSessionIds.sort(), ["old-b", "old-c"], "newest two (recent, old-a) are protected by keepRecent");
    assert.equal(dry.entries.every((e) => e.applied === false), true);
    assert.ok(dry.entries.some((e) => e.action === "trash-session" && e.reason === "session-retention"));
    assert.ok(existsSync(join(home, "sessions", "old-b")), "dry-run must not move");
    assert.ok(!existsSync(join(home, "sessions", ".trash")));

    const applied = runSessionGc({ ...opts, dryRun: false });
    assert.deepEqual(applied.trashedSessionIds.sort(), ["old-b", "old-c"]);
    assert.ok(!existsSync(join(home, "sessions", "old-b")));
    assert.ok(!existsSync(join(home, "sessions", "old-c")));
    for (const keep of ["current", "live", "recent-exit", "recent", "old-a"]) {
      assert.ok(existsSync(join(home, "sessions", keep)), `${keep} must survive`);
    }
    const trashNames = readdirSync(join(home, "sessions", ".trash"));
    assert.equal(trashNames.length, 2);
    assert.ok(trashNames.some((n) => n.startsWith("old-b-")));
    assert.ok(trashNames.some((n) => n.startsWith("old-c-")));
    assert.ok(applied.entries.every((e) => e.action !== "trash-session" || e.applied === true));
    assert.ok(applied.totalBytesAfter < applied.totalBytesBefore);
    assert.ok(applied.entries.every((e) => e.action !== "trash-session" || !!e.trashName));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("total-size eviction: oldest eligible sessions are trashed until under budget", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-gc-size-"));
  try {
    writeSession(home, "current", { ageDays: 0, transcriptBytes: 500 });
    writeSession(home, "live", { ageDays: 0, transcriptBytes: 500 });
    writeSession(home, "recent", { ageDays: 1, transcriptBytes: 500 });
    writeSession(home, "old1", { ageDays: 2, transcriptBytes: 10_000 });
    writeSession(home, "old2", { ageDays: 3, transcriptBytes: 10_000 });
    writeSession(home, "old3", { ageDays: 4, transcriptBytes: 10_000 });
    writeRecord(home, "live", "idle", 1000);

    const r = runSessionGc({
      ...BASE,
      sessionsDir: join(home, "sessions"),
      instancesDir: join(home, "instances"),
      protectedSessionIds: ["current"],
      keepRecentSessions: 3,
      maxTotalSessionBytes: 12_000,
      dryRun: false,
    });
    assert.deepEqual(r.trashedSessionIds.sort(), ["old2", "old3"]);
    assert.ok(!existsSync(join(home, "sessions", "old3")));
    assert.ok(!existsSync(join(home, "sessions", "old2")));
    assert.ok(existsSync(join(home, "sessions", "old1")), "oldest eviction stops at the budget");
    assert.ok(r.entries.some((e) => e.action === "trash-session" && e.reason === "total-size"));
    assert.ok(r.totalBytesAfter <= 12_000, `total after ${r.totalBytesAfter} must be under budget`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("checkpoints: inactive/oversized sessions keep newest N; active under-cap keeps all; oversized emits a warning but is never truncated", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-gc-cp-"));
  try {
    writeSession(home, "inactive-cp", { ageDays: 1, transcriptBytes: 500, checkpoints: 12 });
    writeSession(home, "live-cp", { ageDays: 1, transcriptBytes: 5000, checkpoints: 12 });
    writeSession(home, "current-under", { ageDays: 0, transcriptBytes: 500, checkpoints: 12 });
    writeRecord(home, "live-cp", "idle", 1000);

    const r = runSessionGc({
      ...BASE,
      sessionsDir: join(home, "sessions"),
      instancesDir: join(home, "instances"),
      protectedSessionIds: ["current-under"],
      keepRecentSessions: 0,
      pruneCheckpointsKeep: 10,
      maxSessionSizeBytes: 2000,
      dryRun: false,
    });

    // inactive 12 → 10, keep newest two? no: keep newest 10, prune oldest 2.
    const inactiveLeft = readdirSync(join(home, "sessions", "inactive-cp", "checkpoints")).sort();
    assert.equal(inactiveLeft.length, 10);
    assert.ok(!inactiveLeft.includes("ckpt-00") && !inactiveLeft.includes("ckpt-01"));
    assert.ok(inactiveLeft.includes("ckpt-11"));

    // live + oversized → checkpoint pruning still applies, then warn because still over cap.
    const liveLeft = readdirSync(join(home, "sessions", "live-cp", "checkpoints")).sort();
    assert.equal(liveLeft.length, 10);
    assert.ok(r.warnings.some((w) => w.includes("live-cp") && w.includes("above maxSessionSizeBytes")), "oversized warning");
    assert.ok(r.entries.some((e) => e.sessionId === "live-cp" && e.action === "warn-oversized"), "warn-oversized entry");
    assert.ok(r.entries.some((e) => e.sessionId === "live-cp" && e.action === "prune-checkpoints" && e.reason === "session-size"));
    assert.ok(existsSync(join(home, "sessions", "live-cp", "transcript.jsonl")));

    // active + under cap: checkpoints untouched.
    assert.equal(readdirSync(join(home, "sessions", "current-under", "checkpoints")).length, 12);
    assert.ok(!r.entries.some((e) => e.sessionId === "current-under" && e.action === "prune-checkpoints"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("trash TTL cleanup removes only soft-deleted sessions older than trashRetentionHours", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-gc-trash-"));
  try {
    const sessionsDir = join(home, "sessions");
    const trash = join(sessionsDir, ".trash");
    mkdirSync(join(trash, "old-trash"), { recursive: true });
    mkdirSync(join(trash, "fresh-trash"), { recursive: true });
    writeFileSync(join(trash, "old-trash", "transcript.jsonl"), "old", "utf-8");
    writeFileSync(join(trash, "fresh-trash", "transcript.jsonl"), "fresh", "utf-8");
    setMtime(join(trash, "old-trash", "transcript.jsonl"), NOW - 48 * HOUR);
    setMtime(join(trash, "old-trash"), NOW - 48 * HOUR);
    setMtime(join(trash, "fresh-trash", "transcript.jsonl"), NOW - HOUR);
    setMtime(join(trash, "fresh-trash"), NOW - HOUR);

    const r = runSessionGc({ ...BASE, sessionsDir, dryRun: false });
    assert.deepEqual(r.removedTrash, ["old-trash"]);
    assert.ok(!existsSync(join(trash, "old-trash")));
    assert.ok(existsSync(join(trash, "fresh-trash")), "fresh trash stays for the retention window");
    assert.ok(r.entries.some((e) => e.action === "delete-trash" && e.sessionId === "old-trash" && e.applied === true));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
