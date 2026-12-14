// =============================================================================
// Ask dedupe — suppress identical target+question repeats within the window.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  askKey,
  shouldSuppressAsk,
  createAskTurnBudget,
  resetAskTurnBudget,
  askBudgetBlock,
  recordAskSent,
  MAX_ASKS_PER_TURN,
  MAX_ASKS_PER_TARGET_PER_TURN,
} from "../src/coordination/ask-dedupe.js";

test("askKey normalizes whitespace and distinguishes target/question", () => {
  assert.equal(askKey(" b1 ", "  build? "), askKey("b1", "build?"));
  assert.notEqual(askKey("b1", "build?"), askKey("b2", "build?"));
  assert.notEqual(askKey("b1", "build?"), askKey("b1", "test?"));
});

test("shouldSuppressAsk: duplicate within 120s is suppressed; after it is allowed", () => {
  const now = 1_000_000;
  assert.equal(shouldSuppressAsk(undefined, now), false);
  assert.equal(shouldSuppressAsk(now - 1_000, now), true);
  assert.equal(shouldSuppressAsk(now - 120_001, now), false);
  assert.equal(shouldSuppressAsk(now - 2_000, now, 1_000), false);
});

test("ask turn budget: per-target cap, total cap, reset, and no counting for suppressed duplicates", () => {
  const b = createAskTurnBudget();
  assert.equal(askBudgetBlock(b, "A"), null);
  recordAskSent(b, "A");
  recordAskSent(b, "A");
  assert.match(askBudgetBlock(b, "A") ?? "", /Already asked A 2 times/);
  assert.equal(askBudgetBlock(b, "B"), null, "per-target cap does not block another target");
  recordAskSent(b, "B");
  recordAskSent(b, "B");
  assert.equal(b.total, MAX_ASKS_PER_TURN);
  assert.match(askBudgetBlock(b, "C") ?? "", /Ask limit reached/);
  assert.equal(b.byTarget.get("A"), MAX_ASKS_PER_TARGET_PER_TURN);

  resetAskTurnBudget(b);
  assert.equal(b.total, 0);
  assert.equal(b.byTarget.size, 0);
  assert.equal(askBudgetBlock(b, "A"), null);
});
