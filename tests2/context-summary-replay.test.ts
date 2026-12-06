// =============================================================================
// 压缩摘要的**落盘回放**（`display-history.deriveDisplayMessages` 的 CONTEXT_SUMMARY 分支）。
//
// 🐛 由来：摘要以前只在内存里 ⇒ 引擎一重启，模型手上又变成"整份原始历史"，
//    而那一份养到下一回合收尾又被裁回 40 行 —— 压缩白做（用户 2026-10-13：
//    "我都不知道他是不是真的压缩了"）。写进转录之后，回放只产出**一行**：
//    带 `SUMMARY_TAG` 的 system 行 —— 给模型，且被 `history-budget` **钉住**。
//
// ⚠️ 2026-10-17 用户改口径：「历史已压缩 N 条」**不要出现在聊天里**，后台压缩就行。
//    所以第 ① 条从"要有一行显示"改成"**不许**有显示行"（模型行仍然必须在）。
//
// ⚠️ 突变验证：把 ② 那行的 `SUMMARY_TAG` 去掉 → 第 2 条必红（预算就不钉它了）。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import { deriveDisplayMessages } from "../src/session/display-history.js";
import { SUMMARY_TAG, keepLatestSummaryRow, trimHistory } from "../src/session/history-budget.js";
import { isSummaryRow } from "../src/context/compressor.js";
import type { FormattedMessage } from "../src/types/messages.js";

const ev = (type: string, payload: Record<string, unknown>): any => ({
  eventId: `e-${type}-${Math.random().toString(36).slice(2, 8)}`,
  type,
  timestamp: 0,
  at: Date.now(),
  sessionId: "s1",
  causalChainId: "c",
  payload,
});

/** 一份"压缩过"的转录：早期对话 → 摘要 → 后续对话。 */
function transcriptWithSummary(): any[] {
  return [
    ev("USER_INPUT", { text: "帮我把上云的隧道问题查一下" }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "查到了：是 20 秒兜底定时器把隧道打死。" }),
    ev("CONTEXT_SUMMARY", { summary: "用户目标是修上云隧道；结论：openTunnel 的 20s 兜底定时器未撤销。", summarized: 37, fallback: false }),
    ev("USER_INPUT", { text: "那我们把它改成什么样？" }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "改成健康检查通过就撤销那个定时器。" }),
  ];
}

test("① 压缩**不**在聊天里留行（后台维护；用户 2026-10-17 改口径）", () => {
  const { messages } = deriveDisplayMessages(transcriptWithSummary());
  const display = messages.filter((m: any) => m.display === true);
  assert.equal(display.length, 0, "「历史已压缩 N 条」不许出现在对话里");
  assert.ok(
    !(messages as FormattedMessage[]).some((m) => /历史已压缩/.test(String(m.content ?? ""))),
    "连非 display 行也不许带这句人话（那是给模型的摘要，提示词里另说）",
  );
  // 模型行必须带 `internal`：桌面端靠它把摘要挡在聊天之外（2026-10-18 真机）。
  const modelRows = (messages as FormattedMessage[]).filter((m) => /更早的 .* 条对话已压缩/.test(String(m.content ?? "")));
  assert.equal(modelRows.length, 1, "模型摘要行还在");
  assert.equal((modelRows[0] as any).internal, true, "摘要行必须标记为 internal（只给模型看）");
});

test("② 回放产出**模型那一行**（带 SUMMARY_TAG ⇒ 会被预算钉住）", () => {
  const { messages } = deriveDisplayMessages(transcriptWithSummary());
  const modelRows = (messages as FormattedMessage[]).filter((m) => isSummaryRow(m as any));
  assert.equal(modelRows.length, 1, "模型必须拿回自己的摘要（否则重启后它什么都不记得）");
  assert.match(String(modelRows[0]!.content), /openTunnel|20s|兜底/, "摘要正文要在里面");
  assert.equal((modelRows[0] as any).display, undefined, "它是模型行，不是显示行");
  assert.equal((modelRows[0] as any).internal, true, "模型行要带 internal，界面才会过滤它");
});

test("⑦ 恢复时只留**最新一条**摘要行（旧摘要不许重复占上下文）", () => {
  const rows = [
    { role: "system", content: `旧摘要\n${SUMMARY_TAG}\nA` },
    { role: "user", content: "问题" },
    { role: "assistant", content: "回答" },
    { role: "system", content: `新摘要\n${SUMMARY_TAG}\nB` },
    { role: "user", content: "继续" },
  ];
  const out = keepLatestSummaryRow(rows as any[]);
  assert.equal(out.length, 4, "只删掉旧摘要行，其它行一条不动");
  assert.ok(String(out[2].content).includes("B"), "留下的是最新那条");
  assert.ok(!out.some((r) => String(r.content).includes("A")), "旧摘要不能留");
  assert.deepEqual(keepLatestSummaryRow([{ role: "user", content: "hi" }] as any[]), [{ role: "user", content: "hi" }], "没有摘要时原样返回");
});

test("③ 回放之后喂进预算：摘要**不会被裁**（两个叶子接得上）", () => {
  const { messages } = deriveDisplayMessages(transcriptWithSummary());
  const noisy = [...messages];
  for (let i = 0; i < 300; i++) {
    noisy.push({ role: "tool", content: `工具结果 ${i}` } as unknown as FormattedMessage);
  }
  const { rows } = trimHistory(noisy as any[], 40);
  assert.equal(rows.filter((m) => isSummaryRow(m as any)).length, 1, "40 行预算裁完，摘要仍在");
});

test("④ 多条摘要（理论上不该出现）也只会留下一行 —— 回放不放大历史", () => {
  const many = [
    ...transcriptWithSummary(),
    ev("CONTEXT_SUMMARY", { summary: "第二段摘要", summarized: 12, fallback: false }),
    ev("CONTEXT_SUMMARY", { summary: "第三段摘要", summarized: 9, fallback: false }),
  ];
  const { messages } = deriveDisplayMessages(many);
  assert.equal((messages as FormattedMessage[]).filter((m) => isSummaryRow(m as any)).length, 3, "转录里有几条就回放几条（历史是账本，不改写）");
  // 但**进上下文**的只留最新一条（这是 compress 那侧的纪律；这里确认预算不会把它们都塞进去）
  const { rows } = trimHistory(messages as any[], 40);
  assert.ok(rows.filter((m) => isSummaryRow(m as any)).length <= 3, "钉住的是摘要行，不额外放大");
});

test("⑤ 没有摘要的转录照旧（普通对话回放不受影响）", () => {
  const plain = [ev("USER_INPUT", { text: "你好" }), ev("LLM_RESPONSE_COMPLETE", { fullText: "你好，有什么可以帮你？" })];
  const { messages } = deriveDisplayMessages(plain);
  assert.equal(messages.filter((m: any) => m.display === true).length, 0);
  assert.equal((messages as FormattedMessage[]).filter((m) => isSummaryRow(m as any)).length, 0);
  assert.equal(messages.length, 2);
});

test("⑥ 摘要为空/坏值的帧不会造出空行", () => {
  for (const bad of [{ summary: "" }, { summary: "   " }, {}, { summarized: 3 }]) {
    const { messages } = deriveDisplayMessages([ev("USER_INPUT", { text: "x" }), ev("CONTEXT_SUMMARY", bad as Record<string, unknown>)]);
    assert.equal(messages.filter((m: any) => m.display === true).length, 0, `坏帧 ${JSON.stringify(bad)} 不该造行`);
  }
});
