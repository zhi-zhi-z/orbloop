// =============================================================================
// Memory isolation regression: a MemoryStorage owned by session s2 must not
// read, forget, or delete facts owned by session s1 (global stays shared).
// Run: npx tsx --test tests2/memory-scope.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "../src/memory/storage.js";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-scope-"));

test("memory: another session cannot read, forget, or delete this session's facts", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj");
  const a = new MemoryStorage(project, "s1");
  const b = new MemoryStorage(project, "s2");
  a.write({ fact: "alpha secret", category: "general", scope: "session:s1", source: { agentId: "a", sessionId: "s1" }, confidence: "auto_high" });
  a.write({ fact: "shared global", category: "general", scope: "global", source: { agentId: "a", sessionId: "s1" }, confidence: "user_confirmed" });
  a.flushToDisk();

  const bHits = b.query("alpha", 10);
  assert.ok(!bHits.some((m: any) => m.fact.includes("alpha secret")), "session s2 must not see s1's fact");
  const alpha = a.query("alpha", 10).find((m: any) => m.fact.includes("alpha secret"))!;
  assert.equal(b.removeMemory(alpha.id).ok, false, "session s2 must not delete s1's fact");
  assert.equal(b.forget("alpha secret"), 0, "session s2 must not forget s1's fact");
  assert.ok(a.query("alpha", 10).some((m: any) => m.fact.includes("alpha secret")), "owner still sees it");
  assert.ok(b.query("shared", 10).some((m: any) => m.fact.includes("shared global")), "global stays shared");
});

function projectMemDir(project: string): string {
  const hash = createHash("md5").update(project).digest("hex").slice(0, 16);
  return join(process.env.OUROBOROS_DATA_HOME!, "memory", "projects", hash);
}

test("memory: new facts are written to per-session files", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-per-session");
  const a = new MemoryStorage(project, "s1");
  const b = new MemoryStorage(project, "s2");
  a.write({ fact: "alpha s1", category: "general", scope: "session:s1", source: { agentId: "a", sessionId: "s1" }, confidence: "auto_high" });
  b.write({ fact: "beta s2", category: "general", scope: "session:s2", source: { agentId: "b", sessionId: "s2" }, confidence: "auto_high" });
  a.flushToDisk();
  b.flushToDisk();

  const dir = projectMemDir(project);
  assert.deepEqual(readdirSync(join(dir, "sessions")).sort(), ["s1", "s2"]);
  assert.ok(existsSync(join(dir, "sessions", "s1", "working.jsonl")));
  assert.ok(existsSync(join(dir, "sessions", "s2", "working.jsonl")));

  const a2 = new MemoryStorage(project, "s1");
  const b2 = new MemoryStorage(project, "s2");
  assert.ok(a2.query("alpha", 10).some((m: any) => m.fact.includes("alpha s1")));
  assert.ok(!b2.query("alpha", 10).some((m: any) => m.fact.includes("alpha s1")));
});

test("memory: legacy shared facts stay readable and are adopted on edit", () => {
  const project = join(process.env.OUROBOROS_DATA_HOME!, "proj-legacy");
  const dir = projectMemDir(project);
  mkdirSync(dir, { recursive: true });
  const legacy = {
    id: "legacy-1",
    fact: "legacy alpha",
    category: "general",
    scope: "session:s1",
    source: { agentId: "a", sessionId: "s1" },
    confidence: "auto_high",
    timestamp: Date.now(),
    accessCount: 0,
    lastAccessed: Date.now(),
  };
  writeFileSync(join(dir, "working.jsonl"), JSON.stringify(legacy) + "\n", "utf-8");

  const s1 = new MemoryStorage(project, "s1");
  const s2 = new MemoryStorage(project, "s2");
  assert.ok(s1.query("legacy", 10).some((m: any) => m.fact === "legacy alpha"), "s1 reads the legacy fact");
  assert.ok(!s2.query("legacy", 10).some((m: any) => m.fact === "legacy alpha"), "s2 does not");

  assert.equal(s1.updateMemory("legacy-1", { fact: "legacy edited" }).ok, true);
  s1.flushToDisk();
  assert.ok(existsSync(join(dir, "legacy-tombstones.jsonl")), "legacy deletion is tombstoned");

  const s1b = new MemoryStorage(project, "s1");
  assert.ok(s1b.query("legacy", 10).some((m: any) => m.fact === "legacy edited"), "edit survives a fresh open");
  const s2b = new MemoryStorage(project, "s2");
  assert.ok(!s2b.query("legacy", 10).some((m: any) => m.fact === "legacy edited"), "edit stays in s1");
});
