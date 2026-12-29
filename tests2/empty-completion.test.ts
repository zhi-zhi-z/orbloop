// =============================================================================
// Empty-completion decision helpers (issue #57).
// Detection must not depend on token thresholds: a provider can report
// finishReason "stop" with zero text and a full max_tokens of invisible
// reasoning, and an empty reply must be judged empty even with no usage.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_TURN_ABORT_THRESHOLD,
  MIN_RECOVERY_MAX_TOKENS,
  isEmptyCompletion,
  describeEmptyCompletion,
  recoveryMaxTokens,
  emptyRecoveryPrompt,
  emptyAbortNotice,
} from "../src/runtime/empty-completion.js";

test("isEmptyCompletion: only 'no text AND no tool call' counts as empty", () => {
  assert.equal(isEmptyCompletion("", []), true);
  assert.equal(isEmptyCompletion("   \n\t ", []), true, "whitespace renders as a blank reply");
  assert.equal(isEmptyCompletion("hello", []), false);
  assert.equal(isEmptyCompletion("", [{ id: "t1" }]), false, "a tool call is progress");
  assert.equal(isEmptyCompletion("thinking", [{ id: "t1" }]), false);
  assert.equal(EMPTY_TURN_ABORT_THRESHOLD, 3);
});

test("describeEmptyCompletion: clipper signature (finishReason stop, completion == maxTokens)", () => {
  const d = describeEmptyCompletion({
    turnText: "",
    toolCalls: [],
    finishReason: "stop",
    usage: { promptTokens: 1000, completionTokens: 8192, totalTokens: 9192 },
    maxTokens: 8192,
  });
  assert.deepEqual(d, {
    finishReason: "stop",
    completionTokens: 8192,
    promptTokens: 1000,
    maxTokens: 8192,
    nearLimit: true,
    usageReported: true,
  });
});

test("describeEmptyCompletion: no usage reported still yields a decision (nulls, not zeros)", () => {
  const d = describeEmptyCompletion({ turnText: "", toolCalls: [], maxTokens: 8192 });
  assert.equal(d.finishReason, "unknown");
  assert.equal(d.completionTokens, null);
  assert.equal(d.promptTokens, null);
  assert.equal(d.nearLimit, false);
  assert.equal(d.usageReported, false);
  assert.equal(d.maxTokens, 8192);
});

test("describeEmptyCompletion: zero-usage chunks are treated as 'not reported'", () => {
  const d = describeEmptyCompletion({
    turnText: "", toolCalls: [], finishReason: "length",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, maxTokens: 8192,
  });
  assert.equal(d.completionTokens, 0);
  assert.equal(d.nearLimit, false);
  assert.equal(d.usageReported, false);
  assert.equal(d.finishReason, "length");
});

test("describeEmptyCompletion: below the cap is not 'near limit'; maxTokens 0 disables the ratio", () => {
  const low = describeEmptyCompletion({
    turnText: "", toolCalls: [], finishReason: "stop",
    usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 }, maxTokens: 8192,
  });
  assert.equal(low.nearLimit, false);
  assert.equal(low.usageReported, true);

  const noCap = describeEmptyCompletion({
    turnText: "", toolCalls: [], finishReason: "stop",
    usage: { completionTokens: 100 }, maxTokens: 0,
  });
  assert.equal(noCap.maxTokens, 0);
  assert.equal(noCap.nearLimit, false);
});

test("recoveryMaxTokens: halves the cap, never below the floor, never above the base", () => {
  assert.equal(recoveryMaxTokens(8192), 4096);
  assert.equal(recoveryMaxTokens(600), 300);
  assert.equal(recoveryMaxTokens(300), Math.min(300, MIN_RECOVERY_MAX_TOKENS));
  assert.equal(recoveryMaxTokens(0), MIN_RECOVERY_MAX_TOKENS, "unknown cap → floor");
  assert.equal(recoveryMaxTokens(Number.NaN), MIN_RECOVERY_MAX_TOKENS);
  for (const base of [1, 100, 256, 1000, 8192, 32768]) {
    const next = recoveryMaxTokens(base);
    assert.ok(next > 0, `cap must stay positive for base ${base}`);
    assert.ok(next <= Math.max(base, MIN_RECOVERY_MAX_TOKENS), `cap must not grow for base ${base}`);
  }
});

test("emptyRecoveryPrompt: names what was reported and asks for one minimal action", () => {
  const diag = describeEmptyCompletion({
    turnText: "", toolCalls: [], finishReason: "stop",
    usage: { promptTokens: 1234, completionTokens: 8192, totalTokens: 9426 }, maxTokens: 8192,
  });
  const text = emptyRecoveryPrompt({ streak: 1, diagnostics: diag, nextMaxTokens: 4096 });
  assert.ok(text.startsWith("[RECOVERY]"), "must be a recovery instruction");
  assert.match(text, /no text and no tool call/);
  assert.match(text, /finishReason=stop/);
  assert.match(text, /8192 output tokens of a 8192-token cap/);
  assert.match(text, /clipped at the cap/);
  assert.match(text, /cap is 4096 tokens/);
  assert.match(text, /ONE tool|ONE sentence/);

  const noStrategy = emptyRecoveryPrompt({ streak: 2, diagnostics: diag, nextMaxTokens: 4096, failedStrategies: [] });
  assert.ok(!noStrategy.includes("Approaches that already failed"), "no empty failed list");

  const withStrategy = emptyRecoveryPrompt({ streak: 2, diagnostics: diag, nextMaxTokens: 4096, failedStrategies: ["Context overflow"] });
  assert.match(withStrategy, /already failed this turn: Context overflow/);
});

test("emptyRecoveryPrompt: no-usage empty reply reports 'unreported' instead of a number", () => {
  const diag = describeEmptyCompletion({ turnText: "", toolCalls: [], maxTokens: 8192 });
  const text = emptyRecoveryPrompt({ streak: 1, diagnostics: diag, nextMaxTokens: 4096 });
  assert.match(text, /finishReason=unknown/);
  assert.match(text, /unreported amount of output/);
  assert.ok(!text.includes("clipped at the cap"));
  assert.match(text, /cap is 4096 tokens/);
});

test("emptyAbortNotice: carries the report and an executable next step", () => {
  const diag = describeEmptyCompletion({
    turnText: "", toolCalls: [], finishReason: "stop",
    usage: { promptTokens: 900, completionTokens: 8192, totalTokens: 9092 }, maxTokens: 8192,
  });
  const text = emptyAbortNotice({ streak: 3, diagnostics: diag });
  assert.match(text, /连续 3 次返回空内容/);
  assert.match(text, /finishReason=stop/);
  assert.match(text, /completionTokens=8192 \/ 上限 8192/);
  assert.match(text, /已顶到输出上限/);
  assert.match(text, /\/model/);
  assert.match(text, /\/rewind/);
  assert.ok(!text.includes("未回报"));
});

test("emptyAbortNotice: says so when the provider reported no usage", () => {
  const diag = describeEmptyCompletion({ turnText: "", toolCalls: [], maxTokens: 8192 });
  const text = emptyAbortNotice({ streak: 3, diagnostics: diag });
  assert.match(text, /completionTokens=未回报/);
  assert.match(text, /provider 未回报 usage/);
});
