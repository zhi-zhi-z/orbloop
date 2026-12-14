// =============================================================================
// Autonomy gates — pure scheduling decisions for group autonomous turns.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { cycleDue, canWakeOnMessage, pruneHour, withinTokenBudget } from "../src/coordination/autonomy-gate.js";

test("cycleDue: patrol/always are lead-only", () => {
  const base = { now: 100_000, lastAt: 0, intervalMs: 10_000, currentFp: "a", lastFp: "b" };
  assert.equal(cycleDue({ ...base, mode: "patrol", role: "lead" }), true);
  assert.equal(cycleDue({ ...base, mode: "patrol", role: "member" }), false);
  assert.equal(cycleDue({ ...base, mode: "always", role: "member" }), false);
  assert.equal(cycleDue({ ...base, mode: "on-message", role: "lead" }), false);
});

test("cycleDue: interval and fingerprint both gate the wake", () => {
  const base = { mode: "patrol" as const, role: "lead", currentFp: "a" };
  assert.equal(cycleDue({ ...base, now: 5_000, lastAt: 0, intervalMs: 10_000, lastFp: "b" }), false);
  assert.equal(cycleDue({ ...base, now: 20_000, lastAt: 0, intervalMs: 10_000, lastFp: "a" }), false);
  assert.equal(cycleDue({ ...base, now: 20_000, lastAt: 0, intervalMs: 10_000, lastFp: "b" }), true);
});

test("canWakeOnMessage: cooldown and rolling-hour cap", () => {
  const now = 1_000_000;
  assert.equal(canWakeOnMessage({ now, lastAt: now - 5_000, cooldownMs: 10_000, turnTimes: [], maxTurnsPerHour: 30 }), false);
  assert.equal(canWakeOnMessage({ now, lastAt: now - 15_000, cooldownMs: 10_000, turnTimes: [], maxTurnsPerHour: 30 }), true);
  assert.equal(
    canWakeOnMessage({ now, lastAt: now - 15_000, cooldownMs: 10_000, turnTimes: Array(30).fill(now - 1000), maxTurnsPerHour: 30 }),
    false,
    "30 turns in the last hour must block the 31st",
  );
  assert.equal(
    canWakeOnMessage({ now, lastAt: now - 15_000, cooldownMs: 10_000, turnTimes: Array(30).fill(now - 2 * 60 * 60 * 1000), maxTurnsPerHour: 30 }),
    true,
    "turns older than an hour must not count",
  );
});

test("pruneHour keeps only the rolling hour", () => {
  const now = 10_000_000;
  assert.deepEqual(pruneHour([now - 3_600_001, now - 1000, now], now), [now - 1000, now]);
});

test("withinTokenBudget: rolling-hour spend, ignores stale entries", () => {
  const now = 10_000_000;
  const spend = [
    { at: now - 1000, tokens: 120_000 },
    { at: now - 2 * 60 * 60 * 1000, tokens: 999_999 },
  ];
  assert.equal(withinTokenBudget(spend, now, 200_000), true);
  assert.equal(withinTokenBudget([...spend, { at: now, tokens: 80_000 }], now, 200_000), false);
});
