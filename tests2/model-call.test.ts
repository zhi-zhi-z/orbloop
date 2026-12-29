// =============================================================================
// Unit coverage for extracted model-call lifecycle (src/runtime/model-call.ts):
// abort hook, streaming accumulation, tool calls, usage/telemetry/persistence,
// and both abort paths (thrown error + cleanly-ended aborted stream).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { runModelCall } from "../src/runtime/model-call.js";

function baseInput(overrides: Record<string, any> = {}): any {
  const events: string[] = [];
  const abortCalls: Array<((() => void) | null)> = [];
  const logEvents: Array<[string, any]> = [];
  const llmCalls: any[] = [];
  const persisted: any = {};
  const input: any = {
    provider: {
      call: (req: any) => {
        input._request = req;
        return (async function* () {
          yield { type: "text_delta", delta: "hel" };
          yield { type: "text_delta", delta: "lo" };
          yield { type: "tool_use_start", id: "t1", name: "orbloop:read" };
          yield { type: "tool_use_stop", id: "t1", name: "orbloop:read", parsedArgs: { path: "a.txt" } };
          yield { type: "usage", totalTokens: 100, promptTokens: 60, completionTokens: 40, cacheHitTokens: 20, cacheMissTokens: 10 };
        })();
      },
    },
    messages: [{ role: "user", content: "hi" }],
    systemPrompt: "SYS",
    temperature: 0.3,
    maxTokens: 123,
    thinking: "auto",
    tools: [{ type: "function", function: { name: "orbloop_read" } }],
    toolChoice: "auto",
    prefixHash: "abc123",
    isAutonomous: false,
    autonomousTokens: 0,
    setAbortCurrent: (fn: any) => abortCalls.push(fn),
    isGlobalAborted: () => false,
    callbacks: {
      onStreamComplete: () => events.push("streamComplete"),
      onTextDelta: (d: string) => events.push(`text:${d}`),
      onToolUseStart: (id: string, name: string) => events.push(`start:${id}:${name}`),
      onToolUseStop: (id: string, name: string, args: any) => events.push(`stop:${id}:${name}:${JSON.stringify(args)}`),
      onUsage: (u: any) => events.push(`usage:${JSON.stringify(u)}`),
      onTokenSummary: (n: number) => events.push(`tokens:${n}`),
      onCacheSummary: (h: number, m: number) => events.push(`cache:${h}/${m}`),
    },
    logEvent: (type: string, payload: any) => logEvents.push([type, payload]),
    telemetry: { recordLlmCall: (u: any) => llmCalls.push(u) },
    persistentUsage: persisted,
    persistUsageMeta: () => events.push("persistUsage"),
    now: (() => { const seq = [1000, 1123]; let i = 0; return () => seq[Math.min(i++, 1)]; })(),
    ...overrides,
  };
  return { input, events, abortCalls, logEvents, llmCalls, persisted };
}

test("successful stream: request fields, callbacks order, usage/telemetry/persistence, abort hook lifecycle", async () => {
  const { input, events, abortCalls, logEvents, llmCalls, persisted } = baseInput();
  const res: any = await runModelCall(input);

  assert.equal(res.aborted, false);
  assert.equal(res.turnText, "hello");
  assert.deepEqual(res.toolCalls, [{ id: "t1", name: "orbloop:read", args: { path: "a.txt" } }]);
  assert.deepEqual(res.turnUsage, { promptTokens: 60, completionTokens: 40, totalTokens: 100, cacheHitTokens: 20, cacheMissTokens: 10 });
  assert.equal(res.llmMs, 123);
  assert.equal(res.autonomousTokens, 0);

  assert.equal(input._request.messages, input.messages);
  assert.equal(input._request.systemPrompt, "SYS");
  assert.equal(input._request.temperature, 0.3);
  assert.equal(input._request.maxTokens, 123);
  assert.equal(input._request.thinking, "auto");
  assert.equal(input._request.toolChoice, "auto");
  assert.equal(input._request.tools, input.tools);
  assert.ok(input._request.signal instanceof AbortSignal, "signal must be an AbortSignal");

  assert.deepEqual(events, [
    "text:hel",
    "text:lo",
    "start:t1:orbloop:read",
    "stop:t1:orbloop:read:{\"path\":\"a.txt\"}",
    "usage:{\"totalTokens\":100,\"promptTokens\":60,\"completionTokens\":40,\"cacheHitTokens\":20,\"cacheMissTokens\":10}",
    "streamComplete",
    "tokens:100",
    "cache:20/10",
    "persistUsage",
  ]);
  assert.equal(abortCalls.length, 2, "abort hook set then cleared");
  assert.equal(typeof abortCalls[0], "function");
  assert.equal(abortCalls[1], null);
  assert.equal(input._request.signal.aborted, false, "normal completion does not abort");

  assert.deepEqual(logEvents.map((e: any) => e[0]), ["TOOL_CALL", "LLM_RESPONSE_COMPLETE"]);
  assert.deepEqual(logEvents[0][1], { id: "t1", name: "orbloop:read", args: { path: "a.txt" } });
  assert.equal(logEvents[1][1].prefixHash, "abc123");
  assert.equal(logEvents[1][1].finishReason, "tool_calls");
  assert.deepEqual(logEvents[1][1].usage, res.turnUsage);

  assert.deepEqual(llmCalls, [{ promptTokens: 60, completionTokens: 40, totalTokens: 100, cacheHitTokens: 20, cacheMissTokens: 10, durationMs: 123 }]);
  assert.deepEqual(persisted.cumulative, res.turnUsage);
  assert.deepEqual(persisted.last, res.turnUsage);
});

test("finish chunk: provider finishReason is surfaced (empty reply clipped at the cap)", async () => {
  const { input, logEvents } = baseInput({
    maxTokens: 8192,
    provider: {
      call: () => (async function* () {
        yield { type: "finish", finishReason: "length" };
        yield { type: "usage", totalTokens: 9192, promptTokens: 1000, completionTokens: 8192 };
      })(),
    },
  });
  const res: any = await runModelCall(input);
  assert.equal(res.aborted, false);
  assert.equal(res.turnText, "");
  assert.deepEqual(res.toolCalls, []);
  assert.equal(res.finishReason, "length", "an empty clipped reply must not look like a normal stop");
  assert.equal(logEvents[0][1].finishReason, "length");
  assert.equal(logEvents[0][1].usage.completionTokens, 8192);
});

test("finish chunk: last finish reason wins; no finish chunk falls back to the call shape", async () => {
  const { input } = baseInput({
    provider: {
      call: () => (async function* () {
        yield { type: "finish", finishReason: "stop" };
        yield { type: "finish", finishReason: "error" };
        yield { type: "text_delta", delta: "partial" };
      })(),
    },
  });
  const res: any = await runModelCall(input);
  assert.equal(res.finishReason, "error");

  const { input: bare } = baseInput({
    tools: [],
    provider: { call: () => (async function* () { /* provider sent nothing */ })() },
  });
  const bareRes: any = await runModelCall(bare);
  assert.equal(bareRes.finishReason, "stop", "derived without a finish chunk");
  assert.equal(bareRes.turnText, "");
});

test("no usage: no summary logs, no turnUsage/persistence, telemetry still records zeros", async () => {
  let capturedReq: any;
  const { input, events, abortCalls, logEvents, llmCalls, persisted } = baseInput({
    provider: { call: (req: any) => { capturedReq = req; return (async function* () { yield { type: "text_delta", delta: "only" }; })(); } },
    tools: [],
  });
  const res: any = await runModelCall(input);
  assert.equal(res.aborted, false);
  assert.equal(res.turnText, "only");
  assert.equal(res.turnUsage, undefined);
  assert.deepEqual(events, ["text:only", "streamComplete"]);
  assert.equal(abortCalls[1], null);
  assert.equal(logEvents.length, 1, "only LLM_RESPONSE_COMPLETE");
  assert.equal(logEvents[0][0], "LLM_RESPONSE_COMPLETE");
  assert.equal("usage" in logEvents[0][1], false);
  assert.deepEqual(llmCalls, [{ promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, durationMs: 123 }]);
  assert.deepEqual(persisted, {}, "no persistent usage update without tokens");
  assert.equal(capturedReq.tools, undefined, "empty tools passed as undefined");
});

test("autonomous usage accumulates into autonomousTokens; cumulative persists across calls; zero cache keys omitted", async () => {
  const { input, persisted } = baseInput({
    isAutonomous: true,
    autonomousTokens: 5,
    provider: {
      call: () => (async function* () {
        yield { type: "text_delta", delta: "a" };
        yield { type: "usage", totalTokens: 10, promptTokens: 10, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 };
      })(),
    },
  });
  const r1: any = await runModelCall(input);
  assert.equal(r1.autonomousTokens, 15);
  assert.deepEqual(r1.turnUsage, { promptTokens: 10, completionTokens: 0, totalTokens: 10 }, "zero cache counters omitted");
  assert.deepEqual(persisted.cumulative, r1.turnUsage);

  const r2: any = await runModelCall({
    ...input,
    autonomousTokens: r1.autonomousTokens,
    provider: {
      call: () => (async function* () {
        yield { type: "usage", totalTokens: 20, promptTokens: 20, completionTokens: 0, cacheHitTokens: 5, cacheMissTokens: 0 };
      })(),
    },
  });
  assert.equal(r2.autonomousTokens, 35);
  assert.deepEqual(persisted.cumulative, { promptTokens: 30, completionTokens: 0, totalTokens: 30, cacheHitTokens: 5, cacheMissTokens: 0 });
  assert.deepEqual(persisted.last, { promptTokens: 20, completionTokens: 0, totalTokens: 20, cacheHitTokens: 5 });
});

test("abort error mid-stream: returns aborted, clears hook, no summaries/telemetry/events", async () => {
  const { input, events, abortCalls, logEvents, llmCalls, persisted } = baseInput({
    provider: {
      call: (req: any) => (async function* () {
        yield { type: "text_delta", delta: "part" };
        req.signal; // signal was passed
        throw Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
      })(),
    },
  });
  const res: any = await runModelCall(input);
  assert.deepEqual(res, { aborted: true });
  assert.deepEqual(events, ["text:part"], "no streamComplete/summaries after abort");
  assert.equal(abortCalls[1], null, "abort hook cleared");
  assert.equal(logEvents.length, 0);
  assert.equal(llmCalls.length, 0);
  assert.deepEqual(persisted, {});
});

test("cleanly-ended aborted stream: aborting via registered hook returns aborted", async () => {
  const { input, events, abortCalls, logEvents, llmCalls } = baseInput({
    provider: {
      call: (req: any) => (async function* () {
        yield { type: "text_delta", delta: "start" };
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) { resolve(); return; }
          req.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      })(),
    },
  });
  const pending = runModelCall(input);
  await new Promise((r) => setTimeout(r, 10));
  const abort = abortCalls[0];
  assert.equal(typeof abort, "function");
  (abort as () => void)();
  const res: any = await pending;
  assert.deepEqual(res, { aborted: true });
  assert.deepEqual(events, ["text:start"]);
  assert.equal(abortCalls[1], null);
  assert.equal(logEvents.length, 0);
  assert.equal(llmCalls.length, 0);
});

test("global loop abort after a clean stream end is treated as aborted", async () => {
  const { input, events, llmCalls } = baseInput({
    isGlobalAborted: () => true,
    provider: { call: () => (async function* () { yield { type: "text_delta", delta: "x" }; })() },
  });
  const res: any = await runModelCall(input);
  assert.deepEqual(res, { aborted: true });
  assert.deepEqual(events, ["text:x"]);
  assert.equal(llmCalls.length, 0);
});

test("non-abort error is rethrown after clearing the abort hook", async () => {
  const { input, abortCalls, events, llmCalls, logEvents } = baseInput({
    provider: { call: () => (async function* () { throw new Error("boom"); })() },
  });
  await assert.rejects(runModelCall(input), /boom/);
  assert.equal(abortCalls[1], null);
  assert.deepEqual(events, []);
  assert.equal(llmCalls.length, 0);
  assert.equal(logEvents.length, 0);
});
