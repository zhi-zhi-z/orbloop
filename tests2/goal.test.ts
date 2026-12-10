// =============================================================================
// Goal-anchor regression: the current task goal is re-injected every turn (and
// survives the 120-row history window), and a new task replaces it.
// Run: npx tsx --test tests2/goal.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-goal-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

function textProvider(deltas: string[], capture?: (p: any) => void) {
  let i = 0;
  return {
    call: (params: any) => {
      capture?.(params);
      const delta = deltas[Math.min(i++, deltas.length - 1)];
      return (async function* () {
        yield { type: "text_delta", delta };
      })();
    },
  };
}

function goalSection(systemPrompt: string): string {
  const marker = "CURRENT GOAL (当前任务目标) ====================";
  const start = systemPrompt.indexOf(marker);
  if (start < 0) return "";
  const rest = systemPrompt.slice(start + marker.length);
  const end = rest.indexOf("====================");
  return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

test("goal anchor: injected on the first turn and replaced by a new task", async () => {
  seam.resetHistory();
  seam.setTodos([]);
  seam.setCtxWin(10_000_000);
  const prompts: any[] = [];
  seam.setDeps({
    provider: textProvider(["ok", "ok"], (p) => prompts.push(p)),
    toolRegistry: emptyRegistry,
    toolExecutor: fakeExec,
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("goal alpha");
  await seam.queryLoop("goal beta");

  assert.ok(prompts[0]?.systemPrompt?.includes("CURRENT GOAL"), "first turn carries the goal");
  assert.equal(goalSection(prompts[0].systemPrompt), "goal alpha");
  assert.equal(goalSection(prompts[1].systemPrompt), "goal beta");
});

test("goal anchor: survives the token-bounded history window and stays pinned", async () => {
  seam.resetHistory();
  seam.setTodos([]);
  // 40k window → 20k history budget; the 200 chunky rows below exceed it but
  // stay under the 34k compression trigger, so this exercises trim only.
  seam.setCtxWin(40_000);
  seam.setDeps({
    provider: textProvider(["done"]),
    toolRegistry: emptyRegistry,
    toolExecutor: fakeExec,
    memoryStorage: fakeMem,
  });

  // Simulate a long session: well past the old 40-row cap.
  for (let i = 0; i < 200; i++) seam.history().push({ role: "user", content: `old-${i} ${"x".repeat(400)}` });
  await seam.queryLoop("pinned goal");

  const hist = seam.history();
  assert.ok(hist.length < 200, `expected the token window to drop rows, got ${hist.length}`);
  assert.ok(hist.length > 12, "tail window must survive");
  assert.ok(hist.some((m: any) => m.content === "pinned goal" && m.pin === true), "goal row survives");
});
