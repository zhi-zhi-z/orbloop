// =============================================================================
// Legacy shared-memory migration: split working.jsonl by owner session.
// Dry-run is read-only; apply backs up, writes per-session files, tombstones
// migrated ids, and is idempotent.
// Run: npx tsx --test tests2/memory-migration.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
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
