// =============================================================================
// Run-state persistence: goal + plan + task table must survive a process
// restart, because the transcript alone cannot tell the next process which goal
// was active or which plan items were still pending.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRunState } from "../src/session/run-state.js";
import { TaskRegistry } from "../src/orchestration/task-registry.js";

function sessionDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ouro-runstate-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("readRunState: restores goal, todos and task table from session-state.json", () => {
  const dir = sessionDir();
  writeFileSync(join(dir, "session-state.json"), JSON.stringify({
    goal: "ship the memory migration",
    todos: [
      { id: 1, content: "dry-run", status: "completed" },
      { id: 2, content: "apply", status: "in_progress" },
      { id: 3, content: "verify", status: "pending" },
    ],
    tasks: [
      { taskId: "1", description: "dry-run", status: "completed", expectedDeliverable: "summary", createdAt: 1 },
      { taskId: "2", parentTaskId: "1", description: "apply", status: "active", expectedDeliverable: "summary", createdAt: 2 },
    ],
  }), "utf-8");

  const s = readRunState(dir);
  assert.equal(s.goal, "ship the memory migration");
  assert.deepEqual(s.todos.map((t) => t.id), [1, 2, 3]);
  assert.equal(s.todos[1].status, "in_progress");
  assert.equal(s.tasks.length, 2);
});

test("readRunState: missing or corrupt state is empty, never throws", () => {
  const empty = readRunState(sessionDir());
  assert.equal(empty.goal, "");
  assert.deepEqual(empty.todos, []);
  assert.deepEqual(empty.tasks, []);

  const dir = sessionDir();
  writeFileSync(join(dir, "session-state.json"), "{not json", "utf-8");
  assert.deepEqual(readRunState(dir), { goal: "", todos: [], tasks: [] });
});

test("TaskRegistry.restore rebuilds the task table and parent/child index", () => {
  const registry = new TaskRegistry();
  registry.restore([
    { taskId: "1", description: "root", status: "completed", expectedDeliverable: "summary", createdAt: 1 },
    { taskId: "2", parentTaskId: "1", description: "child", status: "active", expectedDeliverable: "summary", createdAt: 2 },
  ]);
  assert.equal(registry.getAllTasks().length, 2);
  const tree = registry.getTaskTree();
  assert.equal(tree.roots.length, 1);
  assert.equal(tree.children.get("1")?.[0]?.taskId, "2");
});
