import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "./harness.js";
import { rebuildTaskTreeFromTranscript } from "../src/orchestration/task-tree.js";

function event(type: string, payload: any, timestamp = 1): string {
  return JSON.stringify({ eventId: `e${timestamp}`, type, timestamp, sessionId: "s1", causalChainId: "c1", payload });
}

test("task tree rebuilds plan + delegated subtask from the transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-tree-"));
  const file = join(dir, "transcript.jsonl");
  const lines = [
    event("TOOL_CALL", { id: "c1", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["读代码", "写结论"]) } }, 1),
    event("TOOL_RESULT", { toolCallId: "c1", output: "plan set", success: true }, 2),
    event("TOOL_CALL", { id: "c2", name: "ouroboros:update_todo", args: { id: 1, status: "completed" } }, 3),
    event("TOOL_RESULT", { toolCallId: "c2", output: "ok", success: true }, 4),
    event("TOOL_CALL", { id: "c3", name: "ouroboros:delegate", args: { task: "查日志" } }, 5),
    event("TOOL_RESULT", { toolCallId: "c3", output: "Delegated -> ticket t-abc123", success: true }, 6),
    event("TOOL_CALL", { id: "c4", name: "ouroboros:poll", args: { ticketId: "t-abc123" } }, 7),
    event("TOOL_RESULT", { toolCallId: "c4", output: "[t-abc123] completed (12s, 340 tokens)\n结果正文", success: true }, 8),
  ];
  writeFileSync(file, lines.join("\n") + "\n", "utf-8");
  try {
    const tree = rebuildTaskTreeFromTranscript(file, "s1");
    assert.equal(tree.plan.length, 2);
    assert.equal(tree.plan[0].status, "completed");
    assert.equal(tree.plan[1].status, "pending");
    assert.equal(tree.subtasks.length, 1);
    assert.equal(tree.subtasks[0].status, "completed");
    assert.equal(tree.subtasks[0].tokensUsed, 340);
    assert.match(tree.subtasks[0].result ?? "", /结果正文/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task tree tolerates a missing transcript instead of throwing", () => {
  const tree = rebuildTaskTreeFromTranscript(join(tmpdir(), "does-not-exist-ouro.jsonl"), "s1");
  assert.equal(tree.plan.length, 0);
  assert.equal(tree.subtasks.length, 0);
});
