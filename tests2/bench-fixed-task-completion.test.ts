// =============================================================================
// Fixed-task-set completion benchmark (deterministic, framework-level).
//
// The original CLI's "固定任务集完成率" was a manual/real-model exercise; no
// committed test measured it. This benchmark drives the REAL ReAct loop through
// the OUROBOROS_TEST=1 seam with scripted providers, so the fixed set is
// reproducible and free:
//
//   T1 direct answer              0 tools
//   T2 one read                   1 tool
//   T3 read → list → read         3 tools
//   T4 tool failure → retry       2 tools (1 failed + 1 successful)
//   T5 six-step investigation     6 tools
//   T6 empty tool output          1 tool
//
// It measures whether the *framework* completes every task (right tool count,
// right final marker). It does NOT measure model quality — for that, run a real
// provider separately. Completion rate is asserted at 100%.
//
// Run: npx tsx --test tests2/bench-fixed-task-completion.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";

// Importing repl.ts is what installs the seam — it must happen AFTER the env
// assignment above, so use a dynamic import (static imports are hoisted).
await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };

const TOOLS = ["ouroboros:read", "ouroboros:list", "ouroboros:search"];

const registry = {
  listAll: () =>
    TOOLS.map((fqn) => ({
      fqn,
      source: "builtin",
      defaultVisibility: "Coordinator",
      parameters: [],
      description: fqn,
      dangerous: false,
    })),
  resolve: (fqn: string) => (TOOLS.includes(fqn) ? { fqn, dangerous: false } : undefined),
};

function toolStep(id: string, name: string, args: Record<string, unknown> = {}) {
  return async function* () {
    yield { type: "tool_use_start", id, name, index: 0 };
    yield { type: "tool_use_stop", id, name, parsedArgs: args, rawArgs: "{}" };
  };
}

function answer(text: string) {
  return async function* () {
    yield { type: "text_delta", delta: text, index: 0 };
  };
}

/** Calls i → scripts[i]; the last script repeats if the loop asks again. */
function scriptedProvider(scripts: Array<() => AsyncGenerator<any>>) {
  let calls = 0;
  return {
    call: () => {
      const i = Math.min(calls++, scripts.length - 1);
      return scripts[i]();
    },
  };
}

interface Task {
  name: string;
  marker: string;
  expectedTools: number;
  scripts: Array<() => AsyncGenerator<any>>;
  /** Per-call executor outcomes; defaults to success. */
  outcomes?: Array<{ success: boolean; output: string }>;
}

const TASKS: Task[] = [
  {
    name: "T1 直接回答（0 工具）",
    marker: "T1_OK",
    expectedTools: 0,
    scripts: [answer("T1_OK")],
  },
  {
    name: "T2 单次读取（1 工具）",
    marker: "T2_OK",
    expectedTools: 1,
    scripts: [
      toolStep("r1", "ouroboros:read", { path: "src/queue.ts" }),
      answer("T2_OK"),
    ],
  },
  {
    name: "T3 读→列→读（3 工具）",
    marker: "T3_OK",
    expectedTools: 3,
    scripts: [
      toolStep("r1", "ouroboros:read", { path: "src/queue.ts" }),
      toolStep("l1", "ouroboros:list", { dir: "src/queue" }),
      toolStep("r2", "ouroboros:read", { path: "src/queue/retry.ts" }),
      answer("T3_OK"),
    ],
  },
  {
    name: "T4 工具失败后重试（2 工具）",
    marker: "T4_OK",
    expectedTools: 2,
    scripts: [
      toolStep("r1", "ouroboros:read", { path: "src/missing.ts" }),
      toolStep("r2", "ouroboros:read", { path: "src/queue.ts" }),
      answer("T4_OK"),
    ],
    outcomes: [
      { success: false, output: "ENOENT: src/missing.ts" },
      { success: true, output: "export const retry = 3;" },
    ],
  },
  {
    name: "T5 六步调查（6 工具）",
    marker: "T5_OK",
    expectedTools: 6,
    scripts: [
      toolStep("s1", "ouroboros:search", { query: "retry" }),
      toolStep("s2", "ouroboros:search", { query: "backoff" }),
      toolStep("l1", "ouroboros:list", { dir: "src" }),
      toolStep("r1", "ouroboros:read", { path: "src/retry.ts" }),
      toolStep("r2", "ouroboros:read", { path: "src/backoff.ts" }),
      toolStep("r3", "ouroboros:read", { path: "src/queue.ts" }),
      answer("T5_OK"),
    ],
  },
  {
    name: "T6 空工具输出（1 工具）",
    marker: "T6_OK",
    expectedTools: 1,
    scripts: [
      toolStep("l1", "ouroboros:list", { dir: "empty" }),
      answer("T6_OK"),
    ],
    outcomes: [{ success: true, output: "" }],
  },
];

interface Result {
  name: string;
  ok: boolean;
  tools: number;
  ms: number;
  detail: string;
}

test("fixed task set: completion rate is 100%", async () => {
  assert.ok(seam, "seam present");

  const results: Result[] = [];

  for (const task of TASKS) {
    seam.resetHistory();
    const executed: string[] = [];
    const outcomes = task.outcomes ?? [];
    const started = Date.now();
    let ok = false;
    let detail = "";

    seam.setDeps({
      provider: scriptedProvider(task.scripts),
      toolRegistry: registry,
      toolExecutor: {
        execute: async (fqn: string) => {
          const i = executed.length;
          executed.push(fqn);
          return outcomes[i] ?? { success: true, output: `ok:${fqn}` };
        },
      },
      memoryStorage: fakeMem,
    });

    try {
      const out = String(await seam.queryLoop(`${task.name} — please complete it.`));
      const hasMarker = out.includes(task.marker);
      const rightToolCount = executed.length === task.expectedTools;
      ok = hasMarker && rightToolCount;
      detail = hasMarker
        ? rightToolCount
          ? `${executed.length} tools`
          : `expected ${task.expectedTools} tools, got ${executed.length}`
        : `missing ${task.marker} (tools=${executed.length})`;
    } catch (err) {
      detail = `threw: ${(err as Error).message}`;
    }

    results.push({ name: task.name, ok, tools: executed.length, ms: Date.now() - started, detail });
  }

  const passed = results.filter((r) => r.ok).length;
  const rate = (passed / results.length) * 100;

  console.log("\n固定任务集完成率（确定性框架基准）");
  console.log("task".padEnd(26), "ok".padStart(4), "tools".padStart(6), "ms".padStart(6), " detail");
  for (const r of results) {
    console.log(
      r.name.padEnd(26),
      String(r.ok).padStart(4),
      String(r.tools).padStart(6),
      String(r.ms).padStart(6),
      ` ${r.detail}`,
    );
  }
  console.log(`\n完成率: ${passed}/${results.length} = ${rate.toFixed(1)}%`);

  assert.equal(
    passed,
    results.length,
    `fixed task set must complete 100%:\n${results
      .filter((r) => !r.ok)
      .map((r) => `- ${r.name}: ${r.detail}`)
      .join("\n")}`,
  );
  assert.equal(rate, 100);
});
