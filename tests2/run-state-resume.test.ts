// =============================================================================
// P4 resume regression: `resume` loads old history into a FRESH sessionId;
// restored goal ownership must follow the current session, otherwise the first
// queryLoop sees activeGoalSession !== sessionId and replaces the restored goal.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-resume-goal-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

test("resume into a fresh session keeps the restored goal across the first turn", async () => {
  // Old session state on disk (what `ourob resume <old>` reads).
  const oldDir = join(HOME, "sessions", "old-session");
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, "session-state.json"), JSON.stringify({
    goal: "finish the release checklist",
    todos: [{ id: 1, content: "run the release checklist", status: "pending" }],
    tasks: [],
  }), "utf-8");

  seam.resetHistory();
  // `resume` allocated a fresh current session; it loaded old history/run-state.
  seam.setSessionId("fresh-session");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setTodos([]);
  seam.applyRunState("old-session");

  assert.equal(seam.activeGoal(), "finish the release checklist");
  assert.equal(seam.activeGoalSession(), "fresh-session", "goal must belong to the CURRENT session");
  assert.equal(seam.todos().length, 1);

  let calls = 0;
  seam.setDeps({
    provider: {
      call: () => (async function* () {
        calls++;
        yield { type: "text_delta", delta: "working on it" };
      })(),
    },
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });

  // "继续" is a continuation with a pending plan; it must keep the restored goal,
  // not replace it with the literal text "继续".
  await seam.queryLoop("继续");
  assert.ok(calls > 0, "queryLoop must have called the provider");
  assert.equal(seam.activeGoal(), "finish the release checklist");
});
