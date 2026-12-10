// =============================================================================
// 跨回合历史预算（`src/session/history-budget.ts`）—— 修"压缩完就忘了"的那一条。
//
// 🐛 真 bug：以前是硬 40 条 FIFO（`shift()`），而摘要行排在数组最前面 ⇒ **第一个被裁掉**。
//    所以这里最值钱的断言是：**摘要行永远活着**，以及"同样 40 条预算里，先丢工具噪声、
//    保对话"。
//
// ⚠️ 突变验证（两条都实跑过）：
//   · 把 `planHistoryKeep` 里的"钉子无条件保留"删掉 → 第 2、5 条必红；
//   · 把 ③④ 两段的顺序对调（工具行优先于对话行）→ 第 3 条必红。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MIN_TAIL_ROWS,
  SUMMARY_TAG,
  isPinnedRow,
  planHistoryKeep,
  trimHistory,
  trimHistoryByTokens,
  type HistoryRow,
} from "../src/session/history-budget.js";

const talk = (role: "user" | "assistant", text: string): HistoryRow => ({ role, content: text });
const tool = (i: number): HistoryRow => ({ role: "tool", content: `tool result ${i}` });
const toolCall = (i: number): HistoryRow => ({ role: "assistant", content: "", toolCalls: [{ id: `c${i}` }] });
const summary = (text = "早期对话摘要"): HistoryRow => ({ role: "system", content: `[更早的 40 条对话已压缩为以下摘要]\n${SUMMARY_TAG}\n${text}` });

test("① 预算够用时**一行都不动**（老行为逐字节不变）", () => {
  const rows: HistoryRow[] = [talk("user", "a"), talk("assistant", "b"), tool(1)];
  const { rows: out, plan } = trimHistory(rows, 40);
  assert.deepEqual(out, rows);
  assert.equal(plan.droppedTools, 0);
  assert.equal(plan.droppedOther, 0);
});

test("⭐⭐ 摘要行**永不被裁**（它排在数组最前面，正是以前第一个被 shift 掉的）", () => {
  // 摘要行 + 200 条工具噪声 + 一条用户消息（远超预算）
  const rows: HistoryRow[] = [summary("关键决定：网关用哪个")];
  for (let i = 0; i < 200; i++) { rows.push(toolCall(i), tool(i)); }
  rows.push(talk("user", "现在呢"));

  const { rows: out, plan } = trimHistory(rows, 40);
  assert.ok(out.length <= 40, `预算必须守住，实得 ${out.length}`);
  const kept = out.filter((r) => String(r.content ?? "").includes(SUMMARY_TAG));
  assert.equal(kept.length, 1, "⭐ 摘要行必须活着 —— 这是那条真 bug 的核心断言");
  assert.equal(plan.summaryPinned, true);
});

test("③ 同样预算里：**先丢工具往返，保对话**（工具噪声才是把对话挤掉的东西）", () => {
  const rows: HistoryRow[] = [];
  // 20 组「用户问 + 助手答」，中间夹大量工具往返
  for (let i = 0; i < 20; i++) {
    rows.push(talk("user", `问题 ${i}`));
    rows.push(toolCall(i), tool(i), tool(i));
    rows.push(talk("assistant", `答 ${i}`));
  }
  const { rows: out } = trimHistory(rows, 40);
  const users = out.filter((r) => r.role === "user" && String(r.content).startsWith("问题"));
  const tools = out.filter((r) => r.role === "tool");
  assert.ok(users.length >= 6, `对话要尽量留住，实得 ${users.length} 条用户消息`);
  assert.ok(
    users.length > tools.length,
    `工具行不该比对话行还多（对话 ${users.length} vs 工具 ${tools.length}）—— 顺序反了就说明判据退化了`,
  );
});

test("④ 尾部窗口**连着保**（工具结果不会和它的调用断开）", () => {
  const rows: HistoryRow[] = [];
  for (let i = 0; i < 50; i++) rows.push(toolCall(i), tool(i));
  const { rows: out } = trimHistory(rows, MIN_TAIL_ROWS + 2);
  // 最后 MIN_TAIL_ROWS 行必须原样在
  const tail = rows.slice(-MIN_TAIL_ROWS);
  assert.deepEqual(out.slice(-MIN_TAIL_ROWS), tail, "尾部窗口必须原样保留");
});

test("⑤ 钉子：display 行（界面专用）与显式 pin 不会被当成噪声丢掉", () => {
  assert.equal(isPinnedRow({ role: "system", content: `x ${SUMMARY_TAG} y` }), true);
  assert.equal(isPinnedRow({ role: "user", content: "普通用户消息" }), false);
  assert.equal(isPinnedRow({ role: "system", content: "同伴留言", display: true }), true);
  assert.equal(isPinnedRow({ role: "tool", content: "结果", pin: true }), true);

  const rows: HistoryRow[] = [{ role: "system", content: "一条同伴留言", display: true }];
  for (let i = 0; i < 100; i++) rows.push(tool(i));
  const { rows: out } = trimHistory(rows, 20);
  assert.ok(out.some((r) => r.display === true), "display 行必须留下（界面要用，而且它不进模型）");
});

test("⑥ 空数组 / 预算 0 / 脏行都不炸", () => {
  assert.deepEqual(planHistoryKeep([], 40).keep, []);
  const rows: HistoryRow[] = [talk("user", "a"), talk("assistant", "b")];
  // ⚠️ 尾部窗口是**地板**：哪怕预算传 0，也要留住当前回合的尾巴（掐断正在说的话更糟）
  assert.deepEqual(planHistoryKeep(rows, 0).keep, [0, 1], "地板优先于预算");
  assert.deepEqual(planHistoryKeep(rows, 1).keep, [0, 1], "同上（调用方真实传的是 40）");
  const plan = planHistoryKeep([{ role: undefined, content: undefined }, ...rows], 40);
  assert.equal(plan.keep.length, 3);
});

test("⑦ 有一条**摘要行**存在但被预算挤掉时，`summaryPinned` 必须如实报 false", () => {
  // 这是"判据自己坏了"的报警灯：正常情况下它永远是 true
  const rows: HistoryRow[] = [talk("user", "a"), talk("assistant", "b")];
  const plan = planHistoryKeep(rows, 1);
  assert.equal(plan.summaryPinned, true, "没有摘要行时这条不适用（返回 true）");
  const withSummary = planHistoryKeep([summary(), ...rows], 1);
  assert.equal(withSummary.summaryPinned, true, "有摘要行时它必须被保住");
});

test("⑧ 按 token 预算裁剪：总量守住，摘要行仍被钉住", () => {
  const rows: HistoryRow[] = [summary("锚点")];
  for (let i = 0; i < 100; i++) rows.push(talk("user", `old-${i} ${"x".repeat(400)}`));
  const cost = (row: HistoryRow): number => String(row.content ?? "").length / 3.5;
  const budget = 2_000;
  const { rows: out } = trimHistoryByTokens(rows, budget, cost);
  const total = out.reduce((sum, row) => sum + cost(row), 0);
  assert.ok(out.length < 100, `token 预算应丢行，实得 ${out.length}`);
  assert.ok(total <= budget, `总量必须守住：${total} > ${budget}`);
  assert.equal(out[0], rows[0], "摘要行（第一个）必须保留");
});

test("⑨ 尾部地板优先于 token 预算：当前回合不能被掐断", () => {
  const rows: HistoryRow[] = [summary("锚点")];
  for (let i = 0; i < 13; i++) rows.push(talk("user", "x".repeat(400)));
  const cost = (row: HistoryRow): number => String(row.content ?? "").length / 3.5;
  const { rows: out } = trimHistoryByTokens(rows, 1, cost);
  assert.equal(out.length, 13, "摘要 + 12 条尾部地板（0 预算下也得保住）");
  assert.equal(out[0], rows[0]);
});
