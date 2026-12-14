// =============================================================================
// Legacy shared-memory migration: split working.jsonl by owner session.
// Dry-run is read-only; apply backs up, writes per-session files, tombstones
// migrated ids, and is idempotent.
// Run: npx tsx --test tests2/memory-migration.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "../src/memory/storage.js";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-migrate-"));

function projectMemDir(project: string): string {
  const hash = createHash("md5").update(project).digest("hex").slice(0, 16);
  return join(process.env.OUROBOROS_DATA_HOME!, "memory", "projects", hash);
}

function entity(id: string, fact: string, scope: string, sessionId: string) {
  return {
    id,
    fact,
    category: "general",
    scope,
    source: { agentId: "a", sessionId },
    confidence: "auto_high",
    timestamp: Date.now(),
    accessCount: 0,
    lastAccessed: Date.now(),
  };
}

function seedLegacy(project: string): string {
  const dir = projectMemDir(project);
  mkdirSync(dir, { recursive: true });
  const rows = [
    entity("l-s1", "alpha s1 fact", "session:s1", "s1"),
    entity("l-s2", "beta s2 fact", "session:s2", "s2"),
    entity("l-global", "global fact", "global", "s1"),
    entity("l-project", "project fact", "project", "s1"),
  ];
  writeFileSync(join(dir, "working.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  return dir;
}

test("migrate: dry-run reports groups but writes nothing", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-dry");
  const dir = seedLegacy(project);
  const storage = new MemoryStorage(project, "s1");

  const r = storage.migrateLegacy(false);
  assert.equal(r.applied, false);
  assert.equal(r.legacyFacts, 4);
  assert.equal(r.migrated, 0);
  assert.deepEqual(r.bySession, { s1: 1, s2: 1 });
  assert.equal(r.skippedShared, 2);
  assert.ok(!existsSync(join(dir, "sessions", "s2", "working.jsonl")), "dry-run must not write s2");
  assert.ok(!existsSync(join(dir, "working.jsonl.bak")), "dry-run must not back up");
});

test("migrate: apply splits by session, tombstones ids, and is idempotent", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-apply");
  const dir = seedLegacy(project);
  const storage = new MemoryStorage(project, "s1");

  const r = storage.migrateLegacy(true);
  assert.equal(r.applied, true);
  assert.equal(r.migrated, 2);
  assert.equal(r.skippedShared, 2);
  assert.ok(r.backupPath && existsSync(r.backupPath), "apply must back up the legacy file");
  assert.ok(existsSync(join(dir, "sessions", "s1", "working.jsonl")));
  assert.ok(existsSync(join(dir, "sessions", "s2", "working.jsonl")));
  assert.ok(existsSync(join(dir, "legacy-tombstones.jsonl")));
  assert.ok(readdirSync(dir).some((f) => f.includes("working.jsonl.bak-")));

  const s1 = new MemoryStorage(project, "s1");
  const s2 = new MemoryStorage(project, "s2");
  assert.ok(s1.query("alpha", 10).some((m: any) => m.fact.includes("alpha s1")));
  assert.ok(!s1.query("beta", 10).some((m: any) => m.fact.includes("beta s2")));
  assert.ok(s2.query("beta", 10).some((m: any) => m.fact.includes("beta s2")));
  assert.ok(s1.query("global", 10).some((m: any) => m.fact.includes("global fact")), "shared global stays visible");
  assert.ok(s2.query("global", 10).some((m: any) => m.fact.includes("global fact")));

  const again = storage.migrateLegacy(true);
  assert.equal(again.migrated, 0, "second apply must be a no-op");
  assert.equal(again.alreadyMigrated, 2);
});

test("migrate: two storages that loaded stale tombstones do not clobber each other", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-concurrent");
  const dir = seedLegacy(project);
  // Both instances are created BEFORE any migration (stale caches), like two
  // agents running --apply at nearly the same time.
  const a = new MemoryStorage(project, "s1");
  const b = new MemoryStorage(project, "s2");
  a.migrateLegacy(true);
  b.migrateLegacy(true);

  const tombIds = readFileSync(join(dir, "legacy-tombstones.jsonl"), "utf-8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
  assert.ok(tombIds.includes("l-s1"), "first migration's tombstone must survive the second migration");
  assert.ok(tombIds.includes("l-s2"));
  assert.equal(new MemoryStorage(project, "s1").query("alpha", 10).length, 1);
  assert.equal(new MemoryStorage(project, "s2").query("beta", 10).length, 1);
});

test("migrate: a fact already present in the target is still tombstoned in legacy", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-preexisting");
  const dir = seedLegacy(project);
  const targetDir = join(dir, "sessions", "s1");
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "working.jsonl"), JSON.stringify({
    id: "l-s1", fact: "target copy", category: "general", scope: "session:s1",
    source: { agentId: "a", sessionId: "s1" }, confidence: "auto_high",
    timestamp: Date.now(), accessCount: 0, lastAccessed: Date.now(),
  }) + "\n", "utf-8");

  const storage = new MemoryStorage(project, "s1");
  const r = storage.migrateLegacy(true);
  assert.equal(r.migrated, 1, "only s2 is new; s1 already exists in the target");
  const tombIds = readFileSync(join(dir, "legacy-tombstones.jsonl"), "utf-8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
  assert.ok(tombIds.includes("l-s1"), "pre-existing target id must be tombstoned in legacy");
  const s1 = new MemoryStorage(project, "s1");
  assert.equal(s1.query("alpha", 10).length, 0, "legacy copy must not resurface");
  assert.equal(s1.query("target", 10).length, 1);
});

test("rollback: restores legacy, removes migrated session facts, clears tombstones", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-rollback");
  const dir = seedLegacy(project);
  const storage = new MemoryStorage(project, "s1");
  const applied = storage.migrateLegacy(true);
  assert.ok(applied.backupPath);

  const r = storage.rollbackLegacyMigration();
  assert.equal(r.restored, true);
  assert.equal(r.removedSessionFacts, 2);
  assert.equal(r.clearedTombstones, 2);
  assert.equal(readFileSync(join(dir, "working.jsonl"), "utf-8"), readFileSync(applied.backupPath!, "utf-8"), "legacy file restored from backup");
  assert.equal(existsSync(join(dir, "legacy-tombstones.jsonl")), true, "tombstone file remains but is empty");
  assert.equal(readFileSync(join(dir, "legacy-tombstones.jsonl"), "utf-8").trim(), "");
  assert.ok(!existsSync(join(dir, "sessions", "s1", "working.jsonl")) || !readFileSync(join(dir, "sessions", "s1", "working.jsonl"), "utf-8").includes("l-s1"));

  const s1 = new MemoryStorage(project, "s1");
  assert.equal(s1.query("alpha", 10).length, 1, "legacy fact is visible again");
  assert.equal(s1.query("alpha", 10)[0].fact, "alpha s1 fact");
  assert.equal(storage.rollbackLegacyMigration("missing-backup.bak").restored, false);
});
