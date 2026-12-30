// Issue #2: repetitive_hard_stop must not be a per-turn quota.
//
// Reported behaviour: the model called the same tool+args 5 times, the turn
// stopped (AGENT_STUCK repetitive_hard_stop), the user typed "继续", the
// detector state was a queryLoop-local array, and the same call ran 14 more
// times. So the 5x guard was only a per-turn gate, not a loop exit.
//
// What is asserted here:
//   1. the fingerprint that tripped the hard stop is carried across turns;
//   2. the next turn's first identical call is intercepted BEFORE it runs,
//      and the reason reaches the model's context as a [RECOVERY] message.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-repetitive-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
const runtimeState = seam.state();
const { repetitiveRecoveryPrompt, repetitiveStopNotice } = await import(
  "../src/runtime/turn-limits-extra.js"
);

const FP = `orbloop:bash:${JSON.stringify({ cmd: "sed -n '1,120p' pelican.txt" })}`;

function setEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** Provider that always asks for the same tool+args. */
function sameCallProvider(counter: { calls: number }) {
  return {
    call: () => {
      const n = counter.calls++;
      return (async function* () {
        yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
        yield {
          type: "tool_use_stop",
          id: `t${n}`,
          name: "orbloop:bash",
          parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" },
        };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

/** Provider that asks for the stuck call once and then a different one. */
function oneRepeatThenChangeProvider(counter: { calls: number }) {
  return {
    call: () => {
      const n = counter.calls++;
      const args = n === 0
        ? { cmd: "sed -n '1,120p' pelican.txt" }
        : { path: "pelican.txt" };
      const name = n === 0 ? "orbloop:bash" : "orbloop:read";
      return (async function* () {
        yield { type: "tool_use_start", id: `t${n}`, name };
        yield { type: "tool_use_stop", id: `t${n}`, name, parsedArgs: args };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

/** Provider that always asks for the same tool+args, then stops once the
 *  interception has happened a few times (so the test cannot hang). */
function boundedSameCallProvider(counter: { calls: number }, maxCalls: number) {
  return {
    call: () => {
      const n = counter.calls++;
      if (n >= maxCalls) {
        return (async function* () {
          yield { type: "text", text: "give up" };
          yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
        })();
      }
      return (async function* () {
        yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
        yield {
          type: "tool_use_stop",
          id: `t${n}`,
          name: "orbloop:bash",
          parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" },
        };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

function setupLoop(provider: any, executed: string[]) {
  seam.resetHistory();
  // Tests share one runtimeState: clear the cross-turn memory explicitly.
  runtimeState.stuckToolFingerprint = "";
  runtimeState.stuckToolTurnsAgo = 0;
  seam.setSessionId("repetitive-test");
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

/** Same as setupLoop but WITHOUT clearing the cross-turn stuck memory, so a
 *  test can drive several turns of the same session. */
function setupKeepStuck(provider: any, executed: string[]) {
  const fp = runtimeState.stuckToolFingerprint;
  const ago = runtimeState.stuckToolTurnsAgo;
  setupLoop(provider, executed);
  runtimeState.stuckToolFingerprint = fp;
  runtimeState.stuckToolTurnsAgo = ago;
}

/** Collect the chat-side error notices queryLoop emits when the loop stops. */
function captureChat() {
  const messages: string[] = [];
  repl.setEngineSink((ev: any) => {
    if (ev?.type === "error") messages.push(String(ev.message ?? ""));
  });
  return { messages, stop() { repl.setEngineSink(null); } };
}

/** What actually reached the conversation the model sees (not just the UI). */
function recoveryPromptsSeen(): string[] {
  return runtimeState.conversationHistory
    .map((m: any) => (typeof m.content === "string" ? m.content : ""))
    .filter((c: string) => c.startsWith("[RECOVERY]"));
}

test("repetitive hard stop is remembered and the next turn's first repeat is intercepted", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");

    assert.equal(counter.calls, 5, "hard stop must land on the 5th identical call");
    const ranFirstTurn = executed.length;
    assert.ok(ranFirstTurn >= 1, "the tool really ran before the stop");
    assert.equal(
      runtimeState.stuckToolFingerprint,
      `orbloop:bash:${JSON.stringify({ cmd: "sed -n '1,120p' pelican.txt" })}`,
      "the offending fingerprint must survive the turn so '继续' is not a fresh quota",
    );
    chat.messages.length = 0;

    // The user types 继续: same model, same call, fresh turn.
    // Bounded provider: after a few interceptions it gives a plain text reply,
    // so the loop terminates instead of spinning forever.
    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 5), executed);
    await seam.queryLoop("继续");
    assert.equal(executed.length, ranFirstTurn, "the identical call must be blocked before it runs");
    assert.ok(counter.calls > 5, "the model was given a chance to change its approach");
    assert.ok(
      runtimeState.conversationHistory.some(
        (m: any) => typeof m.content === "string" && m.content.startsWith("[RECOVERY]"),
      ),
      "a [RECOVERY] message reaches the model's context",
    );

    // Runaway model: always the same call → the next turn must not run it
    // again. 1 turn after the stop the block still applies; after it ages out
    // the in-turn 5x detector takes over again.
    const executed2: string[] = [];
    const counter2 = { calls: 0 };
    chat.messages.length = 0;
    setupKeepStuck(boundedSameCallProvider(counter2, 200), executed2);
    const stopAt = Date.now();
    const p = seam.queryLoop("继续");
    await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]);
    assert.ok(Date.now() - stopAt < 5000, "a runaway repeat must terminate quickly");
    assert.ok(counter2.calls < 40, "the runaway must not burn the whole step budget");
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("the stuck fingerprint only blocks the turn right after the stop", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    assert.equal(counter.calls, 5, "hard stop after 5 identical calls");
    const afterFirst = executed.length;

    // Turn 2 ("继续"): the carried fingerprint blocks the identical call.
    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 3), executed);
    await seam.queryLoop("继续");
    assert.equal(executed.length, afterFirst, "turn 2 must not execute the stuck call");

    // Turn 3: the memory has aged out; the model is free to try again (and
    // the in-turn 5x detector still protects it from looping forever).
    const before3 = executed.length;
    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 6), executed);
    await seam.queryLoop("继续");
    assert.ok(executed.length > before3, "an aged-out fingerprint must not be a permanent tool block");
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("the repetitive stop notice reaches the UI and the recovery prompt reaches the model", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");

    assert.equal(counter.calls, 5, "hard stop must land on the 5th identical call");
    assert.ok(
      chat.messages.some((m) => m.includes("已停止：模型连续") && m.includes("bash")),
      `the user notice must name what repeated; got: ${JSON.stringify(chat.messages)}`,
    );
    const seen = recoveryPromptsSeen();
    assert.equal(seen.length, 1, `exactly one [RECOVERY] should reach the model; got ${seen.length}`);
    assert.match(seen[0], /bash/);
    assert.ok(
      seen[0].includes("连续 5 次调用 bash") || seen[0].includes("第 5 次调用 bash"),
      `recovery prompt should name the repeat count; got: ${seen[0]}`,
    );
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("recovery prompt names the repeated tool, why it cannot help, and what to do", () => {
  const prompt = repetitiveRecoveryPrompt({ fingerprint: FP, repeatCount: 5 });
  assert.match(prompt, /\[RECOVERY\]/);
  assert.match(prompt, /bash/);
  assert.match(prompt, /连续 5 次/);
  assert.match(prompt, /success/, "must say a success result is not progress");
  assert.match(prompt, /下一步必须改变/);

  const across = repetitiveRecoveryPrompt({ fingerprint: FP, repeatCount: 5, repeatedInPreviousTurn: true });
  assert.match(across, /上一轮就为此停过一次/);
});

test("stop notice explains what repeated and that 继续 will not re-run it 5 more times", () => {
  const notice = repetitiveStopNotice({ repeatCount: 5, fingerprint: FP });
  assert.match(notice, /bash/);
  assert.match(notice, /连续 5 次/);
  assert.match(notice, /继续/, "the user needs to know 继续 is safe");
  assert.doesNotMatch(notice, /\$/, "must not leak template syntax into the notice");
});
