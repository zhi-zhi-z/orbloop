// Hard per-turn bounds (step/wall-clock/token) + explicit per-call LLM timeout.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-turn-limits-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
const { runModelCall } = await import("../src/runtime/model-call.js");
const { getTurnLimits, turnLimitReason } = await import("../src/runtime/turn-limits.js");

function setEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

function setupLoop(provider: any) {
  seam.resetHistory();
  seam.setSessionId("turn-limit-test");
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
    toolExecutor: { execute: async () => ({ success: true, output: "ok" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
}

function varyingToolProvider(counter: { calls: number; tools: number }, delayMs = 0) {
  return {
    call: () => {
      const n = counter.calls++;
      return (async function* () {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        yield { type: "tool_use_start", id: `t${n}`, name: "ouroboros:read" };
        yield { type: "tool_use_stop", id: `t${n}`, name: "ouroboros:read", parsedArgs: { path: `varying-${n}.txt` } };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

test("turn-limits: defaults and hard-limit reasons", () => {
  setEnv({ OUROBOROS_MAX_STEPS: undefined, OUROBOROS_TURN_TIMEOUT_MS: undefined, OUROBOROS_TURN_MAX_TOKENS: undefined, OUROBOROS_LLM_TIMEOUT_MS: undefined });
  const d = getTurnLimits();
  assert.equal(d.maxSteps, 40);
  assert.equal(d.llmCallTimeoutMs, 180_000);
  assert.equal(turnLimitReason(d, { steps: 1, elapsedMs: 1, tokens: 1 }), null);
  assert.match(turnLimitReason({ ...d, maxSteps: 3 }, { steps: 3, elapsedMs: 0, tokens: 0 }) || "", /max steps/);
  assert.match(turnLimitReason({ ...d, wallClockMs: 100 }, { steps: 0, elapsedMs: 100, tokens: 0 }) || "", /wall-clock/);
  assert.match(turnLimitReason({ ...d, maxTokens: 50 }, { steps: 0, elapsedMs: 0, tokens: 60 }) || "", /token budget/);
  setEnv({ OUROBOROS_MAX_STEPS: "5", OUROBOROS_TURN_MAX_TOKENS: "0", OUROBOROS_TURN_TIMEOUT_MS: "0", OUROBOROS_LLM_TIMEOUT_MS: "0" });
  const c = getTurnLimits();
  assert.equal(c.maxSteps, 5);
  assert.equal(c.maxTokens, 0);
  setEnv({ OUROBOROS_MAX_STEPS: undefined, OUROBOROS_TURN_TIMEOUT_MS: undefined, OUROBOROS_TURN_MAX_TOKENS: undefined, OUROBOROS_LLM_TIMEOUT_MS: undefined });
});

test("hard step cap stops a varying-tool loop (soft detectors never fire)", async () => {
  setEnv({ OUROBOROS_MAX_STEPS: "3", OUROBOROS_TURN_MAX_TOKENS: "0", OUROBOROS_TURN_TIMEOUT_MS: "0", OUROBOROS_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter));
    await seam.queryLoop("keep changing tools forever");
    assert.equal(counter.calls, 3, "must stop exactly at maxSteps");
  } finally {
    setEnv({ OUROBOROS_MAX_STEPS: undefined, OUROBOROS_TURN_MAX_TOKENS: undefined, OUROBOROS_TURN_TIMEOUT_MS: undefined, OUROBOROS_LLM_TIMEOUT_MS: undefined });
  }
});

test("hard token budget stops the turn even with changing tools", async () => {
  setEnv({ OUROBOROS_MAX_STEPS: "50", OUROBOROS_TURN_MAX_TOKENS: "25", OUROBOROS_TURN_TIMEOUT_MS: "0", OUROBOROS_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter));
    await seam.queryLoop("spend tokens forever");
    assert.equal(counter.calls, 3, "10 tokens/call: crosses 25 at call 3");
  } finally {
    setEnv({ OUROBOROS_MAX_STEPS: undefined, OUROBOROS_TURN_MAX_TOKENS: undefined, OUROBOROS_TURN_TIMEOUT_MS: undefined, OUROBOROS_LLM_TIMEOUT_MS: undefined });
  }
});

test("wall-clock budget stops a slow tool loop", async () => {
  setEnv({ OUROBOROS_MAX_STEPS: "50", OUROBOROS_TURN_MAX_TOKENS: "0", OUROBOROS_TURN_TIMEOUT_MS: "40", OUROBOROS_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter, 60));
    const t0 = Date.now();
    await seam.queryLoop("slow tool loop");
    assert.equal(counter.calls, 1, "elapsed exceeds wall-clock after first model call");
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    setEnv({ OUROBOROS_MAX_STEPS: undefined, OUROBOROS_TURN_MAX_TOKENS: undefined, OUROBOROS_TURN_TIMEOUT_MS: undefined, OUROBOROS_LLM_TIMEOUT_MS: undefined });
  }
});

test("runModelCall has an explicit aborting timeout independent of the user signal", async () => {
  const signalSeen: { signal?: AbortSignal } = {};
  const provider = {
    call: (p: any) => {
      signalSeen.signal = p.signal;
      return (async function* () {
        await new Promise((_resolve, reject) => {
          p.signal.addEventListener("abort", () => {
            const err: any = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      })();
    },
  };
  const t0 = Date.now();
  await assert.rejects(
    runModelCall({
      provider, messages: [], systemPrompt: "", temperature: 0, maxTokens: 10, thinking: null,
      prefixHash: "x", isAutonomous: false, autonomousTokens: 0,
      setAbortCurrent: () => {}, isGlobalAborted: () => false,
      callbacks: { onStreamComplete: () => {}, onTextDelta: () => {}, onToolUseStart: () => {}, onToolUseStop: () => {}, onUsage: () => {}, onTokenSummary: () => {}, onCacheSummary: () => {} } as any,
      logEvent: () => {}, telemetry: { recordLlmCall: () => {} } as any,
      persistentUsage: { cumulative: null, last: null }, persistUsageMeta: () => {},
      timeoutMs: 30,
    }),
    /timed out after 30ms/,
  );
  assert.ok(Date.now() - t0 < 1000, "timeout must not wait for SDK defaults");
  assert.equal(signalSeen.signal?.aborted, true, "provider signal is aborted on timeout");
});
