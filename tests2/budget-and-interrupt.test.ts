// Issue #1 (per-turn token budget re-billed the whole prompt).
//
// What is asserted here:
//   a call is charged only what it ADDED; a long-context session is no
//   longer limited to "5 steps then stop"; the stop notice explains the
//   budget instead of just printing a number.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-budget-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const { chargeTurnTokens, createTurnBudgetState, tokenBudgetNote } = await import(
  "../src/runtime/turn-budget.js"
);
const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
const runtimeState = seam.state();

function setEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function setupLoop(provider: any, executed: string[]) {
  seam.resetHistory();
  seam.setSessionId("budget-test");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setDeps({
    provider,
    toolRegistry: {
      listAll: () => [],
      resolve: (fqn: string) => ({ fqn, dangerous: false }),
    },
    toolExecutor: {
      execute: async (fqn: string, args: any) => {
        executed.push(`${fqn}:${JSON.stringify(args)}`);
        return { success: true, output: "ok" };
      },
    },
    memoryStorage: {
      query: () => [],
      write: () => {},
      flushToDisk: () => {},
      counts: () => ({ working: 0, longterm: 0 }),
    },
  });
}

/** A provider whose prompt keeps growing: 65k every call, +100 new tokens. */
function longContextProvider(counter: { calls: number }, promptTokens = 65_000) {
  return {
    call: () => {
      const n = counter.calls++;
      return (async function* () {
        yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
        yield { type: "tool_use_stop", id: `t${n}`, name: "orbloop:bash", parsedArgs: { cmd: `step ${n}` } };
        yield {
          type: "usage",
          totalTokens: promptTokens + 100,
          promptTokens: promptTokens + n * 100,
          completionTokens: 100,
        };
      })();
    },
  };
}

test("#1 a re-sent prompt is charged once, not once per call", () => {
  const st = createTurnBudgetState();
  const first = chargeTurnTokens(st, { promptTokens: 65_000, completionTokens: 500, totalTokens: 65_500 });
  assert.equal(first.added, 65_500, "the first call has nothing to compare against");
  assert.equal(first.carried, 0);

  const second = chargeTurnTokens(st, { promptTokens: 65_000, completionTokens: 500, totalTokens: 65_500 });
  assert.equal(second.carried, 65_000, "the identical prefix is carried, not re-billed");
  assert.equal(second.added, 500, "only the completion is new");
  assert.equal(second.raw, 65_500);

  // Six calls of a 65k prompt used to cost 393k — over the 300k budget, i.e.
  // the reported "5 steps and then stop".
  let spent = 0;
  const s2 = createTurnBudgetState();
  for (let i = 0; i < 6; i++) {
    spent += chargeTurnTokens(s2, { promptTokens: 65_000, completionTokens: 500, totalTokens: 65_500 }).added;
  }
  assert.ok(spent < 300_000, `6 calls at 65k must fit the 300k budget; got ${spent}`);
});

test("#1 usage without promptTokens is still charged in full (never under-billed)", () => {
  const st = createTurnBudgetState();
  const c = chargeTurnTokens(st, { totalTokens: 1234 });
  assert.equal(c.added, 1234);
  assert.equal(c.carried, 0);
});

test("#1 a long-context turn runs past the old 5-step wall", async () => {
  setEnv({
    ORBLOOP_MAX_STEPS: "50",
    ORBLOOP_TURN_MAX_TOKENS: "300000",
    ORBLOOP_TURN_TIMEOUT_MS: "0",
    ORBLOOP_LLM_TIMEOUT_MS: "0",
  });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat: string[] = [];
  repl.setEngineSink((ev: any) => { if (ev?.type === "error") chat.push(String(ev.message ?? "")); });
  try {
    setupLoop(longContextProvider(counter), executed);
    // The provider gives up (no tool) once it has run enough steps.
    const p = seam.queryLoop("build the pelican bike");
    await Promise.race([p, new Promise((r) => setTimeout(r, 4000))]);
    assert.ok(counter.calls > 0, "the model was called");
    assert.ok(
      !chat.some((m) => m.includes("token budget exceeded (")),
      `a 65k-context turn must not stop on the token budget after a few steps; notices: ${JSON.stringify(chat)}`,
    );
  } finally {
    repl.setEngineSink(null);
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("#1 the stop notice explains where the budget number came from", () => {
  const note = tokenBudgetNote({ spent: 302_768, max: 300_000, calls: 14, lastPromptTokens: 65_000 });
  assert.match(note, /302768|302,768/);
  assert.match(note, /300000|300,000/);
  assert.match(note, /14/, "must name the call count");
  assert.match(note, /重复送出/, "must say the re-sent prefix is no longer re-billed");
  assert.equal(tokenBudgetNote({ spent: 1, max: 0, calls: 1, lastPromptTokens: 0 }), "", "disabled budget → no note");
});
