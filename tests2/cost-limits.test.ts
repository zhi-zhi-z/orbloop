// Cost budgets: pricing/cache math, day rollover, env/config, queryLoop stop.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCostLimits, estimateCostUsd, rollCostDay, costLimitReason, localDayKey } from "../src/runtime/cost.js";
import { addDailyCost } from "../src/runtime/daily-cost.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-cost-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
const runtimeState = seam.state();

test("cost math: input/output, cache hit/miss, fallback and disabled limits", () => {
  const limits = getCostLimits({
    pricing: { "model-a": { inputPerMillion: 1, outputPerMillion: 2, cacheHitPerMillion: 0.1, cacheMissPerMillion: 1 } },
    fallback: { inputPerMillion: 5, outputPerMillion: 10 },
    maxTurnUsd: 1, maxSessionUsd: 10, maxDailyUsd: 25,
  }, {});
  const plain = estimateCostUsd("model-a", { promptTokens: 1_000_000, completionTokens: 1_000_000 }, limits);
  assert.equal(plain.source, "model");
  assert.equal(plain.priced, true);
  assert.ok(Math.abs(plain.usd - 3) < 1e-9);
  const cached = estimateCostUsd("model-a", { promptTokens: 1_000_000, completionTokens: 0, cacheHitTokens: 500_000, cacheMissTokens: 500_000 }, limits);
  assert.ok(Math.abs(cached.usd - 0.55) < 1e-9, "500k*0.1 + 500k*1 per million = 0.55");
  const fallback = estimateCostUsd("unknown-model", { promptTokens: 1_000_000, completionTokens: 0 }, limits);
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.priced, false);
  assert.equal(fallback.usd, 5);
  assert.equal(costLimitReason({ ...limits, maxTurnUsd: 0, maxSessionUsd: 0, maxDailyUsd: 0 }, { dayKey: "x", dayUsd: 0, sessionUsd: 0 }, 999), null);
});

test("cost limits from env override; day rollover preserves session spend", () => {
  const limits = getCostLimits({ maxTurnUsd: 1 }, { OUROBOROS_MAX_TURN_COST_USD: "0.5", OUROBOROS_PRICING_JSON: JSON.stringify({ m: { inputPerMillion: 1, outputPerMillion: 2 } }) });
  assert.equal(limits.maxTurnUsd, 0.5);
  assert.equal(limits.pricing.m.outputPerMillion, 2);
  const state = { dayKey: "2000-01-01", dayUsd: 99, sessionUsd: 7 };
  rollCostDay(state, Date.now());
  assert.equal(state.dayUsd, 0);
  assert.equal(state.sessionUsd, 7, "session cost survives day rollover");
  assert.equal(state.dayKey, localDayKey());
  assert.match(costLimitReason({ ...limits, maxTurnUsd: 0, maxSessionUsd: 10, maxDailyUsd: 25 }, { dayKey: state.dayKey, dayUsd: 0, sessionUsd: 10 }, 0) || "", /session cost budget/);
  assert.match(costLimitReason({ ...limits, maxTurnUsd: 0, maxSessionUsd: 0, maxDailyUsd: 25 }, { dayKey: state.dayKey, dayUsd: 25, sessionUsd: 0 }, 0) || "", /daily cost budget/);
});

function setupLoop(provider: any, executed: { n: number }) {
  seam.resetHistory();
  seam.setSessionId("cost-limit-test");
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
    toolRegistry: { listAll: () => [], resolve: (fqn: string) => ({ fqn, dangerous: false }) },
    toolExecutor: { execute: async () => { executed.n++; return { success: true, output: "ok" }; } },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
}

test("hard per-turn cost cap stops before tool execution (fallback pricing)", async () => {
  const old = { turn: process.env.OUROBOROS_MAX_TURN_COST_USD, price: process.env.OUROBOROS_FALLBACK_PRICING_JSON, steps: process.env.OUROBOROS_MAX_STEPS, tokens: process.env.OUROBOROS_TURN_MAX_TOKENS, wall: process.env.OUROBOROS_TURN_TIMEOUT_MS, llm: process.env.OUROBOROS_LLM_TIMEOUT_MS };
  process.env.OUROBOROS_MAX_TURN_COST_USD = "0.00001";
  process.env.OUROBOROS_FALLBACK_PRICING_JSON = JSON.stringify({ inputPerMillion: 1000, outputPerMillion: 0 });
  process.env.OUROBOROS_MAX_STEPS = "50";
  process.env.OUROBOROS_TURN_MAX_TOKENS = "0";
  process.env.OUROBOROS_TURN_TIMEOUT_MS = "0";
  process.env.OUROBOROS_LLM_TIMEOUT_MS = "0";
  const savedCost = { ...runtimeState.persistentUsage.cost };
  runtimeState.persistentUsage.cost = { dayKey: "", dayUsd: 0, sessionUsd: 0 };
  try {
    let calls = 0;
    const provider = {
      call: () => {
        calls++;
        return (async function* () {
          if (calls === 1) {
            yield { type: "tool_use_stop", id: "t1", name: "ouroboros:read", parsedArgs: { path: "x" } };
            yield { type: "usage", totalTokens: 100, promptTokens: 100, completionTokens: 0 };
          } else { yield { type: "text_delta", delta: "done" }; }
        })();
      },
    };
    const executed = { n: 0 };
    setupLoop(provider, executed);
    await seam.queryLoop("spend money");
    assert.equal(calls, 1, "post-call cost cap stops before another model call");
    assert.equal(executed.n, 0, "cost cap stops before tool execution");
    assert.ok(runtimeState.persistentUsage.cost.sessionUsd > 0.00001);
    assert.ok(runtimeState.persistentUsage.cost.dayUsd > 0);
  } finally {
    runtimeState.persistentUsage.cost = savedCost;
    if (old.turn === undefined) delete process.env.OUROBOROS_MAX_TURN_COST_USD; else process.env.OUROBOROS_MAX_TURN_COST_USD = old.turn;
    if (old.price === undefined) delete process.env.OUROBOROS_FALLBACK_PRICING_JSON; else process.env.OUROBOROS_FALLBACK_PRICING_JSON = old.price;
    if (old.steps === undefined) delete process.env.OUROBOROS_MAX_STEPS; else process.env.OUROBOROS_MAX_STEPS = old.steps;
    if (old.tokens === undefined) delete process.env.OUROBOROS_TURN_MAX_TOKENS; else process.env.OUROBOROS_TURN_MAX_TOKENS = old.tokens;
    if (old.wall === undefined) delete process.env.OUROBOROS_TURN_TIMEOUT_MS; else process.env.OUROBOROS_TURN_TIMEOUT_MS = old.wall;
    if (old.llm === undefined) delete process.env.OUROBOROS_LLM_TIMEOUT_MS; else process.env.OUROBOROS_LLM_TIMEOUT_MS = old.llm;
  }
});

test("daily cap is enforced from the shared global bucket across sessions", async () => {
  const oldHome = process.env.OUROBOROS_DATA_HOME;
  const oldCost = { ...runtimeState.persistentUsage.cost };
  const dayHome = mkdtempSync(join(tmpdir(), "ouro-cost-global-"));
  process.env.OUROBOROS_DATA_HOME = dayHome;
  try {
    addDailyCost(25);
    // This session's own meta bucket is empty — only the shared store knows.
    runtimeState.persistentUsage.cost = { dayKey: "", dayUsd: 0, sessionUsd: 0 };
    let calls = 0;
    const provider = {
      call: () => { calls++; return (async function* () { yield { type: "text_delta", delta: "should not run" }; })(); },
    };
    const executed = { n: 0 };
    setupLoop(provider, executed);
    await seam.queryLoop("spend money");
    assert.equal(calls, 0, "global daily bucket must stop the turn before any LLM call");
    assert.equal(executed.n, 0);
    assert.ok(runtimeState.persistentUsage.cost.dayUsd >= 25, "dashboard mirror reflects the shared daily total");
  } finally {
    runtimeState.persistentUsage.cost = oldCost;
    if (oldHome === undefined) delete process.env.OUROBOROS_DATA_HOME; else process.env.OUROBOROS_DATA_HOME = oldHome;
    rmSync(dayHome, { recursive: true, force: true });
  }
});
