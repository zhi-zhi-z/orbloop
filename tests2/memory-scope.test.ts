// =============================================================================
// Memory isolation regression: a MemoryStorage owned by session s2 must not
// read, forget, or delete facts owned by session s1 (global stays shared).
// Run: npx tsx --test tests2/memory-scope.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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
