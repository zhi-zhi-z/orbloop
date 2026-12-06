// =============================================================================
// subtask-notice tests — 注入主代理 system prompt 的「后台任务」段。
// 两条不变量：
//   • 两段都空 → 返回空串（绝不能留下一个只有标题的空段，白占每回合的上下文）
//   • 完成通知只给预览（≤300 字），全文仍走 poll
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
// N/A: `src/orchestration/subtask-notice.ts` only exists in the newer desktop
// snapshot; this repo injects running-subtask lines directly in repl.ts instead.
// All cases below are skipped and kept as the reference spec for that module.
import type { SubtaskState } from "../src/orchestration/subtasks.js";

const running = (over: Partial<SubtaskState> = {}): SubtaskState => ({
  ticketId: "t-aaaa1111",
  task: "找一下配置在哪",
  kind: "worker",
  status: "running",
  startedAt: Date.now() - 5000,
  tokensUsed: 0,
  ...over,
});

const done = (over: Partial<SubtaskState> = {}): SubtaskState => ({
  ticketId: "t-bbbb2222",
  task: "搜一下 X 的用法",
  kind: "scout",
  status: "completed",
  startedAt: Date.now() - 9000,
  completedAt: Date.now() - 1000,
  tokensUsed: 12,
  result: "FINDINGS\n- 在 src/a.ts:12",
  ...over,
});

test.skip("empty input yields an empty string (no orphan header)", () => {
  assert.equal(buildSubtaskSection([], []), "");
});

test.skip("running subtasks are listed with ticket, kind and elapsed time", () => {
  const s = buildSubtaskSection([running()], []);
  assert.match(s, /^## Subtasks/m);
  assert.match(s, /t-aaaa1111/);
  assert.match(s, /running \d+s/);
  assert.match(s, /找一下配置在哪/);
});

test.skip("scout running rows are tagged so the agent can tell personas apart", () => {
  const s = buildSubtaskSection([running({ kind: "scout" })], []);
  assert.match(s, /scout, running/);
});

test.skip("completed notices carry status, preview and the poll pointer", () => {
  const s = buildSubtaskSection([], [done()]);
  assert.match(s, /t-bbbb2222/);
  assert.match(s, /scout, completed/);
  assert.match(s, /FINDINGS/);
  assert.match(s, /ouroboros:poll\(ticketId="t-bbbb2222"\)/, "必须告诉模型去哪取全文");
});

test.skip("a failed subtask reports its error, not a fake result", () => {
  const s = buildSubtaskSection([], [done({ status: "failed", result: undefined, error: "timed out after 120s" })]);
  assert.match(s, /failed/);
  assert.match(s, /timed out after 120s/);
});

test.skip("long results are truncated to the preview budget (full text stays behind poll)", () => {
  const long = "x".repeat(2000);
  const s = buildSubtaskSection([], [done({ result: long })]);
  const line = s.split("\n").find((l) => l.includes("→")) ?? "";
  assert.ok(line.length <= NOTICE_PREVIEW_CHARS + 40, `preview must stay short, got ${line.length}`);
  assert.ok(s.length < 700, `section must not balloon, got ${s.length}`);
});

test.skip("both sections together render in running-then-completed order", () => {
  const s = buildSubtaskSection([running()], [done()]);
  assert.ok(s.indexOf("t-aaaa1111") < s.indexOf("t-bbbb2222"), "running first");
});
