// =============================================================================
// P4 edges: finish_task blocked status, worker/autonomous tool visibility, and
// two consecutive auto-verify failures cancelling the current plan step instead
// of letting the model loop on it forever.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-p4-edges-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };

function toolDef(fqn: string) {
  return { fqn, source: "builtin", defaultVisibility: "all", parameters: [], description: fqn, dangerous: false };
}
function registry(fqns: string[]) {
  const defs = fqns.map(toolDef);
  return { listAll: () => defs, resolve: (fqn: string) => (fqns.includes(fqn) ? { fqn, dangerous: false } : undefined) };
}
function toolStep(id: string, name: string, args: Record<string, unknown>) {
  return async function* () {
    yield { type: "tool_use_start", id, name, index: 0 };
    yield { type: "tool_use_stop", id, name, parsedArgs: args, rawArgs: "{}" };
  };
}
function answer(text: string) {
  return async function* () { yield { type: "text_delta", delta: text, index: 0 }; };
}
function scripted(steps: Array<() => AsyncGenerator<any>>, captured?: any[]) {
  let i = 0;
  return {
    call: (params: any) => {
      captured?.push(params);
      return steps[Math.min(i++, steps.length - 1)]();
    },
  };
}

function reset(sessionId: string) {
  seam.resetHistory();
  seam.setSessionId(sessionId);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setTodos([]);
  seam.telemetry().reset();
}

test("finish_task(status=blocked) ends the plan and records TASK_BLOCKED", async () => {
  reset("finish-blocked");
  seam.setTodos([{ id: 1, content: "step one", status: "pending" }]);
  seam.setDeps({
    provider: scripted([toolStep("f1", "ouroboros:finish_task", { summary: "blocked on missing key", status: "blocked" })]),
    toolRegistry: registry(["ouroboros:finish_task"]),
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = String(await seam.queryLoop("try the task"));
  assert.match(out, /blocked on missing key/);
  assert.equal(seam.todos().length, 0, "finish clears the plan");
  assert.equal(seam.activeGoal(), "", "finish clears the active goal");
  assert.ok(seam.telemetry().getAudit(50).some((e: any) => e.type === "TASK_BLOCKED"), "TASK_BLOCKED event recorded");
});

test("two auto-verify failures on the same step cancel it and record AUTO_VERIFY_BLOCKED", async () => {
  reset("verify-blocked");
  seam.setTodos([{ id: 1, content: "edit the file", status: "in_progress" }]);
  let verified = 0;
  seam.setAutoVerify(async () => {
    verified++;
    return { ran: true, pass: false, summary: "Auto-verify: TypeScript check FAILED", errors: ["src/fake.ts(1,1): error TS1"] };
  });
  try {
    seam.setDeps({
      provider: scripted([
        toolStep("w1", "ouroboros:write", { path: "src/fake.ts", content: "x" }),
        toolStep("w2", "ouroboros:write", { path: "src/fake.ts", content: "x" }),
        answer("handled"),
      ]),
      toolRegistry: registry(["ouroboros:write"]),
      toolExecutor: { execute: async () => ({ success: true, output: "ok", modifiedFiles: ["src/fake.ts"] }) },
      memoryStorage: fakeMem,
    });
    const out = String(await seam.queryLoop("edit it"));
    assert.equal(out.includes("handled"), true);
    assert.equal(verified, 2);
    assert.equal(seam.todos()[0]?.status, "cancelled", "step cancelled after two failed verifications");
    assert.ok(seam.telemetry().getAudit(80).some((e: any) => e.type === "AUTO_VERIFY_BLOCKED" && e.payload?.step === 1));
  } finally {
    seam.setAutoVerify(null);
  }
});

test("autonomous turns hide finish_task/write; workers exclude coordination and finish_task", async () => {
  reset("visibility");
  const captured: any[] = [];
  const fqns = ["ouroboros:read", "ouroboros:write", "ouroboros:finish_task", "ouroboros:send_message", "ouroboros:ask", "ouroboros:delegate"];
  seam.setDeps({
    provider: scripted([answer("ok")], captured),
    toolRegistry: registry(fqns),
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("autonomous check", { source: "autonomous" });
  const autoTools = JSON.stringify(captured[0]?.tools ?? []);
  assert.ok(autoTools.includes("ouroboros_read"), "restricted autonomous toolset still exposes read");
  assert.ok(!autoTools.includes("finish_task"), "autonomous turns must not see finish_task");
  assert.ok(!autoTools.includes("ouroboros_write"), "autonomous turns must not see write");

  const worker = seam.workerToolNames();
  assert.ok(worker.includes("ouroboros_read"));
  assert.ok(worker.includes("ouroboros_write"));
  for (const excluded of ["ouroboros_finish_task", "ouroboros_send_message", "ouroboros_ask", "ouroboros_delegate"]) {
    assert.ok(!worker.includes(excluded), `worker must exclude ${excluded}`);
  }
});
