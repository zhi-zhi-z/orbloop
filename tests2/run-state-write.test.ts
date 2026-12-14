// =============================================================================
// P4: the writer side of run-state persistence — saveSessionState must include
// the active goal and the plan so the next process can restore them.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-runstate-write-"));
process.env.OUROBOROS_DATA_HOME = HOME;

const repl = await import("../src/repl.js");
const { readRunState } = await import("../src/session/run-state.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

test("saveSessionState writes goal + todos for the next resume", async () => {
  seam.resetHistory();
  seam.setSessionId("p4-test");
  seam.setCtxWin(10_000_000);
  seam.setTodos([]);
  seam.setDeps({
    provider: {
      call: () => (async function* () {
        yield { type: "text_delta", delta: "ok" };
      })(),
    },
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });

  await seam.queryLoop("persist this goal");
  seam.setTodos([
    { id: 1, content: "dry-run", status: "completed" },
    { id: 2, content: "apply", status: "pending" },
  ]);
  seam.saveSessionState();

  const s = readRunState(join(HOME, "sessions", "p4-test"));
  assert.equal(s.goal, "persist this goal");
  assert.deepEqual(s.todos.map((t) => [t.id, t.status]), [[1, "completed"], [2, "pending"]]);
});
