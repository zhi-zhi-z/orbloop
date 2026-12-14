// =============================================================================
// Shared group budget ledger — rolling-hour turns/tokens across member instances.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordGroupSpend, groupSpendLastHour } from "../src/coordination/group-budget.js";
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
