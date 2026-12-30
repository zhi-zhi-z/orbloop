// Issue #95: repetitive_hard_stop must not be a per-turn quota.
//
// Reported behaviour: the model called the same tool+args 5 times, the turn
// stopped (AGENT_STUCK repetitive_hard_stop), the user typed "继续", the
// detector state was a queryLoop-local array, and the same call ran 14 more
// times. So the 5x guard was only a per-turn gate, not a loop exit.
//
// What is asserted here:
//   1. the fingerprint that tripped the hard stop is carried across turns;
//   2. the next turn's first identical call is intercepted BEFORE it runs,
//      and the reason reaches the model's context as a [RECOVERY] message;
//   3. both notices reach the TERMINAL with no engine sink attached (errToChat
//      is a no-op in the CLI — the same defect #97 fixed for turn limits);
//   4. the interception covers exactly one turn, and the copy says so;
//   5. the boundaries that are NOT bugs: a different first batch, a batch that
//      merely contains the stuck call, and an aged-out fingerprint;
//   6. the two mechanisms do not fight (#103/#109): a mid-turn user message
//      clears recentToolFingerprints, and that must NOT re-arm the cross-turn
//      block — it covers this turn's FIRST ACT only.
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
const { repetitiveRecoveryPrompt, repetitiveStopNotice, repetitiveBlockedNotice } = await import(
  "../src/runtime/turn-limits-extra.js"
);

const FP = `orbloop:bash:${JSON.stringify({ cmd: "sed -n '1,120p' pelican.txt" })}`;
/** src/repl.ts REPEATED_TOOL_CALL_LIMIT — not exported, asserted by behaviour. */
const REPEAT_LIMIT = 5;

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

/** Collect what the terminal gets while one turn runs. `ln()` writes to stdout
 *  outside engine mode, which is the surface that used to carry only the short
 *  English one-liner while the Chinese explanation went to errToChat only. */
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

/** The terminal line that carries a composed notice, if it was printed at all. */
function printedLine(screen: { text(): string }, needle: string): string {
  return screen.text().split("\n").find((l) => l.includes(needle)) ?? "";
}

/** First reply is a DIFFERENT call, every reply after that is the stuck call. */
function differThenRepeatProvider(counter: { calls: number }) {
  return {
    call: () => {
      const n = counter.calls++;
      const first = n === 0;
      const name = first ? "orbloop:read" : "orbloop:bash";
      const args = first ? { path: "pelican.txt" } : { cmd: "sed -n '1,120p' pelican.txt" };
      return (async function* () {
        yield { type: "tool_use_start", id: `t${n}`, name };
        yield { type: "tool_use_stop", id: `t${n}`, name, parsedArgs: args };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

/** Turn after a hard stop: ONE different ACT runs first, the user then speaks
 *  mid-turn, and only after that does the old stuck call come back. */
function readThenStuckAfterInterruptProvider(counter: { calls: number }) {
  return {
    call: () => {
      const n = counter.calls++;
      return (async function* () {
        if (n === 0) {
          yield { type: "tool_use_start", id: `r${n}`, name: "orbloop:read" };
          yield { type: "tool_use_stop", id: `r${n}`, name: "orbloop:read", parsedArgs: { path: "pelican.txt" } };
          // The user types while this turn runs. Parked here; the loop drains it
          // before the NEXT model call, which is what clears
          // recentToolFingerprints mid-turn (#103/#109).
          seam.pushUserInterrupt("别再看那个文件了");
        } else if (n === 1) {
          yield { type: "tool_use_start", id: `b${n}`, name: "orbloop:bash" };
          yield {
            type: "tool_use_stop",
            id: `b${n}`,
            name: "orbloop:bash",
            parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" },
          };
        } else {
          yield { type: "text", text: "换了路子，做完了" };
        }
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
}

/** One batch whose SECOND call is the stuck one, then a plain text reply. */
function stuckCallSecondInBatchProvider(counter: { calls: number }) {
  return {
    call: () => {
      const n = counter.calls++;
      if (n > 0) {
        return (async function* () {
          yield { type: "text", text: "done" };
          yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
        })();
      }
      return (async function* () {
        yield { type: "tool_use_start", id: `a${n}`, name: "orbloop:read" };
        yield { type: "tool_use_stop", id: `a${n}`, name: "orbloop:read", parsedArgs: { path: "pelican.txt" } };
        yield { type: "tool_use_start", id: `b${n}`, name: "orbloop:bash" };
        yield {
          type: "tool_use_stop",
          id: `b${n}`,
          name: "orbloop:bash",
          parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" },
        };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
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

test("a mid-turn interrupt does not re-arm the cross-turn block for the same call", async () => {
  // Where #108 and #109 meet: the cross-turn block is keyed on "this turn's
  // FIRST ACT" (`actRanThisTurn`), while a user message arriving mid-turn
  // clears `recentToolFingerprints` so the model can answer from a clean slate.
  // If the block were keyed on `recentToolFingerprints.length === 0`, every
  // repeat after the interrupt would look like a first action again and be
  // intercepted a second time — a block that comes back whenever the user
  // speaks, in the very turn where the model already changed course once.
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    // Turn 1: hammering the same call hard-stops and arms the memory for ONE turn.
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    assert.equal(counter.calls, 5, "hard stop on the 5th identical call");
    assert.equal(runtimeState.stuckToolFingerprint, FP, "the offending call is remembered");
    const afterStop = executed.length;
    chat.messages.length = 0;
    seam.clearUserInterrupt();

    // Turn 2 ("继续"): a different ACT really runs, then the user speaks, then
    // the old call comes back.
    setupKeepStuck(readThenStuckAfterInterruptProvider({ calls: 0 }), executed);
    await seam.queryLoop("继续");

    const ranInTurn2 = executed.slice(afterStop);
    assert.equal(ranInTurn2.length, 2, `read then bash, nothing blocked; got ${JSON.stringify(ranInTurn2)}`);
    assert.match(ranInTurn2[0], /^orbloop:read:/, "the turn's first ACT is the different call");
    assert.match(ranInTurn2[1], /^orbloop:bash:/, "the old call runs: the block covers this turn's FIRST ACT only");
    assert.equal(runtimeState.stuckToolTurnsAgo, 1, "the block window really was open during that turn");
    assert.equal(runtimeState.stuckToolFingerprint, FP, "the memory stayed armed; only the first-ACT rule let it through");
    assert.equal(
      chat.messages.filter((m) => m.includes("续跑后的第一条调用")).length,
      0,
      "an interrupt that cleared recentToolFingerprints must not re-arm the cross-turn block",
    );
    assert.ok(
      runtimeState.conversationHistory.some(
        (m: any) => typeof m.content === "string" && m.content.startsWith("[USER_INTERRUPT]"),
      ),
      "the interrupt landed inside that turn (which is what cleared the fingerprints)",
    );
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

test("stop notice says what repeated and that 继续 buys exactly one blocked turn", () => {
  const notice = repetitiveStopNotice({ repeatCount: 5, fingerprint: FP, repeatLimit: REPEAT_LIMIT });
  assert.match(notice, /bash/);
  assert.match(notice, /连续 5 次/);
  // The old copy claimed 继续 would stop the repeat for good. It covers ONE
  // turn only, so it must say that instead of promising the loop is gone.
  assert.match(notice, /下一次打「继续」时这一条会被拦一次/);
  assert.match(notice, /拦截只保活一轮/);
  assert.match(notice, /又连续 5 次才会再次硬停/, "the restart of the counter must be spelled out");
  assert.doesNotMatch(notice, /不会让它再白跑 5 次/, "the old over-promise must be gone");
  assert.doesNotMatch(notice, /\$/, "must not leak template syntax into the notice");
});

test("the blocked notice says the interception covers one turn only", () => {
  const notice = repetitiveBlockedNotice({ fingerprint: FP, repeatLimit: REPEAT_LIMIT });
  assert.match(notice, /bash/);
  assert.match(notice, /本轮没有执行它/);
  assert.match(notice, /只保活一轮/);
  assert.match(notice, /再连续 5 次才会再次硬停/);
});

test("the hard-stop notice is printed on the terminal with no engine sink at all", async () => {
  // The regression #95 reported: the terminal kept showing
  // `✕ Repetitive loop: same tool+args 5x — stopping.` because the Chinese
  // notice went only to errToChat(), which is a no-op in the CLI (no sink).
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  repl.setEngineSink(null);
  const executed: string[] = [];
  const counter = { calls: 0 };
  const screen = captureScreen();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const expected = repetitiveStopNotice({ repeatCount: REPEAT_LIMIT, fingerprint: FP, repeatLimit: REPEAT_LIMIT });
  const printed = printedLine(screen, "已停止：模型连续");
  assert.ok(printed.includes(expected), `no engine sink, yet the terminal must carry the whole notice; got: "${printed}"`);
  assert.match(printed, /bash/);
  assert.match(printed, /拦截只保活一轮/);
  assert.doesNotMatch(screen.text(), /Repetitive loop: same tool\+args/, "the old English one-liner must be gone");
});

test("the interception notice is printed on the terminal with no engine sink at all", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  let screen: ReturnType<typeof captureScreen> | null = null;
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    repl.setEngineSink(null); // the CLI: no sink, so errToChat is a no-op
    screen = captureScreen();
    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 5), executed);
    await seam.queryLoop("继续");
  } finally {
    screen?.stop();
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const expected = repetitiveBlockedNotice({ fingerprint: FP, repeatLimit: REPEAT_LIMIT });
  const printed = printedLine(screen ?? { text: () => "" }, "已停止：续跑后的第一条调用");
  assert.ok(printed.includes(expected), `no engine sink, yet the terminal must carry the whole notice; got: "${printed}"`);
  assert.doesNotMatch((screen?.text() ?? ""), /Blocked the same call from last turn/, "the old English one-liner must be gone");
});

test("a different first batch is allowed; the repeat later in that turn still hard-stops", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    assert.equal(counter.calls, 5);
    const afterFirstTurn = executed.length;

    // Turn 2: first action differs (so the cross-turn block must NOT fire),
    // then the old call comes back and repeats → in-turn detector stops it.
    setupKeepStuck(differThenRepeatProvider({ calls: 0 }), executed);
    await seam.queryLoop("继续");
    const ranInTurn2 = executed.length - afterFirstTurn;
    assert.equal(ranInTurn2, 1 + REPEAT_LIMIT, `read once, then the stuck bash 5x; got ${ranInTurn2}`);
    assert.ok(executed.slice(afterFirstTurn)[0].startsWith("orbloop:read:"), "the different call runs first");
    // The turn-local counter restarted from zero in turn 2, and the notice
    // knows this is the call that already stopped the previous turn.
    assert.ok(
      chat.messages.some((m) => m.includes("已停止：模型连续") && m.includes("上一轮已因此停过一次")),
      `turn 2 must stop on the restarted counter and say the call is a repeat offender; got: ${JSON.stringify(chat.messages)}`,
    );
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("a batch that only CONTAINS the stuck call (second) is not intercepted", async () => {
  // Explicit boundary, not a bug: the memory keys on the whole first batch.
  // `read | bash` is a different action than the stuck `bash` alone, and the
  // per-batch detector is what protects this turn.
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    const afterFirstTurn = executed.length;
    chat.messages.length = 0;

    setupKeepStuck(stuckCallSecondInBatchProvider({ calls: 0 }), executed);
    await seam.queryLoop("继续");
    const ranInTurn2 = executed.slice(afterFirstTurn);
    assert.equal(ranInTurn2.length, 2, `both calls of the batch must run; got ${JSON.stringify(ranInTurn2)}`);
    assert.ok(ranInTurn2[0].startsWith("orbloop:read:"));
    assert.ok(ranInTurn2[1].startsWith("orbloop:bash:"), "the stuck call runs when it is not the whole batch");
    assert.equal(
      chat.messages.filter((m) => m.includes("续跑后的第一条调用")).length,
      0,
      "no interception notice: the first batch was not the stuck fingerprint",
    );
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("two 继续 in a row: the second one still burns a full round of 5", async () => {
  // Pins the honest wording above: turn 2 is intercepted, turn 3 is NOT
  // (the memory aged out), so the same command runs 5 more times.
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    const afterStop = executed.length;

    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 5), executed);
    await seam.queryLoop("继续");
    assert.equal(executed.length, afterStop, "first 继续: the call is intercepted");

    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 5), executed);
    await seam.queryLoop("继续");
    assert.equal(
      executed.length - afterStop,
      REPEAT_LIMIT,
      "second 继续: the aged-out call runs the full 5 times before the counter stops it",
    );
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});

test("the stuck call reappearing two turns later is allowed, not a permanent block", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  const counter = { calls: 0 };
  const chat = captureChat();
  try {
    setupLoop(sameCallProvider(counter), executed);
    await seam.queryLoop("keep printing the same map");
    const afterStop = executed.length;

    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 5), executed);
    await seam.queryLoop("继续");
    assert.equal(executed.length, afterStop, "turn 2 intercepts");
    assert.equal(runtimeState.stuckToolTurnsAgo, 1);

    chat.messages.length = 0;
    setupKeepStuck(boundedSameCallProvider(counter, counter.calls + 6), executed);
    await seam.queryLoop("继续");
    assert.ok(executed.length > afterStop, "turn 3: an aged-out fingerprint must not block the tool forever");
    assert.equal(runtimeState.stuckToolTurnsAgo, 0, "the new hard stop re-arms the memory");
    assert.equal(
      chat.messages.filter((m) => m.includes("续跑后的第一条调用")).length,
      0,
      "turn 3 must not print the interception notice",
    );
  } finally {
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});
