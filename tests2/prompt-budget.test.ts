// =============================================================================
// 记忆类注入的总预算（`src/session/prompt-budget.ts`）—— 不变量 I4。
//
// 用户 2026-10-13："不希望历史上下文越带越多"、"摘要不能变成小作文、越滚越长"。
// 这里的断言是**硬的**：无论喂多离谱的输入，产出**永远 ≤ 常量**；而且装不下的部分
// **一定带截断标记**（不许静默丢 —— 静默丢是最坏的一种，"看不见的损失"）。
//
// ⚠️ 突变验证：把 `packSections` 里的 `capSection(s.text, bodyRoom)` 换成 `s.text`
//    → 第 1、2 条必红。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MEMORY_SECTION_BUDGET,
  TRUNCATED_MARK,
  capSection,
  packSections,
} from "../src/session/prompt-budget.js";

test("① ⭐ 最坏输入下总量**永远 ≤ 常量**（1000 个文件 + 10 份任务日志 + 超长摘要）", () => {
  const files = Array.from({ length: 1000 }, (_, i) => `src/very/long/path/to/some/file-${i}.ts`).join("\n");
  const logs = Array.from({ length: 10 }, (_, i) => `任务日志-${i}-20261013.md`).join("\n");
  const summary = "摘要".repeat(5000);
  const out = packSections([
    { name: "files", title: "## 本会话改过的文件", text: files, priority: 10 },
    { name: "tasklog", title: "## 最近的任务日志", text: logs, priority: 8 },
    { name: "summary", title: "## 摘要", text: summary, priority: 20 },
  ]);
  assert.ok(out.text.length <= MEMORY_SECTION_BUDGET, `总量必须 ≤ ${MEMORY_SECTION_BUDGET}，实得 ${out.text.length}`);
  assert.ok(out.used <= MEMORY_SECTION_BUDGET, "used 也要守住");
  assert.ok(out.text.includes(TRUNCATED_MARK), "被砍掉的部分必须留标记（不许静默丢）");
});

test("② 高优先级先占（摘要 > 文件 > 任务日志），装不下的被截断而不是挤掉别人", () => {
  const out = packSections([
    { name: "low", title: "## L", text: "x".repeat(3000), priority: 1 },
    { name: "high", title: "## H", text: "y".repeat(200), priority: 100 },
  ]);
  const h = out.kept.find((k) => k.name === "high")!;
  assert.equal(h.truncated, false, "高优先级必须完整保留");
  const low = out.kept.find((k) => k.name === "low")!;
  assert.equal(low.truncated, true, "低优先级被截断");
  assert.ok(out.text.includes("H"), "高优先级的内容要在结果里");
  assert.ok(out.text.length <= MEMORY_SECTION_BUDGET);
});

test("③ 预算不够放标题时**整段丢掉**（返回 dropped，而不是留个没内容的空标题）", () => {
  const out = packSections(
    [{ name: "a", title: "## 标题比预算还长", text: "正文", priority: 1 }],
    { budget: 3 },
  );
  assert.equal(out.kept[0]!.dropped, true);
  assert.equal(out.text, "");
});

test("④ `reserved`（目标锚那类既有的、不归我管的注入）要**计入**总预算", () => {
  const out = packSections([{ name: "x", text: "z".repeat(5000), priority: 1 }], { budget: 1000, reserved: 400 });
  assert.ok(out.used <= 1000, `含 reserved 也不许超，实得 ${out.used}`);
  assert.ok(out.text.length <= 600, `自己这部分只剩 ${1000 - 400} 字符可用`);
});

test("⑤ `capSection` 的边界：不超就原样、超了带标记、极小上限也不炸", () => {
  assert.equal(capSection("abc", 10), "abc");
  assert.equal(capSection("abc", 3), "abc");
  // ⚠️ 用 `TRUNCATED_MARK.length` 而不是写死数字（标记改了测试不该跟着崩）
  const M = TRUNCATED_MARK.length;
  assert.equal(capSection("abcdefghij", M), TRUNCATED_MARK, "上限刚好等于标记长度 ⇒ 只剩标记");
  assert.equal(capSection("abcdefghij", M + 3), `abc${TRUNCATED_MARK}`);
  assert.equal(capSection("abcdef", 0), "");
  assert.equal(capSection("abcdef", 2).length, 2, "上限比标记还短时按上限切");
  assert.equal(capSection(undefined as unknown as string, 5), "");
});

test("⑥ 没有段落 ⇒ 空串（而不是一个空标题或换行）", () => {
  const out = packSections([]);
  assert.equal(out.text, "");
  assert.equal(out.used, 0);
});
