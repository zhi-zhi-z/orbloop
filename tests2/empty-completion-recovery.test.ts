// =============================================================================
// Empty-completion recovery, driven through the REAL ReAct loop (#57).
//
// A provider that ends a stream with no text and no tool call used to be a
// silent "empty turn": `finishReason: "stop"` plus a full max_tokens of
// invisible reasoning was logged as AGENT_STUCK and then the loop idled again.
// These tests pin the new contract: the FIRST empty reply changes the request
// shape (smaller turn-local cap + a concrete [RECOVERY] instruction), a
// genuinely stuck loop is interrupted with a next step, and the degraded cap
// never leaks into state, a later turn, or a user-set /model limit.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-empty-recovery-"));

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");
const { TranscriptWriter } = await import("../src/session/transcript.js");

const FULL_CAP = 8192;

interface CallRecord {
  maxTokens: number;
  systemPrompt: string;
  messages: any[];
}

type Step = (params: any) => AsyncGenerator<any>;

/** Records every request shape the loop sends; each step runs once (last repeats). */
function recordingProvider(steps: Step[]) {
  const calls: CallRecord[] = [];
  let i = 0;
  const provider = {
    call: (params: any) => {
      calls.push({
        maxTokens: Number(params.maxTokens),
        systemPrompt: String(params.systemPrompt ?? ""),
        messages: (params.messages ?? []).map((m: any) => ({ ...m })),
      });
      const step = steps[Math.min(i++, steps.length - 1)];
      return step(params);
    },
  };
  return { provider, calls };
}

/** The #57 signature: empty body, finishReason "stop", completion pinned at the cap. */
function emptyAtCap(params: any): AsyncGenerator<any> {
  return (async function* () {
    const cap = Number(params.maxTokens) || 0;
    yield { type: "finish", finishReason: "stop" };
    yield { type: "usage", totalTokens: 1000 + cap, promptTokens: 1000, completionTokens: cap };
  })();
}

/** Empty body with NO usage and NO finish chunk: detection must not need numbers. */
function emptyWithoutUsage(): AsyncGenerator<any> {
  return (async function* () {
    yield* [];
  })();
}

function textReply(text: string): AsyncGenerator<any> {
  return (async function* () {
    yield { type: "text_delta", delta: text };
    yield { type: "finish", finishReason: "stop" };
  })();
}

function setup(): void {
  seam.resetHistory();
  seam.setCtxWin(10_000_000); // keep compression out of these tests
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setCoord(0.3, FULL_CAP);
  seam.setSessionId("empty-completion-57");
  seam.setDeps({
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {} },
  });
}

const outDir = mkdtempSync(join(tmpdir(), "ouro-empty-events-"));
let transcriptSeq = 0;

/** Run one turn with a real transcript so EMPTY_COMPLETION/AGENT_STUCK are observable. */
async function runTurn(input: string): Promise<{ out: string; events: any[] }> {
  const path = join(outDir, `turn-${transcriptSeq++}.jsonl`);
  const tw = new TranscriptWriter(path);
  seam.setTranscript(tw);
  try {
    const out = await seam.queryLoop(input);
    tw.close();
    const events = readFileSync(path, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { out, events };
  } finally {
    seam.setTranscript(null as any);
  }
}

function lastUserMessage(call: CallRecord): string {
  for (let i = call.messages.length - 1; i >= 0; i--) {
    if (call.messages[i]?.role === "user") return String(call.messages[i].content ?? "");
  }
  return "";
}

test("empty reply at the cap (finishReason stop) is recorded and the retry changes shape", async () => {
  setup();
  const { provider, calls } = recordingProvider([emptyAtCap, () => textReply("recovered answer")]);
  seam.setDeps({ provider });

  const { out, events } = await runTurn("fix the bug");

  assert.equal(calls.length, 2, "one empty reply, one recovery retry");
  assert.equal(calls[0].maxTokens, FULL_CAP);
  assert.equal(calls[1].maxTokens, FULL_CAP / 2, "recovery retry halves the output cap");
  const nudge = lastUserMessage(calls[1]);
  assert.ok(nudge.startsWith("[RECOVERY]"), `expected [RECOVERY] nudge, got: ${nudge.slice(0, 80)}`);
  assert.match(nudge, /empty/);
  assert.match(nudge, /ONE tool|ONE sentence/);

  const empty = events.filter((e) => e.type === "EMPTY_COMPLETION");
  assert.equal(empty.length, 1);
  const p = empty[0].payload;
  assert.equal(p.finishReason, "stop", "recorded provider verdict, not a token guess");
  assert.equal(p.completionTokens, FULL_CAP);
  assert.equal(p.maxTokens, FULL_CAP);
  assert.equal(p.nearLimit, true, "the reply was clipped at the cap");
  assert.equal(p.promptTokens, 1000);
  assert.equal(p.usageReported, true);
  assert.equal(p.streak, 1);
  assert.equal(events.filter((e) => e.type === "AGENT_STUCK").length, 0, "not stuck at streak 1");
  assert.ok(out.includes("recovered answer"));
});

test("empty reply without usage is still detected and recovered", async () => {
  setup();
  const { provider, calls } = recordingProvider([emptyWithoutUsage, () => textReply("done anyway")]);
  seam.setDeps({ provider });

  const { out, events } = await runTurn("go");

  assert.equal(calls.length, 2);
  assert.equal(calls[1].maxTokens, FULL_CAP / 2);
  assert.ok(lastUserMessage(calls[1]).startsWith("[RECOVERY]"));

  const p = events.find((e) => e.type === "EMPTY_COMPLETION")!.payload;
  assert.equal(p.completionTokens, null, "no numbers reported must not read as success");
  assert.equal(p.promptTokens, null);
  assert.equal(p.usageReported, false);
  assert.equal(p.nearLimit, false);
  assert.equal(p.finishReason, "stop", "derived from the call shape when the provider is silent");
  assert.equal(p.maxTokens, FULL_CAP);
  assert.ok(out.includes("done anyway"));
});

test("after a recovery the cap is restored, and the next turn starts clean", async () => {
  setup();
  const { provider, calls } = recordingProvider([
    emptyAtCap,
    () => textReply("recovered"),
    () => textReply("second turn"),
  ]);
  seam.setDeps({ provider });

  const first = await runTurn("first");
  assert.ok(first.out.includes("recovered"));
  assert.deepEqual(calls.map((c) => c.maxTokens), [FULL_CAP, FULL_CAP / 2]);

  const second = await runTurn("second");
  assert.ok(second.out.includes("second turn"));
  assert.equal(calls[2].maxTokens, FULL_CAP, "degraded cap must not leak into the next turn");
  assert.equal(seam.state().coordMaxTok, FULL_CAP, "state was never written");
  assert.equal(second.events.filter((e) => e.type === "EMPTY_COMPLETION").length, 0);
});

test("an exception after the override is armed clears it (finally, not leak)", async () => {
  setup();
  const { provider, calls } = recordingProvider([
    emptyAtCap,
    () => (async function* () {
      throw new Error("500 Internal Server Error");
    })(),
    () => textReply("recovered after error"),
  ]);
  seam.setDeps({ provider });

  const { out } = await runTurn("go");

  assert.equal(calls.length, 3, "empty → error retry → answer");
  assert.equal(calls[1].maxTokens, FULL_CAP / 2, "error retry still used the reduced cap");
  assert.equal(calls[2].maxTokens, FULL_CAP, "after the throw the override must be gone");
  assert.ok(out.includes("recovered after error"));
});

test("a mid-turn /model cap change wins over the recovery override", async () => {
  setup();
  const { provider, calls } = recordingProvider([
    () => {
      // The user runs /model while the empty reply is streaming.
      seam.setCoord(0.3, 1000);
      return emptyAtCap({ maxTokens: FULL_CAP });
    },
    () => textReply("recovered at the new cap"),
  ]);
  seam.setDeps({ provider });

  const { out } = await runTurn("go");

  assert.equal(calls[0].maxTokens, FULL_CAP);
  assert.equal(calls[1].maxTokens, 1000, "override only lowers; the user's new cap is the bound");
  assert.equal(seam.state().coordMaxTok, 1000, "the override never writes state");
  assert.ok(out.includes("recovered at the new cap"));
});

test("consecutive empty replies interrupt the turn with a next step instead of idling", async () => {
  setup();
  const { provider, calls } = recordingProvider([emptyAtCap]);
  seam.setDeps({ provider });

  // The advice has to be on the terminal: errToChat only reaches the desktop
  // sink, which is null in the CLI.
  const chat: string[] = [];
  const repl = await import("../src/repl.js");
  repl.setEngineSink((ev: any) => { if (ev?.type === "error") chat.push(String(ev.message ?? "")); });
  const chunks: string[] = [];
  const out = process.stdout as any;
  const original = out.write;
  out.write = function tee(chunk: any, ...rest: any[]) {
    chunks.push(String(chunk));
    return original.apply(process.stdout, [chunk, ...rest]);
  };
  let result: { out: string; events: any[] };
  try {
    result = await runTurn("never answers");
  } finally {
    out.write = original;
    repl.setEngineSink(null);
  }
  const { out: text, events } = result;

  assert.equal(calls.length, 3, "exactly 3 attempts: two recoveries, then stop");
  assert.deepEqual(calls.map((c) => c.maxTokens), [FULL_CAP, FULL_CAP / 2, FULL_CAP / 4]);
  assert.equal(text, "", "no fake final answer");
  assert.equal(events.filter((e) => e.type === "EMPTY_COMPLETION").length, 3);
  const stuck = events.filter((e) => e.type === "AGENT_STUCK");
  assert.equal(stuck.length, 1, "one stuck event, at the threshold");
  assert.equal(stuck[0].payload.reason, "empty_turns");
  assert.equal(stuck[0].payload.turnCount, 3);
  assert.equal(seam.state().coordMaxTok, FULL_CAP, "aborting never rewrites the configured cap");

  const notice = chat.find((m) => m.startsWith("模型连续 3 次返回空内容")) ?? "";
  assert.ok(notice.length > 0, `the desktop sink must still get the abort notice, got: ${JSON.stringify(chat)}`);
  const printed = chunks.join("").split("\n").find((l) => l.includes("模型连续 3 次返回空内容")) ?? "";
  assert.ok(printed.includes(notice), `the terminal must print the same abort notice, got: "${printed}"`);
  assert.match(printed, /下一步任选其一/);
});
