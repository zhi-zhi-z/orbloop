import assert from "node:assert/strict";
import { test } from "./harness.js";
import { TaskRegistry } from "../src/orchestration/task-registry.js";

test("todo id and task id are the same key (no description matching)", () => {
  const reg = new TaskRegistry();
  reg.createTask({ taskId: "1", description: "读代码", expectedDeliverable: "summary" as any });
  reg.createTask({ taskId: "2", description: "写结论", expectedDeliverable: "summary" as any });
  reg.updateStatus("1", "completed");
  assert.equal(reg.getTask("1")!.status, "completed");
  assert.equal(reg.getTask("2")!.status, "pending");
  assert.equal(reg.getAllTasks().length, 2);
});

test("generated ids still look like task-xxxx when none is supplied", () => {
  const reg = new TaskRegistry();
  const t = reg.createTask({ description: "x", expectedDeliverable: "summary" as any });
  assert.match(t.taskId, /^task-[0-9a-f]{8}$/);
});
