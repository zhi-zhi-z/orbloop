// =============================================================================
// Memory Storage unit tests — the user-editable memory path (item 7):
// updateMemory (in-place edit) / removeMemory (terminal delete) /
// reloadIfChanged (another process's edit is visible on the next read).
// Run: npx tsx tests/memory-storage.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "../src/memory/storage.js";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "ouro-mem-"));
}

function makeStorage(dir: string): MemoryStorage {
  return new MemoryStorage(join(dir, "proj"));
}

const src = { agentId: "a", sessionId: "s" };

test("updateMemory edits a working memory in place and the peer engine reads the new fact", () => {
  const home = tempHome();
  process.env.OUROBOROS_DATA_HOME = home;
  const a = makeStorage(home);
  const e = a.write({ fact: "alpha first draft", category: "general", scope: "project:proj", source: src, confidence: "auto_medium" });
  a.flushToDisk();

  // A second instance (the system engine applying a user edit) rewrites the file.
  const b = makeStorage(home);
  assert.equal(b.updateMemory(e.id, { fact: "alpha edited" }).ok, true);
  b.flushToDisk();

  // The first instance sees it on its next read — no restart, no broadcast.
  a.reloadIfChanged();
  const hit = a.recent(20).find((m) => m.id === e.id);
  assert.ok(hit, "edited memory must still exist after reload");
  assert.equal(hit!.fact, "alpha edited");
  rmSync(home, { recursive: true, force: true });
});

test("updateMemory on a missing id reports an error and leaves state untouched", () => {
  const home = tempHome();
  process.env.OUROBOROS_DATA_HOME = home;
  const a = makeStorage(home);
  assert.equal(a.updateMemory("mem-nope", { fact: "x" }).ok, false);
  assert.equal(a.removeMemory("mem-nope").ok, false);
  assert.deepEqual(a.counts(), { working: 0, longterm: 0, archive: 0 });
  rmSync(home, { recursive: true, force: true });
});

test("removeMemory is terminal: a peer's later write + flush cannot resurrect it", () => {
  const home = tempHome();
  process.env.OUROBOROS_DATA_HOME = home;
  const a = makeStorage(home);
  const gone = a.write({ fact: "doomed fact", category: "general", scope: "project:proj", source: src, confidence: "auto_medium" });
  a.write({ fact: "keeper fact", category: "general", scope: "project:proj", source: src, confidence: "auto_medium" });
  a.flushToDisk();

  assert.equal(a.removeMemory(gone.id).ok, true);
  a.flushToDisk();

  // Peer instance starts from the post-delete disk state, writes more, rewrites.
  const b = makeStorage(home);
  b.write({ fact: "brand new fact", category: "general", scope: "project:proj", source: src, confidence: "auto_medium" });
  b.flushToDisk();

  const c = makeStorage(home);
  const ids = c.recent(50).map((m) => m.id);
  assert.ok(!ids.includes(gone.id), "deleted memory must stay gone across a full peer rewrite");
  assert.equal(c.counts().working, 2, "keeper + brand new");
  rmSync(home, { recursive: true, force: true });
});

test("reloadIfChanged reloads caches only when a tier file changed on disk", () => {
  const home = tempHome();
  process.env.OUROBOROS_DATA_HOME = home;
  const a = makeStorage(home);
  const e = a.write({ fact: "original", category: "general", scope: "project:proj", source: src, confidence: "auto_medium" });
  a.flushToDisk();

  // Unchanged disk → reload is a no-op, instance keeps its cached fact.
  const before = a.counts().working;
  a.reloadIfChanged();
  assert.equal(a.counts().working, before);

  // Peer edits on disk → next reload picks it up.
  const b = makeStorage(home);
  b.updateMemory(e.id, { fact: "changed on disk" });
  b.flushToDisk();
  a.reloadIfChanged();
  assert.equal(a.recent(10)[0].fact, "changed on disk");
  rmSync(home, { recursive: true, force: true });
});

test("query: unrelated text returns nothing instead of top-K filler", () => {
  const home = tempHome();
  process.env.OUROBOROS_DATA_HOME = home;
  const a = makeStorage(home);
  a.write({ fact: "alpha fact", category: "general", scope: "project:proj", source: src, confidence: "user_confirmed" });
  a.write({ fact: "beta fact", category: "general", scope: "project:proj", source: src, confidence: "user_confirmed" });
  a.flushToDisk();

  assert.equal(a.query("zzz-no-match", 10).length, 0, "no keyword hit means no result");
  assert.deepEqual(a.query("alpha", 10).map((m) => m.fact), ["alpha fact"]);
  rmSync(home, { recursive: true, force: true });
});
