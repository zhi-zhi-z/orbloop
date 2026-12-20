// =============================================================================
// WorkflowEngine semantics + live notification hooks (Phase-1 pin).
//
// Pins the CURRENT sequential / parallel(DAG) / interactive behavior so the
// Phase-2 scheduler rewrite (runDag) can happen against a regression net, and
// verifies the new onStart/onStep/onState notification hooks that feed the
// desktop workflow canvas.
//
// Run: npx tsx --test tests/workflow-engine.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkflowEngine } from "../src/orchestration/workflow-engine.js";
import type { WorkflowDefinition, WorkflowStep } from "../src/types/workflow.js";

type Parsed = any;

/** Poll until `pred` holds (bounded) — used to observe async pause states. */
async function waitFor(pred: () => boolean, label = "condition", tries = 400): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

const stubBus = { emit: () => {} } as any;
const noop = () => {};
const parsed: Parsed = { command: "smoke", args: [], flags: {}, raw: "smoke" };

function step(id: string, name: string, extra: Partial<WorkflowStep> = {}): WorkflowStep {
  return { id, name, agent: "builtin:coordinator:v1", promptTemplate: name, ...extra };
}

function def(type: WorkflowDefinition["type"], steps: WorkflowStep[]): WorkflowDefinition {
  return {
    id: "wf-test",
    name: "wf-test",
    description: "test workflow",
    trigger: "/test",
    version: "0.1.0",
    type,
    steps,
  };
}

interface Harness {
  engine: WorkflowEngine;
  delegated: string[];
  starts: any[];
  steps: Array<{ stepId: string; status: string; attempts?: number; error?: string }>;
  states: any[];
  delegateErr: Set<string>; // step ids whose delegation should reject
  conf: Record<string, string>; // per-step-id result confidence (default high)
}

function mkHarness(wf: WorkflowDefinition): Harness {
  const h: Harness = {
    engine: null as any,
    delegated: [],
    starts: [],
    steps: [],
    states: [],
    delegateErr: new Set(),
    conf: {},
  };
  const failNext = new Set<string>(); // one-shot reject per step id
  h.engine = new WorkflowEngine(stubBus, "sess-1", {
    onDelegate: async (agentId, task) => {
      h.delegated.push(task);
      const target = wf.steps.find((s) => s.name === task || s.id === task)?.id ?? task;
      if (failNext.has(target)) {
        failNext.delete(target);
        throw new Error("boom");
      }
      if (h.delegateErr.has(target)) throw new Error("boom");
      return { summary: `${task} done`, confidence: h.conf[target] ?? "high", success: true };
    },
    onRender: noop,
    onStart: (e) => h.starts.push(e),
    onStep: (e) => h.steps.push({ stepId: e.stepId, status: e.status, attempts: e.attempts, error: e.error }),
    onState: (e) => h.states.push({ instanceId: e.instanceId, status: e.status, currentStepIndex: e.currentStepIndex, message: e.message }),
  });
  // tie a "fail once then succeed" helper onto the harness
  (h.engine as any).__failOnce = failNext;
  return h;
}

function instanceIdOf(h: Harness): string {
  assert.ok(h.starts.length >= 1, "onStart fired");
  return h.starts[0].instanceId;
}

// ----------------------------------------------------------------------------
// Sequential
// ----------------------------------------------------------------------------

test("sequential: steps run in order; running→completed per step; workflow completed", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(inst.status, "completed");
  assert.deepEqual(h.delegated, ["alpha", "beta"], "delegation order");
  // per-step statuses (ignoring the attempts field presence)
  const seq = h.steps.map((s) => `${s.stepId}:${s.status}`);
  assert.deepEqual(seq, ["s1:running", "s1:completed", "s2:running", "s2:completed"]);

  // onStart carried full step metadata
  assert.equal(h.starts[0].total, 2);
  assert.deepEqual(h.starts[0].steps.map((s: any) => s.id), ["s1", "s2"]);
  assert.equal(h.starts[0].type, "sequential");

  // final state event is completed
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "completed");
});

test("sequential: terminal onState fires exactly once (no duplicate completed)", async () => {
  // Both runSequential and invoke() used to emit a terminal onState → the hosting
  // chat echoed "✓ 工作流完成" twice. Pin exactly-one-terminal per run.
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  await h.engine.invoke(wf, parsed);
  const terminals = h.states.filter((s) => s.status === "completed" || s.status === "failed");
  assert.equal(terminals.length, 1, "exactly one terminal state event per run");
  assert.equal(terminals[0].status, "completed");
});

test("sequential: a failed run also emits its terminal onState exactly once", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  h.delegateErr.add("s1");
  await h.engine.invoke(wf, parsed);
  const terminals = h.states.filter((s) => s.status === "completed" || s.status === "failed");
  assert.equal(terminals.length, 1, "exactly one terminal state event per run");
  assert.equal(terminals[0].status, "failed");
});

test("sequential: condition-false step is skipped and never delegated", async () => {
  // step1 completes with confidence "low"; step2 demands confidence == "high"
  const wf = def("sequential", [
    step("s1", "alpha"),
    step("s2", "beta", { condition: "$steps.s1.confidence == 'high'" }),
    step("s3", "gamma"),
  ]);
  const h = mkHarness(wf);
  // step1 (alpha) reports confidence "low" → step2's =='high' gate is false
  h.conf["s1"] = "low";
  const inst = await h.engine.invoke(wf, parsed);
  void inst;

  assert.deepEqual(h.delegated, ["alpha", "gamma"], "condition-false step skipped");
  const skipped = h.steps.find((s) => s.stepId === "s2");
  assert.equal(skipped?.status, "skipped");
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "completed");
});

test("sequential: delegation failure stops the run (no onError)", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  (h.engine as any).__failOnce.add("s1");
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(inst.status, "failed");
  assert.deepEqual(h.delegated, ["alpha"], "second step never delegated");
  const failed = [...h.steps].reverse().find((s) => s.stepId === "s1");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.error, "boom");
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "failed");
});

test("sequential: retry re-runs the failed step (attempts incremented)", async () => {
  const wf = def("sequential", [
    step("s1", "alpha", { onError: { action: "retry", maxRetries: 2 } }),
    step("s2", "beta"),
  ]);
  const h = mkHarness(wf);
  // one-shot failure: first delegation of s1 throws, second succeeds
  (h.engine as any).__failOnce.add("s1");
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(inst.status, "completed");
  assert.deepEqual(h.delegated, ["alpha", "alpha", "beta"], "step re-delegated after retry");
  const s1 = h.steps.filter((s) => s.stepId === "s1");
  assert.ok(s1.some((s) => s.status === "failed"), "failure observed");
  assert.ok(s1.some((s) => s.status === "pending" && s.attempts === 1), "pending+attempts fired before rerun");
  assert.equal(inst.steps[0].attempts, 1);
});

test("sequential: onError fallback jumps to the fallback step", async () => {
  const wf = def("sequential", [
    step("s1", "alpha", { onError: { action: "fallback", stepId: "s3" } }),
    step("s2", "beta"),
    step("s3", "gamma"),
  ]);
  const h = mkHarness(wf);
  (h.engine as any).__failOnce.add("s1");
  const inst = await h.engine.invoke(wf, parsed);

  // s1 failed once → jumped past s2 to s3 → workflow completes
  assert.deepEqual(h.delegated, ["alpha", "gamma"], "fallback skips s2");
  assert.equal(inst.steps[0].status, "failed");
  assert.equal(inst.steps[2].status, "completed");
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "completed");
});

// ----------------------------------------------------------------------------
// Interactive
// ----------------------------------------------------------------------------

test("interactive: pauses after each step; resume(feedback) advances; cancel aborts", async () => {
  const wf = def("interactive", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  const p = h.engine.invoke(wf, parsed);

  await waitFor(() => h.states.some((s) => s.status === "paused"), "paused after s1");
  const id = instanceIdOf(h);
  h.engine.resume(id, "go on");

  const inst = await p;
  assert.equal(inst.status, "completed");
  assert.deepEqual(h.delegated, ["alpha", "beta"], "resume advanced the run");
  assert.ok(h.states.some((s) => s.status === "paused"), "paused state fired");
  assert.ok(h.states.some((s) => s.status === "running"), "running (resumed) state fired");
  assert.equal(inst.userFeedback, "go on");
});

test("interactive: cancel while paused aborts the whole run", async () => {
  const wf = def("interactive", [step("s1", "alpha"), step("s2", "beta"), step("s3", "gamma")]);
  const h = mkHarness(wf);
  const p = h.engine.invoke(wf, parsed);

  await waitFor(() => h.states.some((s) => s.status === "paused"), "paused after s1");
  h.engine.cancel(instanceIdOf(h));

  const inst = await p;
  assert.equal(inst.status, "failed");
  assert.deepEqual(h.delegated, ["alpha"], "cancel stopped before s2");
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "failed");
});

// ----------------------------------------------------------------------------
// Parallel (DAG via dependsOn)
// ----------------------------------------------------------------------------

test("parallel: respects dependsOn ordering; ready steps run together", async () => {
  const wf = def("parallel", [
    step("s1", "read"),
    step("s2", "transform", { dependsOn: ["s1"] }),
    step("s3", "extract", { dependsOn: ["s1"] }),
    step("s4", "merge", { dependsOn: ["s2", "s3"] }),
  ]);
  const h = mkHarness(wf);
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(inst.status, "completed");
  // waves: read → {transform, extract} → merge
  assert.deepEqual(h.delegated, ["read", "transform", "extract", "merge"]);
  const mergeAt = h.delegated.indexOf("merge");
  assert.ok(h.delegated.indexOf("transform") < mergeAt && h.delegated.indexOf("extract") < mergeAt);
});

test("parallel: deadlock (mutual dependsOn) fails the run", async () => {
  const wf = def("parallel", [
    step("s1", "a", { dependsOn: ["s2"] }),
    step("s2", "b", { dependsOn: ["s1"] }),
  ]);
  const h = mkHarness(wf);
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(inst.status, "failed");
  assert.deepEqual(h.delegated, [], "no step can ever be ready");
  const last = h.states[h.states.length - 1];
  assert.equal(last.status, "failed");
});

test("parallel: a failed step strands its dependents (current semantics) but others complete", async () => {
  const wf = def("parallel", [
    step("s1", "read"),
    step("s2", "transform", { dependsOn: ["s1"] }),
    step("s3", "extract", { dependsOn: ["s1"] }),
    step("s4", "merge", { dependsOn: ["s2", "s3"] }),
  ]);
  const h = mkHarness(wf);
  h.delegateErr.add("s2");
  const inst = await h.engine.invoke(wf, parsed);

  assert.equal(h.delegated.includes("merge"), false, "failed dep strands s4");
  assert.ok(h.delegated.includes("read") && h.delegated.includes("extract"), "unaffected branch ran");
  const failed = [...h.steps].reverse().find((s) => s.stepId === "s2");
  assert.equal(failed?.status, "failed");
  // s4 stays pending and the run is failed (ready-set empties with pending left)
  assert.equal(inst.steps[3].status, "pending");
  assert.equal(inst.status, "failed");
});

// ----------------------------------------------------------------------------
// Cancel semantics (F1–F3): cancel must interrupt an in-flight step, stop later
// steps, and never let a cancelled run be overwritten to "completed".
// ----------------------------------------------------------------------------

test("sequential: cancel mid-delegate aborts the signal and fails the run (never completed)", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  let seenSignal: AbortSignal | undefined;
  h.engine = new WorkflowEngine(stubBus, "sess-1", {
    onDelegate: async (_agent, task, _tools, _budget, signal) => {
      h.delegated.push(task);
      if (task === "alpha") {
        seenSignal = signal;
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { summary: "interrupted", confidence: "low", success: false };
      }
      return { summary: "beta done", confidence: "high", success: true };
    },
    onRender: noop,
    onStart: (e) => h.starts.push(e),
    onStep: (e) => h.steps.push({ stepId: e.stepId, status: e.status, attempts: e.attempts, error: e.error }),
    onState: (e) => h.states.push({ instanceId: e.instanceId, status: e.status, currentStepIndex: e.currentStepIndex, message: e.message }),
  });

  const p = h.engine.invoke(wf, parsed);
  await waitFor(() => h.steps.some((s) => s.stepId === "s1" && s.status === "running"), "s1 running");
  assert.ok(seenSignal, "delegate received the run's abort signal");
  assert.equal(seenSignal!.aborted, false);

  h.engine.cancel(instanceIdOf(h));
  assert.equal(seenSignal!.aborted, true, "cancel fires the delegate signal");

  const inst = await p;
  assert.equal(inst.status, "failed", "cancelled run ends failed, not completed");
  assert.deepEqual(h.delegated, ["alpha"], "step 2 never delegated after cancel");
  const s1 = h.steps.filter((s) => s.stepId === "s1");
  assert.equal(s1[s1.length - 1].status, "failed");
});

test("sequential: a worker reporting success:false marks the step failed and stops the run", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  const h = mkHarness(wf);
  h.engine = new WorkflowEngine(stubBus, "sess-1", {
    onDelegate: async (_agent, task) => {
      h.delegated.push(task);
      return task === "alpha"
        ? { summary: "turn budget exhausted", confidence: "low", success: false }
        : { summary: "beta done", confidence: "high", success: true };
    },
    onRender: noop,
    onStart: (e) => h.starts.push(e),
    onStep: (e) => h.steps.push({ stepId: e.stepId, status: e.status, attempts: e.attempts, error: e.error }),
    onState: (e) => h.states.push({ instanceId: e.instanceId, status: e.status, currentStepIndex: e.currentStepIndex, message: e.message }),
  });
  const inst = await h.engine.invoke(wf, parsed);
  assert.equal(inst.status, "failed");
  assert.deepEqual(h.delegated, ["alpha"], "later step never delegated");
  const s1 = [...h.steps].reverse().find((s) => s.stepId === "s1");
  assert.equal(s1?.status, "failed");
});

test("cancel() on a terminal run is a no-op (does not flip completed → failed)", async () => {
  const wf = def("sequential", [step("s1", "alpha")]);
  const h = mkHarness(wf);
  const inst = await h.engine.invoke(wf, parsed);
  assert.equal(inst.status, "completed");
  h.engine.cancel(inst.instanceId);
  assert.equal(h.engine.getState(inst.instanceId)!.status, "completed");
});

test("parallel: cancel mid-run aborts in-flight steps and stops scheduling dependents", async () => {
  const wf = def("parallel", [
    step("s1", "alpha"),
    step("s2", "beta"),
    step("s3", "gamma", { dependsOn: ["s1"] }),
  ]);
  const h = mkHarness(wf);
  h.engine = new WorkflowEngine(stubBus, "sess-1", {
    onDelegate: async (_agent, task, _tools, _budget, signal) => {
      h.delegated.push(task);
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { summary: `${task} interrupted`, confidence: "low", success: false };
    },
    onRender: noop,
    onStart: (e) => h.starts.push(e),
    onStep: (e) => h.steps.push({ stepId: e.stepId, status: e.status, attempts: e.attempts, error: e.error }),
    onState: (e) => h.states.push({ instanceId: e.instanceId, status: e.status, currentStepIndex: e.currentStepIndex, message: e.message }),
  });
  const p = h.engine.invoke(wf, parsed);
  await waitFor(() => h.delegated.includes("alpha") && h.delegated.includes("beta"), "s1+s2 delegated");
  h.engine.cancel(instanceIdOf(h));
  const inst = await p;
  assert.equal(inst.status, "failed");
  assert.ok(!h.delegated.includes("gamma"), "dependent s3 never scheduled after cancel");
});

// ----------------------------------------------------------------------------
// Pitfalls injection (task-arc lessons ride every step prompt)
// ----------------------------------------------------------------------------

// N/A: workflow.pitfalls is a newer feature absent from this repo's
// WorkflowDefinition — not implemented here. Kept for reference.
test.skip("pitfalls: workflow.pitfalls is prepended to EVERY step prompt (sequential)", async () => {
  const wf = def("sequential", [step("s1", "alpha"), step("s2", "beta")]);
  (wf as any).pitfalls = ["不要用 DuckDuckGo，会被墙", "摘要输出控制在 600 字内"];
  const h = mkHarness(wf);
  await h.engine.invoke(wf, parsed);

  assert.equal(h.delegated.length, 2);
  for (const prompt of h.delegated) {
    assert.match(prompt, /^已知坑点（此前执行本工作流时踩过的坑，务必规避）:/);
    assert.match(prompt, /不要用 DuckDuckGo，会被墙/);
    assert.match(prompt, /摘要输出控制在 600 字内/);
  }
  assert.ok(h.delegated[0].endsWith("alpha"), "original prompt preserved after the block");
});

test("pitfalls: absent → step prompts byte-identical to before", async () => {
  const wf = def("sequential", [step("s1", "alpha")]);
  const h = mkHarness(wf);
  await h.engine.invoke(wf, parsed);
  assert.deepEqual(h.delegated, ["alpha"]);
});
