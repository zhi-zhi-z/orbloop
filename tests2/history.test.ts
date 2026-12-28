// =============================================================================
// History regression: queryLoop must append only the new turn to
// conversationHistory (it used to push the whole `messages` array, which
// doubled the conversation every turn and hit the 40-row cap early).
// Run: npx tsx --test tests2/history.test.ts
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-hist-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

function textProvider(deltas: string[]) {
  let i = 0;
  return {
    call: () => {
      const delta = deltas[Math.min(i++, deltas.length - 1)];
      return (async function* () {
        yield { type: "text_delta", delta };
      })();
    },
  };
}

test("history: a second turn appends only the new messages (no duplication)", async () => {
  seam.resetHistory();
  seam.setTodos([]);
  seam.setCtxWin(10_000_000); // keep compression out of this test
  seam.setDeps({
    provider: textProvider(["answer one", "answer two"]),
    toolRegistry: emptyRegistry,
    toolExecutor: fakeExec,
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("first task");
  await seam.queryLoop("second task");

  const hist = seam.history();
  // One environment-context row rides at the front (injected once); the two
  // turns themselves must still append exactly u1,a1,u2,a2 — no duplication.
  assert.equal(hist.length, 5, `expected env,u1,a1,u2,a2 — got ${hist.length}`);
  assert.equal(hist.filter((m: any) => m.role === "system" && String(m.content).startsWith("<environment_context>")).length, 1);
  assert.equal(hist.filter((m: any) => m.role === "user" && m.content === "first task").length, 1);
  assert.equal(hist.filter((m: any) => m.role === "user" && m.content === "second task").length, 1);
});
