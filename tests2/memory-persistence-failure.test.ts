// P1 empty-catch hardening: memory tier write failure must surface, never
// silently report success while dropping facts. Tombstone writes also throw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "../src/memory/storage.js";

test("MemoryStorage.write throws when both atomic and fallback persistence fail", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-memfail-"));
  const old = process.env.OUROBOROS_DATA_HOME;
  process.env.OUROBOROS_DATA_HOME = home;
  try {
    const storage = new MemoryStorage(join(home, "project"), "s1");
    const workingPath = (storage as any).workingPath as string;
    // Make the tier target a directory: tmp write succeeds, rename over the
    // directory fails, direct fallback write also fails (EISDIR/EPERM).
    mkdirSync(workingPath, { recursive: true });
    assert.throws(
      () => storage.write({ fact: "must not silently drop", category: "general", scope: "session:s1", source: { agentId: "a", sessionId: "s1" }, confidence: "auto_high" }),
      /failed to persist|EISDIR|EPERM|EACCES/i,
      "persistence failure must surface to the caller",
    );
  } finally {
    if (old === undefined) delete process.env.OUROBOROS_DATA_HOME; else process.env.OUROBOROS_DATA_HOME = old;
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
});
