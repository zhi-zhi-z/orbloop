// =============================================================================
// KeywordRetriever tests — ranking on top of MemoryStorage.query():
// recency decay (7-day half-life), confidence weighting, access-count boost,
// and the context formatter.
//
// The original CLI had no dedicated test file for src/memory/retriever.ts; this
// one fills that gap with a fake storage so the ranking math is pinned without
// touching disk.
//
// Run: npx tsx --test tests2/memory-retriever.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { KeywordRetriever } from "../src/memory/retriever.js";
import type { MemoryStorage } from "../src/memory/storage.js";
import type {
  ConfidenceLevel,
  MemoryCategory,
  MemoryEntity,
} from "../src/types/memory.js";

const DAY = 24 * 60 * 60 * 1000;

function entity(over: Partial<MemoryEntity> = {}): MemoryEntity {
  const now = Date.now();
  return {
    id: "mem-1",
    fact: "use pnpm",
    category: "project_setup" as MemoryCategory,
    scope: "project:s1",
    source: { agentId: "a", sessionId: "s1" },
    confidence: "auto_medium" as ConfidenceLevel,
    timestamp: now,
    accessCount: 0,
    lastAccessed: now,
    ...over,
  };
}

function fakeStorage(results: MemoryEntity[]) {
  const calls: Array<{ query: string; topK: number; categories?: MemoryCategory[] }> = [];
  const storage = {
    query(query: string, topK: number, categories?: MemoryCategory[]) {
      calls.push({ query, topK, categories });
      return results.slice(0, topK);
    },
  } as unknown as MemoryStorage;
  return { storage, calls };
}

test("retrieve: prefers fresh, confirmed memories over old, low-confidence ones", () => {
  const now = Date.now();
  const old = entity({
    id: "old",
    fact: "old guess",
    confidence: "auto_low",
    timestamp: now - 30 * DAY,
    lastAccessed: now - 30 * DAY,
  });
  const fresh = entity({ id: "fresh", fact: "confirmed fact", confidence: "user_confirmed" });
  const { storage } = fakeStorage([old, fresh]);

  const got = new KeywordRetriever(storage).retrieve("pnpm", 1);

  assert.equal(got.length, 1);
  assert.equal(got[0].entity.id, "fresh");
  assert.ok(got[0].score > 0);
});

test("retrieve: applies the documented weights (confidence × decay × access boost)", () => {
  const now = Date.now();
  const medium = entity({ id: "medium", confidence: "auto_medium", timestamp: now });
  const confirmed = entity({ id: "confirmed", confidence: "user_confirmed", timestamp: now });
  const accessed = entity({
    id: "accessed",
    confidence: "auto_medium",
    timestamp: now,
    accessCount: 5,
  });
  const { storage } = fakeStorage([medium, confirmed, accessed]);

  const got = new KeywordRetriever(storage).retrieve("pnpm", 3);
  const score = (id: string) => got.find((r) => r.entity.id === id)!.score;

  assert.ok(Math.abs(score("confirmed") - 1.0) < 0.02, "user_confirmed × no decay ≈ 1");
  assert.ok(Math.abs(score("medium") - 0.4) < 0.02, "auto_medium ≈ 0.4");
  assert.ok(
    Math.abs(score("accessed") - 0.4 * 1.5) < 0.03,
    "5 accesses give the full 1.5× boost",
  );
});

test("retrieve: passes topK*3 and categories through to storage.query", () => {
  const { storage, calls } = fakeStorage([]);
  new KeywordRetriever(storage).retrieve("editor", 4, ["user_preference"]);
  assert.deepEqual(calls, [{ query: "editor", topK: 12, categories: ["user_preference"] }]);
});

test("formatForContext: labels confidence + scope, empty result yields empty string", () => {
  const retriever = new KeywordRetriever(fakeStorage([]).storage);
  assert.equal(retriever.formatForContext([]), "");

  const text = retriever.formatForContext([
    { entity: entity({ fact: "use pnpm", confidence: "user_confirmed", scope: "global" }), score: 1 },
    { entity: entity({ fact: "2-space indent", confidence: "auto_low", scope: "project:s1" }), score: 0.5 },
  ]);

  assert.match(text, /^## Relevant Memories/);
  assert.match(text, /\[user confirmed\] \[global\] use pnpm/);
  assert.match(text, /\[auto low\] \[project\] 2-space indent/);
});
