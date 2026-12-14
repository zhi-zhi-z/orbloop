// =============================================================================
// Shared group budget ledger — rolling-hour turns/tokens across member instances.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordGroupSpend, groupSpendLastHour, compactGroupLedger } from "../src/coordination/group-budget.js";
import { groupsDir } from "../src/coordination/groups.js";

test("groupSpendLastHour sums shared records and ignores stale/malformed lines", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-budget-"));
  process.env.OUROBOROS_DATA_HOME = home;
  const now = 10_000_000;
  recordGroupSpend("g-budget-1", "s1", 100, now);
  recordGroupSpend("g-budget-1", "s2", 250, now - 1000);
  recordGroupSpend("g-budget-1", "s1", 999, now - 2 * 60 * 60 * 1000); // stale
  appendFileSync(join(groupsDir(), "g-budget-1", "autonomy-spend.jsonl"), "{broken\n", "utf-8");

  assert.deepEqual(groupSpendLastHour("g-budget-1", now), { turns: 2, tokens: 350 });
  rmSync(home, { recursive: true, force: true });
});

test("groupSpendLastHour: missing/invalid group is empty, never throws", () => {
  assert.deepEqual(groupSpendLastHour("g-does-not-exist-1"), { turns: 0, tokens: 0 });
  assert.deepEqual(groupSpendLastHour("../evil"), { turns: 0, tokens: 0 });
});

test("compactGroupLedger drops stale and malformed records, keeps the rolling hour", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-budget-compact-"));
  process.env.OUROBOROS_DATA_HOME = home;
  const now = 10_000_000;
  recordGroupSpend("g-compact-1", "s1", 100, now);
  recordGroupSpend("g-compact-1", "s2", 999, now - 2 * 60 * 60 * 1000);
  appendFileSync(join(groupsDir(), "g-compact-1", "autonomy-spend.jsonl"), "{broken\n", "utf-8");

  assert.deepEqual(compactGroupLedger("g-compact-1", now), { removed: 2, kept: 1 });
  const lines = readFileSync(join(groupsDir(), "g-compact-1", "autonomy-spend.jsonl"), "utf-8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(groupSpendLastHour("g-compact-1", now), { turns: 1, tokens: 100 });
  rmSync(home, { recursive: true, force: true });
});

test("recordGroupSpend compacts once the ledger exceeds the size threshold", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-budget-threshold-"));
  process.env.OUROBOROS_DATA_HOME = home;
  const now = 10_000_000;
  const dir = join(groupsDir(), "g-big-1");
  mkdirSync(dir, { recursive: true });
  const old = Array.from({ length: 1000 }, () => JSON.stringify({ at: now - 2 * 60 * 60 * 1000, sessionId: "s", tokens: 1 })).join("\n") + "\n";
  writeFileSync(join(dir, "autonomy-spend.jsonl"), old, "utf-8");

  recordGroupSpend("g-big-1", "s", 10, now);
  const lines = readFileSync(join(dir, "autonomy-spend.jsonl"), "utf-8").trim().split("\n");
  assert.equal(lines.length, 1, "old records should be compacted after the append");
  assert.deepEqual(groupSpendLastHour("g-big-1", now), { turns: 1, tokens: 10 });
  rmSync(home, { recursive: true, force: true });
});
