// =============================================================================
// Ask dedupe — suppress identical target+question repeats within the window.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { askKey, shouldSuppressAsk } from "../src/coordination/ask-dedupe.js";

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
