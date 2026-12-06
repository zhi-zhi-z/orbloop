// =============================================================================
// compression-trigger tests —— 钉住「什么时候收拾上下文」这条策略。
//
// 本仓库策略（2026-12-06 适配）：
//   · 圆环/压缩线按**模型真实窗口**算；
//   · 到 **85%** 自动压缩（1M → 891k），不要 80k 就压；
//   · 任务执行中途也要压，不能等用户下一条消息。
//
// 这条用例同时守住「环境变量覆盖不得把门槛推到窗口 95% 以上」。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COMPRESSION_TRIGGER_RATIO, compressionTriggerTokens, shouldCompress,
} from "../src/llm/token-counter.js";

const BIG = 1_048_576;   // 1M
const MID = 131_072;     // 128k
const SMALL = 32_768;    // 32k

test("压缩线是窗口的 85%，不是固定 80k", () => {
  assert.equal(COMPRESSION_TRIGGER_RATIO, 0.85);
  assert.equal(compressionTriggerTokens(BIG, "l1", {}), 891_290);
  assert.equal(compressionTriggerTokens(BIG, "l2", {}), 891_290);
  assert.equal(compressionTriggerTokens(MID, "l1", {}), 111_411);
  assert.equal(compressionTriggerTokens(SMALL, "l1", {}), 27_853);
});

test("L1 与 L2 同一条线：先无损截断，截断后仍超线才摘要", () => {
  for (const win of [SMALL, MID, BIG]) {
    assert.equal(
      compressionTriggerTokens(win, "l2", {}),
      compressionTriggerTokens(win, "l1", {}),
      `窗口 ${win}：两个阶段必须共用 85% 线`,
    );
  }
});

test("30 万 token 的上下文在 891k 线下不压；到 891k 才压", () => {
  assert.ok(!shouldCompress(300_000, BIG, COMPRESSION_TRIGGER_RATIO));
  assert.ok(shouldCompress(891_290, BIG, COMPRESSION_TRIGGER_RATIO));
});

test("环境变量覆盖仍然可用，但不得把门槛推到窗口 95% 以上", () => {
  const env = { OUROBOROS_L1_TRIGGER_TOKENS: "60000", OUROBOROS_L2_TRIGGER_TOKENS: "120000" };
  assert.equal(compressionTriggerTokens(BIG, "l1", env), 60_000);
  assert.equal(compressionTriggerTokens(BIG, "l2", env), 120_000);
  // 小窗口：覆盖值被 95% 硬上限夹住，不能超过窗口本身
  assert.equal(compressionTriggerTokens(SMALL, "l1", env), Math.round(SMALL * 0.95));
  // 非法值退回 85%，不炸
  assert.equal(compressionTriggerTokens(BIG, "l1", { OUROBOROS_L1_TRIGGER_TOKENS: "abc" }), 891_290);
  assert.equal(compressionTriggerTokens(BIG, "l1", { OUROBOROS_L1_TRIGGER_TOKENS: "0" }), 891_290);
});
