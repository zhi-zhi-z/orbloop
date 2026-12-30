// Hard per-turn bounds (step/wall-clock/token) + explicit per-call LLM timeout.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-turn-limits-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
const runtimeState = seam.state();
const { runModelCall } = await import("../src/runtime/model-call.js");
const { getTurnLimits, turnLimitReason, turnStopNotice, turnStopReason, normalizePendingToolName } = await import("../src/runtime/turn-limits.js");
const { addDailyCost } = await import("../src/runtime/daily-cost.js");
const { tokenBudgetNote } = await import("../src/runtime/turn-budget.js");

const HINT = "。可简化任务、拆分步骤，或调高 ORBLOOP_MAX_STEPS / ORBLOOP_TURN_TIMEOUT_MS / ORBLOOP_TURN_MAX_TOKENS / ORBLOOP_MAX_TURN_COST_USD。";
const COUNTING = "steps = loop iterations (one model reply + its tool batch); llmCalls = model replies; toolCalls = individual tool invocations";
/** Three numbers only — no definition when steps === llmCalls. */
const counts = (steps: number, llmCalls: number, toolCalls: number) =>
  `本轮计数：循环步数 ${steps} / LLM 回复 ${llmCalls} 次 / 工具调用 ${toolCalls} 个`;
/** Same three numbers plus the counting definition (only when they disagree). */
const countsWithDef = (steps: number, llmCalls: number, toolCalls: number) =>
  `${counts(steps, llmCalls, toolCalls)}（${COUNTING}）`;

/** Collect the chat-side stop notices queryLoop emits (engine `error` events). */
function captureChat() {
  const messages: string[] = [];
  repl.setEngineSink((ev: any) => { if (ev?.type === "error") messages.push(String(ev.message ?? "")); });
  return { messages, stop() { repl.setEngineSink(null); } };
}

/** Collect what the terminal gets while one turn runs. `ln()` writes to stdout
 *  outside engine mode, which is exactly the surface that used to carry only the
 *  bare English reason. */
function captureScreen() {
  const chunks: string[] = [];
  const out = process.stdout as any;
  const original = out.write;
  out.write = function tee(chunk: any, ...rest: any[]) {
    chunks.push(String(chunk));
    return original.apply(process.stdout, [chunk, ...rest]);
  };
  return { text: () => chunks.join(""), stop() { out.write = original; } };
}

function stopNoticeOf(messages: string[]): string {
  return messages.find((m) => m.startsWith("本轮已停止：")) ?? "";
}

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
        yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:read" };
        yield { type: "tool_use_stop", id: `t${n}`, name: "orbloop:read", parsedArgs: { path: `varying-${n}.txt` } };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

test("turn-limits: defaults and hard-limit reasons", () => {
  setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  const d = getTurnLimits();
  assert.equal(d.maxSteps, 40);
  assert.equal(d.llmCallTimeoutMs, 180_000);
  assert.equal(turnLimitReason(d, { steps: 1, elapsedMs: 1, tokens: 1 }), null);
  assert.match(turnLimitReason({ ...d, maxSteps: 3 }, { steps: 3, elapsedMs: 0, tokens: 0 }) || "", /max steps/);
  assert.match(turnLimitReason({ ...d, wallClockMs: 100 }, { steps: 0, elapsedMs: 100, tokens: 0 }) || "", /wall-clock/);
  assert.match(turnLimitReason({ ...d, maxTokens: 50 }, { steps: 0, elapsedMs: 0, tokens: 60 }) || "", /token budget/);
  setEnv({ ORBLOOP_MAX_STEPS: "5", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const c = getTurnLimits();
  assert.equal(c.maxSteps, 5);
  assert.equal(c.maxTokens, 0);
  setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
});

test("hard step cap stops a varying-tool loop (soft detectors never fire)", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "3", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter));
    await seam.queryLoop("keep changing tools forever");
    assert.equal(counter.calls, 3, "must stop exactly at maxSteps");
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("hard token budget stops the turn even with changing tools", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "25", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter));
    await seam.queryLoop("spend tokens forever");
    // First call bills its whole prompt (10); each later call bills only what the
    // prompt ADDED plus the completion (2). 10 + 2*n crosses 25 at call 9.
    assert.equal(counter.calls, 9, "first call in full, later calls incremental: crosses 25 at call 9");
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("wall-clock budget stops a slow tool loop", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "40", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const counter = { calls: 0, tools: 0 };
  try {
    setupLoop(varyingToolProvider(counter, 60));
    const t0 = Date.now();
    await seam.queryLoop("slow tool loop");
    assert.equal(counter.calls, 1, "elapsed exceeds wall-clock after first model call");
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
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

test("stop reason carries the step counter; pre and post say what actually happened", () => {
  assert.equal(
    turnStopReason("token budget exceeded (312450/300000)", 19, 40),
    "token budget exceeded (312450/300000) at step 19/40",
  );
  // A disabled step cap must not print a bogus denominator.
  assert.equal(
    turnStopReason("token budget exceeded (312450/300000)", 19, 0),
    "token budget exceeded (312450/300000) at step 19",
  );
  assert.equal(
    turnStopNotice({ reason: "token budget exceeded (312450/300000)", steps: 19, maxSteps: 40, phase: "pre", llmCalls: 17, toolCalls: 14 }),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；第 20 步未执行即停止；${countsWithDef(19, 17, 14)}${HINT}`,
  );
  // post fires before the ACT phase: the reply exists, its tool calls do not run.
  assert.equal(
    turnStopNotice({
      reason: "token budget exceeded (312450/300000)", steps: 19, maxSteps: 40, phase: "post", llmCalls: 17, toolCalls: 14,
      pendingTools: ["bash", "read", "write", "grep", "glob"],
    }),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；模型回复已产出，但其中 5 个工具调用未执行（bash、read、write…）；${countsWithDef(19, 17, 14)}${HINT}`,
  );
  assert.equal(
    turnStopNotice({ reason: "token budget exceeded (312450/300000)", steps: 19, maxSteps: 40, phase: "post", llmCalls: 19, toolCalls: 24, pendingTools: [] }),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；模型回复已产出，本轮没有待执行的工具调用；${counts(19, 19, 24)}${HINT}`,
  );
});

test("the counting definition appears only when steps and llmCalls disagree", () => {
  const notice = (phase: "pre" | "post", steps: number, llmCalls: number, pendingTools: string[] = []) =>
    turnStopNotice({ reason: "token budget exceeded (312450/300000)", steps, maxSteps: 40, phase, llmCalls, toolCalls: 14, pendingTools });
  // Equal counts: three numbers, no definition — nothing to reconcile.
  assert.equal(
    notice("pre", 19, 19),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；第 20 步未执行即停止；${counts(19, 19, 14)}${HINT}`,
  );
  assert.equal(
    notice("post", 19, 19, ["bash", "read"]),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；模型回复已产出，但其中 2 个工具调用未执行（bash、read）；${counts(19, 19, 14)}${HINT}`,
  );
  // Unequal counts: append the definition, in both phases.
  assert.equal(
    notice("pre", 19, 17),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；第 20 步未执行即停止；${countsWithDef(19, 17, 14)}${HINT}`,
  );
  assert.equal(
    notice("post", 19, 17),
    `本轮已停止：token budget exceeded (312450/300000) at step 19/40；模型回复已产出，本轮没有待执行的工具调用；${countsWithDef(19, 17, 14)}${HINT}`,
  );
  assert.doesNotMatch(notice("pre", 19, 19), /steps = loop iterations/);
  assert.doesNotMatch(notice("post", 19, 19), /steps = loop iterations/);
  assert.match(notice("pre", 19, 17), /steps = loop iterations/);
  assert.match(notice("post", 19, 17), /steps = loop iterations/);
});

test("pending tool names normalize both the model and the registry spelling", () => {
  assert.equal(normalizePendingToolName("orbloop_bash"), "bash", "model side uses underscores");
  assert.equal(normalizePendingToolName("orbloop:bash"), "bash", "registry side uses a colon");
  assert.equal(normalizePendingToolName("bash"), "bash");
});

test("limit checks run in the documented order: steps → wall-clock → tokens", () => {
  const limits = { maxSteps: 40, wallClockMs: 900_000, maxTokens: 300_000, llmCallTimeoutMs: 180_000 };
  assert.equal(turnLimitReason(limits, { steps: 40, elapsedMs: 900_000, tokens: 300_000 }), "max steps reached (40)");
  assert.equal(turnLimitReason(limits, { steps: 39, elapsedMs: 900_000, tokens: 300_000 }), "wall-clock budget exceeded (900000ms)");
  assert.equal(turnLimitReason(limits, { steps: 39, elapsedMs: 0, tokens: 300_000 }), "token budget exceeded (300000/300000)");
});

test("pre-step stop notice says the step was never executed", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0", ORBLOOP_MAX_DAILY_COST_USD: "1" });
  const savedCost = { ...runtimeState.persistentUsage.cost };
  runtimeState.persistentUsage.cost = { dayKey: "", dayUsd: 0, sessionUsd: 0 };
  addDailyCost(1); // another engine already burned the whole shared day budget
  try {
    let calls = 0;
    setupLoop({ call: () => { calls++; return (async function* () { yield { type: "text_delta", delta: "should not run" }; })(); } });
    const chat = captureChat();
    try { await seam.queryLoop("spend money"); } finally { chat.stop(); }
    assert.equal(calls, 0, "a pre-step stop must not call the model");
    assert.match(
      stopNoticeOf(chat.messages),
      /^本轮已停止：daily cost budget exceeded .* at step 0\/50；第 1 步未执行即停止；本轮计数：循环步数 0 \/ LLM 回复 0 次 \/ 工具调用 0 个。/,
    );
    assert.doesNotMatch(stopNoticeOf(chat.messages), /steps = loop iterations/, "steps === llmCalls: no definition needed");
  } finally {
    runtimeState.persistentUsage.cost = savedCost;
    setEnv({ ORBLOOP_MAX_DAILY_COST_USD: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("post-step stop notice names the tool calls that never ran", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "25", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  try {
    const counter = { calls: 0, tools: 0 };
    setupLoop(varyingToolProvider(counter));
    const chat = captureChat();
    try { await seam.queryLoop("spend tokens forever"); } finally { chat.stop(); }
    assert.equal(counter.calls, 9, "first call in full, later calls incremental: crosses 25 at step 9");
    assert.equal(
      stopNoticeOf(chat.messages),
      `本轮已停止：token budget exceeded (26/25) at step 9/50；模型回复已产出，但其中 1 个工具调用未执行（read）；${counts(9, 9, 8)}${HINT}`
        // The token-stop breakdown (#94: a stop says why it fired). Numbers are
        // pinned here; the wording itself is asserted in budget-and-interrupt.
        + tokenBudgetNote({ spent: 26, max: 25, calls: 9, lastPromptTokens: 8 }),
    );
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("the post-step stop notice is printed on the terminal, not only sent to the desktop", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "25", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  let screen: ReturnType<typeof captureScreen> | null = null;
  const chat = captureChat();
  try {
    const counter = { calls: 0, tools: 0 };
    setupLoop(varyingToolProvider(counter));
    screen = captureScreen();
    await seam.queryLoop("spend tokens forever");
  } finally {
    screen?.stop();
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const notice = stopNoticeOf(chat.messages);
  assert.ok(notice.startsWith("本轮已停止："), "the desktop sink keeps receiving the notice");
  const printed = (screen?.text() ?? "").split("\n").find((l) => l.includes("本轮已停止")) ?? "";
  assert.ok(printed.includes(notice), `the terminal must print the same notice as the event carrier, got: "${printed}"`);
  // The three pieces that were invisible on screen: the English reason with its
  // step denominator, the tool calls the stop dropped, and the counters.
  assert.match(printed, /token budget exceeded \(26\/25\) at step 9\/50/);
  assert.match(printed, /1 个工具调用未执行（read）/);
  assert.match(printed, /循环步数 9 \/ LLM 回复 9 次 \/ 工具调用 8 个/);
});

test("the pre-step stop notice is printed on the terminal too", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0", ORBLOOP_MAX_DAILY_COST_USD: "1" });
  const savedCost = { ...runtimeState.persistentUsage.cost };
  runtimeState.persistentUsage.cost = { dayKey: "", dayUsd: 0, sessionUsd: 0 };
  addDailyCost(1);
  let screen: ReturnType<typeof captureScreen> | null = null;
  const chat = captureChat();
  try {
    setupLoop({ call: () => { throw new Error("a pre-step stop must not call the model"); } });
    screen = captureScreen();
    await seam.queryLoop("spend money");
  } finally {
    screen?.stop();
    chat.stop();
    runtimeState.persistentUsage.cost = savedCost;
    setEnv({ ORBLOOP_MAX_DAILY_COST_USD: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const notice = stopNoticeOf(chat.messages);
  const printed = (screen?.text() ?? "").split("\n").find((l) => l.includes("本轮已停止")) ?? "";
  assert.ok(printed.includes(notice), `the terminal must print the same notice as the event carrier, got: "${printed}"`);
  assert.match(printed, /daily cost budget exceeded .* at step 0\/50/);
  assert.match(printed, /第 1 步未执行即停止/);
  assert.match(printed, /循环步数 0 \/ LLM 回复 0 次 \/ 工具调用 0 个/);
});

test("the stop notice reaches the terminal with no engine sink attached at all", async () => {
  // The regression this pins: the terminal line must not depend on the desktop
  // chat channel. errToChat() is a no-op without a sink, so anything routed only
  // through it silently disappears from the CLI — that is how the #70/#57 copy
  // went missing. No sink is set here on purpose.
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "25", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  repl.setEngineSink(null);
  const screen = captureScreen();
  try {
    setupLoop(varyingToolProvider({ calls: 0, tools: 0 }));
    await seam.queryLoop("spend tokens forever");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const expected = turnStopNotice({
    reason: "token budget exceeded (26/25)", steps: 9, maxSteps: 50, phase: "post", llmCalls: 9, toolCalls: 8, pendingTools: ["read"],
  }) + tokenBudgetNote({ spent: 26, max: 25, calls: 9, lastPromptTokens: 8 });
  const printed = screen.text().split("\n").find((l) => l.includes("本轮已停止")) ?? "";
  assert.ok(printed.includes(expected), `no engine sink, yet the terminal must carry the whole notice; got: "${printed}"`);
  assert.match(printed, /token budget exceeded \(26\/25\) at step 9\/50/);
  assert.match(printed, /1 个工具调用未执行（read）/);
  assert.match(printed, /循环步数 9 \/ LLM 回复 9 次 \/ 工具调用 8 个/);
});

test("post-step stop with no tool calls says nothing was left unexecuted", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "5", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  try {
    setupLoop({
      call: () => (async function* () {
        yield { type: "text_delta", delta: "done" };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })(),
    });
    const chat = captureChat();
    try { await seam.queryLoop("spend tokens once"); } finally { chat.stop(); }
    assert.equal(
      stopNoticeOf(chat.messages),
      `本轮已停止：token budget exceeded (10/5) at step 1/50；模型回复已产出，本轮没有待执行的工具调用；${counts(1, 1, 0)}${HINT}`
        + tokenBudgetNote({ spent: 10, max: 5, calls: 1, lastPromptTokens: 8 }),
    );
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("when steps and tokens both cross the cap, the notice reports steps only", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "3", ORBLOOP_TURN_MAX_TOKENS: "25", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  try {
    const counter = { calls: 0, tools: 0 };
    setupLoop(varyingToolProvider(counter));
    const chat = captureChat();
    try { await seam.queryLoop("hit both caps"); } finally { chat.stop(); }
    const notice = stopNoticeOf(chat.messages);
    assert.equal(
      notice,
      `本轮已停止：max steps reached (3) at step 3/3；模型回复已产出，但其中 1 个工具调用未执行（read）；${counts(3, 3, 2)}${HINT}`,
    );
    assert.doesNotMatch(notice, /token budget/);
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});
