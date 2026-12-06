// =============================================================================
// 压缩摘要的三道闸（不变量 I3）：**生成侧封顶 / 写入侧硬截断 / 上下文里只留一条**。
//
// 用户 2026-10-13："摘要仍然需要，但绝对不能过长，也不能越滚越长。"
// 这三条各有一个"做不到"的机制，缺一条"越滚越长"就会回来（Codex 那条"摘要的摘要"退化
// 是业界已经踩过的坑，我们不许踩）。
//
// ⚠️ 突变验证：把 `summarizeHistory` 末尾的 `keptSystem` 过滤改成 `systemMessages`
//    → 第 3、4 条必红；把 `capSummary` 直接 `return t` → 第 1、2 条必红。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import { SUMMARY_MAX_CHARS, capSummary, isSummaryRow, summarizeHistory } from "../src/context/compressor.js";
import { SUMMARY_TAG, trimHistory } from "../src/session/history-budget.js";
import type { FormattedMessage } from "../src/types/messages.js";

/** 一条"话痨 summarizer"（返回 1 万字）—— 模拟模型不听话。 */
const chatty = async (): Promise<string> => `摘要内容`.repeat(2500);

/** 一段"更长"的对话（足够多，能触发压缩）。 */
function longHistory(turns: number): FormattedMessage[] {
  const msgs: FormattedMessage[] = [];
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: "user", content: `第 ${i} 轮：把网关那条链路看一下` } as FormattedMessage);
    msgs.push({ role: "assistant", content: `第 ${i} 轮答复：已经确认了 ${i} 号路由` } as FormattedMessage);
  }
  return msgs;
}

const summaryRows = (msgs: FormattedMessage[]): FormattedMessage[] => msgs.filter((m) => isSummaryRow(m as any));

test("① 写入侧硬截断：话痨 summarizer 也超不过硬顶，而且**带截断标记**（不许静默截）", () => {
  const short = "很短";
  assert.equal(capSummary(short), short, "没超就原样");

  const long = "字".repeat(SUMMARY_MAX_CHARS * 3);
  const capped = capSummary(long);
  assert.ok(capped.length <= SUMMARY_MAX_CHARS, `必须 ≤ ${SUMMARY_MAX_CHARS}，实得 ${capped.length}`);
  assert.match(capped, /已截断/, "截断必须留标记（读者要看得出来少了东西）");
  assert.match(capped, /history search/, "标记里要告诉读者**怎么查回**（渐进式披露的入口）");
});

test("② 生成侧封顶：话痨 summarizer 走完整条流水线，落下来的摘要仍 ≤ 硬顶", async () => {
  const res = await summarizeHistory(longHistory(40), chatty, { keepLast: 12 });
  assert.ok(res.summarizedCount > 0, "该压的压了");
  assert.equal(res.fallback, false);
  assert.ok(res.summary.length <= SUMMARY_MAX_CHARS, `交给上下文/落盘的摘要必须被截断，实得 ${res.summary.length}`);
  assert.equal(summaryRows(res.messages as FormattedMessage[]).length, 1, "上下文里只有一条摘要行");
});

test("⭐⭐ 只留**最新一条**摘要（旧的被替换，不是追加）—— 这是「不越滚越长」的第三道闸", async () => {
  const withOld = [
    { role: "system", content: `[更早的 30 条对话已压缩为以下摘要]\n${SUMMARY_TAG}\n上一轮的旧摘要` },
    ...longHistory(40),
  ] as FormattedMessage[];
  const res = await summarizeHistory(withOld, chatty, { keepLast: 12 });
  const rows = summaryRows(res.messages as FormattedMessage[]);
  assert.equal(rows.length, 1, `压缩后只许有一条摘要行，实得 ${rows.length}`);
  assert.ok(!String(rows[0]!.content).includes("上一轮的旧摘要"), "留下的必须是**新的**那条");
});

test("⭐⭐ 连压 20 次：摘要行**仍然只有一条**、长度不增长（累积退化不可能）", async () => {
  let msgs = longHistory(30) as FormattedMessage[];
  const sizes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const res = await summarizeHistory(msgs, chatty, { keepLast: 12 });
    if (res.summarizedCount === 0) break;
    msgs = res.messages as FormattedMessage[];
    const rows = summaryRows(msgs);
    assert.equal(rows.length, 1, `第 ${i + 1} 次压缩后摘要行数必须还是 1`);
    sizes.push(rows[0]!.content.length);
    // 每轮再补一点"新历史"，模拟真实使用
    msgs = [...msgs, { role: "user", content: `第 ${i} 次之后的新问题` } as FormattedMessage, ...longHistory(14)];
  }
  assert.ok(sizes.length >= 3, `至少压了几次才有意义（实得 ${sizes.length}）`);
  assert.ok(Math.max(...sizes) <= SUMMARY_MAX_CHARS + 64, `摘要行长度必须封顶，实得 max=${Math.max(...sizes)}`);
  assert.equal(sizes[sizes.length - 1], sizes[0], "每一轮的摘要行长度一致（没有累积）");
});

test("③ 摘要行被 `history-budget` **钉住**：两个叶子合起来才成立（压缩完不会当回合就被裁）", async () => {
  const res = await summarizeHistory(longHistory(30), chatty, { keepLast: 12 });
  const msgs = res.messages as FormattedMessage[];
  // 再堆一堆工具噪声把预算撑爆
  const noisy = [...msgs];
  for (let i = 0; i < 200; i++) {
    noisy.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "ouroboros:bash", args: {} }] } as unknown as FormattedMessage);
    noisy.push({ role: "tool", content: `结果 ${i}`, toolCallId: `c${i}` } as unknown as FormattedMessage);
  }
  const { rows } = trimHistory(noisy as any[], 40);
  assert.equal(summaryRows(rows as unknown as FormattedMessage[]).length, 1, "⭐ 40 行预算裁完，摘要必须还在");
});

test("④ `isSummaryRow` 只认带标记的 system 行（别把普通 system 行误判成摘要）", () => {
  assert.equal(isSummaryRow({ role: "system", content: `x ${SUMMARY_TAG} y` }), true);
  assert.equal(isSummaryRow({ role: "system", content: "普通的系统提示" }), false);
  assert.equal(isSummaryRow({ role: "user", content: `${SUMMARY_TAG}` }), false, "user 行不算");
  assert.equal(isSummaryRow(undefined), false);
});

test("⑤ summarizer 抛错 ⇒ 退回 snip（绝不把上下文搞坏），且没有摘要行混进去", async () => {
  const boom = async (): Promise<string> => { throw new Error("模型挂了"); };
  const res = await summarizeHistory(longHistory(40), boom, { keepLast: 12 });
  assert.equal(res.fallback, true, "失败要如实报 fallback");
  assert.equal(summaryRows(res.messages as FormattedMessage[]).length, 0, "没摘要就不许有摘要行");
});
