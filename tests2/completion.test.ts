// =============================================================================
// Completion regression: a text-only stop while plan items are still pending
// must not be treated as task completion — the loop pushes a bounded
// [CONTINUE] nudge and only exits after the plan is done.
// Run: npx tsx --test tests2/completion.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-done-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };

test("completion: pending plan items trigger a bounded continuation", async () => {
  seam.resetHistory();
  seam.setCtxWin(10_000_000);
  seam.setTodos([{ id: 1, content: "write tests", status: "pending" }]);

  let calls = 0;
  const provider = {
    call: () => {
      calls++;
      if (calls === 1) {
        return (async function* () {
          yield { type: "text_delta", delta: "I will start" };
        })();
      }
      if (calls === 2) {
        return (async function* () {
          yield { type: "tool_use_start", id: "t1", name: "ouroboros_update_todo" };
          yield { type: "tool_use_stop", id: "t1", name: "ouroboros_update_todo", parsedArgs: { id: 1, status: "completed" } };
        })();
      }
      return (async function* () {
        yield { type: "text_delta", delta: "done" };
      })();
    },
  };
  const registry = {
    listAll: () => [
      { fqn: "ouroboros:update_todo", source: "builtin", defaultVisibility: "Coordinator", parameters: [], description: "", dangerous: false },
    ],
    resolve: (fqn: string) => (fqn === "ouroboros:update_todo" ? { fqn, dangerous: false } : undefined),
  };
  const executor = {
    execute: async (fqn: string) => {
      if (fqn.includes("update_todo")) seam.setTodos([{ id: 1, content: "write tests", status: "completed" }]);
      return { success: true, output: "" };
    },
  };
  seam.setDeps({ provider, toolRegistry: registry, toolExecutor: executor, memoryStorage: fakeMem });

  const out = await seam.queryLoop("finish the plan");
  assert.equal(calls, 3, "text stop → nudge → tool → text");
  assert.ok(out.includes("done"));
});

test("completion: finish_task ends the turn explicitly (no extra LLM call)", async () => {
  seam.resetHistory();
  seam.setCtxWin(10_000_000);
  seam.setTodos([{ id: 1, content: "write tests", status: "pending" }]);

  let calls = 0;
  let executed = 0;
  const provider = {
    call: () => {
      calls++;
      return (async function* () {
        yield { type: "tool_use_start", id: "f1", name: "ouroboros_finish_task" };
        yield { type: "tool_use_stop", id: "f1", name: "ouroboros_finish_task", parsedArgs: { summary: "all done" } };
      })();
    },
  };
  const registry = {
    listAll: () => [
      { fqn: "ouroboros:finish_task", source: "builtin", defaultVisibility: "all", parameters: [], description: "", dangerous: false },
    ],
    resolve: (fqn: string) => (fqn === "ouroboros:finish_task" ? { fqn, dangerous: false } : undefined),
  };
  const executor = {
    execute: async () => {
      executed++;
      return { success: true, output: "" };
    },
  };
  seam.setDeps({ provider, toolRegistry: registry, toolExecutor: executor, memoryStorage: fakeMem });

  const out = await seam.queryLoop("do it");
  assert.equal(calls, 1, "finish_task must not trigger another LLM round");
  assert.equal(executed, 0, "control tool never reaches the shared executor");
  assert.ok(out.includes("all done"), `expected the finish summary, got: ${out}`);
});
