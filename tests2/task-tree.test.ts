// =============================================================================
// Task-tree tests — rebuild a session's task tree from its append-only
// transcript, then overlay live in-memory state. Covers the desktop 任务树 panel
// data path: plan_tasks/update_todo reconstruct the plan; delegate/poll
// reconstruct subtasks with their ticket, status and token usage.
//
// Run: npx tsx --test tests/task-tree.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rebuildTaskTreeFromTranscript, overlayLive, decodePlanTaskItems } from "../src/orchestration/task-tree.js";

function writeEvent(ev: Record<string, unknown>): string {
  return JSON.stringify({
    eventId: randomUUID(),
    type: ev.type,
    timestamp: Date.now(),
    sessionId: "sess-000001",
    causalChainId: randomUUID(),
    payload: ev.payload ?? {},
  }) + "\n";
}

function makeTranscript(): string {
  return [
    writeEvent({ type: "USER_INPUT", payload: { text: "做个大项目" } }),
    writeEvent({
      type: "TOOL_CALL",
      payload: { id: "tc-plan", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["研究需求", "写代码", "测试"]) } },
    }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-plan", success: true, output: "plan set" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "tc-todo", name: "ouroboros:update_todo", args: { id: 1, status: "in_progress" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-todo", success: true, output: "ok" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "tc-del", name: "ouroboros:delegate", args: { task: "让副手研究需求" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-del", success: true, output: "Delegated → ticket t-aaaa01" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "tc-poll", name: "ouroboros:poll", args: { ticketId: "t-aaaa01" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-poll", success: true, output: "[t-aaaa01] completed (12s, 340 tokens)\n研究报告写好了" } }),
  ].join("");
}

// scout 走的也是同一条 ticket 通道。回放白名单里漏掉它的话，侦察子任务会在
// 桌面任务树/历史回放里**凭空消失**（历史永不消失是一条硬纪律）。
// N/A: scout is a newer (desktop-snapshot) persona with no implementation in this
// repo — the ouroboros:scout tool does not exist here. Kept for reference.
test.skip("rebuildTaskTreeFromTranscript: scout subtasks replay like delegates", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-tree-scout-"));
  const sessDir = join(home, "sessions", "sess-000001");
  mkdirSync(sessDir, { recursive: true });
  const transcript = [
    writeEvent({ type: "USER_INPUT", payload: { text: "查一下" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "tc-scout", name: "ouroboros:scout", args: { task: "grep 一下配置加载" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-scout", success: true, output: "Scout dispatched → ticket t-scout01" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "tc-p2", name: "ouroboros:poll", args: { ticketId: "t-scout01" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "tc-p2", success: true, output: "[t-scout01] completed (7s, 88 tokens)\nFINDINGS\n- 在 src/config/loader.ts:25" } }),
  ].join("");
  writeFileSync(join(sessDir, "transcript.jsonl"), transcript, "utf-8");

  try {
    const tree = rebuildTaskTreeFromTranscript(join(sessDir, "transcript.jsonl"), "sess-000001");
    assert.equal(tree.subtasks.length, 1, "scout subtask must replay (not vanish)");
    const st = tree.subtasks[0];
    assert.equal(st.ticketId, "t-scout01", "ticket parsed from the scout TOOL_RESULT");
    assert.equal(st.task, "grep 一下配置加载");
    assert.equal(st.status, "completed");
    assert.match(st.result ?? "", /FINDINGS/);
  } finally {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
});

test("rebuildTaskTreeFromTranscript: plan + delegated subtask with status/tokens", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-tree-"));
  const sessDir = join(home, "sessions", "sess-000001");
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, "transcript.jsonl"), makeTranscript(), "utf-8");

  try {
    const tree = rebuildTaskTreeFromTranscript(join(sessDir, "transcript.jsonl"), "sess-000001");
    assert.equal(tree.plan.length, 3, "three plan steps rebuilt");
    assert.equal(tree.plan[0].content, "研究需求");
    assert.equal(tree.plan[1].content, "写代码");
    assert.equal(tree.plan[0].status, "in_progress", "update_todo flipped step 1 to in_progress");
    assert.equal(tree.plan[1].status, "pending", "untouched step stays pending");

    assert.equal(tree.subtasks.length, 1, "one delegated subtask rebuilt");
    const st = tree.subtasks[0];
    assert.equal(st.ticketId, "t-aaaa01", "ticket from the delegate TOOL_RESULT");
    assert.equal(st.task, "让副手研究需求", "task text from the delegate call");
    assert.equal(st.status, "completed", "poll result flips the subtask to completed");
    assert.equal(st.tokensUsed, 340, "poll result carries token usage");
    assert.equal(st.result, "研究报告写好了", "body line becomes the result");
  } finally {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
});

test("rebuildTaskTreeFromTranscript: a session with MANY tasks keeps only the LAST plan (no id collisions)", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-tree-"));
  const sessDir = join(home, "sessions", "sess-000001");
  mkdirSync(sessDir, { recursive: true });
  const twoPlans = [
    writeEvent({ type: "USER_INPUT", payload: { text: "任务一" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "p1", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["A1", "A2"]) } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "p1", success: true, output: "plan" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "t1", name: "ouroboros:update_todo", args: { id: 1, status: "completed" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "t1", success: true, output: "ok" } }),
    writeEvent({ type: "USER_INPUT", payload: { text: "任务二" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "p2", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["B1", "B2", "B3"]) } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "p2", success: true, output: "plan" } }),
    writeEvent({ type: "TOOL_CALL", payload: { id: "t2", name: "ouroboros:update_todo", args: { id: 2, status: "in_progress" } } }),
    writeEvent({ type: "TOOL_RESULT", payload: { toolCallId: "t2", success: true, output: "ok" } }),
  ].join("");
  writeFileSync(join(sessDir, "transcript.jsonl"), twoPlans, "utf-8");

  try {
    const tree = rebuildTaskTreeFromTranscript(join(sessDir, "transcript.jsonl"), "sess-000001");
    assert.equal(tree.plan.length, 3, "only the LAST plan_tasks (任务二) survives");
    assert.deepEqual(tree.plan.map((p) => p.content), ["B1", "B2", "B3"]);
    assert.equal(tree.plan[1].status, "in_progress", "update_todo id 2 hits the last plan's step 2");
    assert.equal(tree.plan[0].status, "pending", "the first task's update_todo (id 1) is ignored");
  } finally {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
});

test("rebuildTaskTreeFromTranscript: missing file yields an empty (not throwing) tree", () => {
  const tree = rebuildTaskTreeFromTranscript("/nonexistent/transcript.jsonl", "sess-x");
  assert.deepEqual(tree, { plan: [], subtasks: [] });
});

test("decodePlanTaskItems: accepts a JSON string (the doc'd form)", () => {
  const out = decodePlanTaskItems('[{"id":1,"content":"研究需求"},{"id":2,"content":"写代码"}]');
  assert.deepEqual(out, ["研究需求", "写代码"]);
});

test("decodePlanTaskItems: accepts a REAL array — the shape that crashed plan_tasks with '[object Object]'", () => {
  // Real regression: session 20260903-213757-4168 — the model emitted `tasks` as an
  // actual array, and JSON.parse(array) → "[object Object] is not valid JSON".
  const out = decodePlanTaskItems([{ id: 1, content: "探查工作区" }, { content: "生成环境体检报告", id: 2 }]);
  assert.deepEqual(out, ["探查工作区", "生成环境体检报告"]);
});

test("decodePlanTaskItems: tolerates a double-encoded JSON string and plain string items", () => {
  assert.deepEqual(decodePlanTaskItems(JSON.stringify('["a","b"]')), ["a", "b"], "JSON string of a JSON string");
  assert.deepEqual(decodePlanTaskItems(["x", { content: "  y  " }]), ["x", "y"], "trim + object content mix");
  assert.deepEqual(decodePlanTaskItems([]), [], "valid empty array stays empty");
});

test("decodePlanTaskItems: non-plan input → null (never throws)", () => {
  assert.equal(decodePlanTaskItems({ tasks: "not a plan" }), null);
  assert.equal(decodePlanTaskItems(42), null);
  assert.equal(decodePlanTaskItems("not json at all"), null);
  assert.equal(decodePlanTaskItems(undefined), null);
  assert.equal(decodePlanTaskItems(null), null);
});

test("overlayLive: live todo/subtask registry wins and flags live:true", () => {
  const base = {
    plan: [{ id: 1, content: "a", status: "pending" as const }],
    subtasks: [],
  };
  const live = overlayLive(base, [{ id: 1, content: "a", status: "completed" as const }], null);
  assert.equal(live.live, true);
  assert.equal(live.plan[0].status, "completed", "live todo list overrides the rebuilt plan");
  assert.equal(live.subtasks.length, 0);

  const cold = overlayLive(base, null, null);
  assert.equal(cold.live, false, "no live state → historical tree, not live");
  assert.equal(cold.plan[0].status, "pending");
});
