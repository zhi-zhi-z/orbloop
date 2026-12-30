// Phase 7: model-call error recovery extracted from queryLoop.
// Since #79/#81/#86 the retry count, the failure copy and the memory rule are
// all driven by src/llm/error-classify.ts. D1 of #89 is kept as TWO ledgers:
// same-request retries (transport/408 → 1, 429/5xx → 2) and shape recoveries
// (413 compress → 2, 400 switch approach → 1). They never share a number, and a
// recovery is never printed as 「重试」.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverFromModelError } from "../src/runtime/model-recovery.js";

function harness(overrides: Record<string, any> = {}) {
  const logs: string[] = [];
  const events: Array<[string, any]> = [];
  const chats: string[] = [];
  const writes: any[] = [];
  const out: any = {
    error: new Error("boom"),
    sameRequestRetries: 0,
    shapeRecoveries: 0,
    failedStrategies: [] as string[],
    turnCheckpoint: [] as any[],
    messages: [] as any[],
    colors: { r: "", y: "", g: "", D: "" },
    log: (l: string) => logs.push(l),
    logEvent: (t: string, p: any) => events.push([t, p]),
    errToChat: (t: string) => chats.push(t),
    telemetry: { recordError: (c: string) => events.push(["TELEMETRY_ERROR", c]) },
    memoryStorage: {
      writes,
      write(e: any) { writes.push(e); },
      flushToDisk() {},
      recent(limit: number) { return writes.slice(-limit).map((w) => ({ fact: w.fact })); },
    },
    sessionId: "sess-1",
    pushRecoveryMessage: (c: string) => out.messages.push({ role: "user", content: c }),
    sleep: async () => {},
    ...overrides,
  };
  return { input: out, logs, events, chats, writes };
}

test("auth/balance errors are fatal with user guidance", async () => {
  for (const [status, fragment] of [[401, "认证失败"], [402, "余额不足"]] as Array<[number, string]>) {
    const h = harness({ error: Object.assign(new Error("x"), { status }) });
    const r = await recoverFromModelError(h.input);
    assert.equal(r.action, "break");
    assert.equal(r.sameRequestRetries, 0);
    assert.equal(r.shapeRecoveries, 0);
    assert.ok(h.chats.some((c) => c.includes(fragment)), `chat guidance for ${status}`);
    assert.equal(h.input.failedStrategies.length, 1);
  }
});

test("a 5xx backs off 1s → 2s, then stops with a matching count", async () => {
  const delays: number[] = [];
  const h = harness({ error: Object.assign(new Error("upstream unavailable"), { status: 503 }), sleep: async (ms: number) => { delays.push(ms); } });
  for (let i = 0; i < 2; i++) {
    const r = await recoverFromModelError(h.input);
    assert.equal(r.action, "continue");
    assert.equal(r.sameRequestRetries, i + 1);
    assert.deepEqual(r.delayMs, 1000 * Math.pow(2, i));
    h.input.sameRequestRetries = r.sameRequestRetries;
  }
  assert.deepEqual(delays, [1000, 2000], "D1: 429/5xx get at most 2 retries");
  const r3 = await recoverFromModelError(h.input);
  assert.equal(r3.action, "break", "max 2 retries then stop");
  assert.ok(h.events.some(([t]) => t === "TELEMETRY_ERROR"));
  assert.ok(h.chats.some((c) => c.includes("2 次重试后仍无效")));
  assert.ok(h.input.failedStrategies.every((s: string) => s.includes("Transient provider error")));
  assert.equal(h.writes.length, 0, "#81: a transient failure is not long-term memory");
});

test("a 5xx with Retry-After waits as long as the provider asked (D1)", async () => {
  const delays: number[] = [];
  const h = harness({
    error: Object.assign(new Error("service unavailable"), { status: 503, headers: { "retry-after": "7" } }),
    sleep: async (ms: number) => { delays.push(ms); },
  });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.deepEqual(delays, [7000], "the 5xx Retry-After wins over the 1s backoff");
});

test("a transport failure gets exactly one retry (D1)", async () => {
  const delays: number[] = [];
  const h = harness({ error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), sleep: async (ms: number) => { delays.push(ms); } });
  const first = await recoverFromModelError(h.input);
  assert.equal(first.action, "continue");
  assert.equal(first.sameRequestRetries, 1);
  h.input.sameRequestRetries = first.sameRequestRetries;
  const second = await recoverFromModelError(h.input);
  assert.equal(second.action, "break");
  assert.deepEqual(delays, [1000]);
  assert.ok(h.logs.some((l) => l.includes("✕ 1 次重试都失败")), "the closing line uses the same denominator");
  assert.equal(h.writes.length, 0, "#81: network failures stay out of memory");
});

test("the retry counter has one numbering scheme (issue #86)", async () => {
  const h = harness({ error: Object.assign(new Error("upstream unavailable"), { status: 502 }) });
  for (let i = 0; i < 3; i++) {
    const r = await recoverFromModelError(h.input);
    h.input.sameRequestRetries = r.sameRequestRetries;
  }
  const text = h.logs.join("\n");
  assert.match(text, /⟳ 正在重试（第 1\/2 次，原因：服务商出错）/);
  assert.match(text, /⟳ 正在重试（第 2\/2 次，原因：服务商出错）/);
  assert.doesNotMatch(text, /（第 \d+ 次）/, "no second, differently-numbered failure line");
  assert.doesNotMatch(text, /第 3\//, "the screen never counts past the budget");
});

test("413 compresses: recovery ledger only, no retry wording", async () => {
  const h = harness({
    error: Object.assign(new Error("context length exceeded"), { status: 413 }),
    turnCheckpoint: [{ role: "user", content: "keep" }, { role: "tool", content: "x".repeat(800) }],
    messages: [{ role: "user", content: "old" }, { role: "user", content: "too new" }],
  });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.equal(r.shapeRecoveries, 1, "counted as a recovery…");
  assert.equal(r.sameRequestRetries, 0, "…and never as a retry");
  assert.equal(h.input.messages.length, 2);
  assert.equal(h.input.messages[0].content, "keep");
  assert.ok(h.input.messages[1].content.length < 800 && h.input.messages[1].content.endsWith("..."));
  assert.ok(h.events.some(([t, p]) => t === "LLM_INVALID_REQUEST" && p.kind === "context"));
  assert.ok(h.logs.some((l) => l.includes("回滚并压缩")));
  const text = h.logs.join("\n");
  assert.match(text, /正在压缩上下文后继续（第 1\/2 次恢复）/, "the recovery has its own wording and denominator");
  assert.doesNotMatch(text, /重试（第 \d+\/\d+/, "a 413 must not be printed as a retry");

  // Second recovery, then the closing line for the recovery ledger.
  h.input.shapeRecoveries = r.shapeRecoveries;
  const r2 = await recoverFromModelError(h.input);
  assert.equal(r2.shapeRecoveries, 2);
  h.input.shapeRecoveries = r2.shapeRecoveries;
  const r3 = await recoverFromModelError(h.input);
  assert.equal(r3.action, "break");
  assert.ok(h.logs.some((l) => l.includes("✕ 2 次压缩恢复后仍失败")));
  assert.doesNotMatch(h.logs.join("\n"), /次重试都失败/, "the retry ledger is untouched by a 413");
});

test("400 switches approach: one recovery, no retry wording, [RECOVERY] injected", async () => {
  const h = harness({
    error: Object.assign(new Error("invalid request body"), { status: 400 }),
    messages: [{ role: "assistant", content: "x", toolCalls: [{ id: "t" }] }],
  });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.equal(r.shapeRecoveries, 1);
  assert.equal(r.sameRequestRetries, 0);
  assert.equal(h.input.messages.length, 2);
  assert.equal(h.input.messages[1].role, "user");
  assert.match(h.input.messages[1].content, /\[RECOVERY\] Error: Message format error/);
  assert.ok(h.events.some(([t, p]) => t === "LLM_INVALID_REQUEST" && p.kind === "content"));
  const text = h.logs.join("\n");
  assert.match(text, /正在换一种做法（第 1\/1 次恢复）/);
  assert.doesNotMatch(text, /重试（第 \d+\/\d+/, "a 400 must not be printed as a retry");

  h.input.shapeRecoveries = r.shapeRecoveries;
  const r2 = await recoverFromModelError(h.input);
  assert.equal(r2.action, "break");
  assert.ok(h.logs.some((l) => l.includes("✕ 换做法后仍失败")));
});

test("SYSTEM_ERROR reports both ledgers, not a `budget > 0` guess (#86)", async () => {
  const h = harness({ error: Object.assign(new Error("context length exceeded"), { status: 413 }) });
  await recoverFromModelError(h.input);
  const payload = h.events.find(([t]) => t === "SYSTEM_ERROR")?.[1];
  assert.deepEqual(
    { sameRequestRetries: payload.sameRequestRetries, shapeRecoveries: payload.shapeRecoveries },
    { sameRequestRetries: 0, shapeRecoveries: 2 },
    "a 413 is recoverable but not retryable",
  );
  assert.equal(payload.recoverable, true, "recoverable = the turn may continue");

  const fatal = harness({ error: Object.assign(new Error("nope"), { status: 401 }) });
  await recoverFromModelError(fatal.input);
  const fatalPayload = fatal.events.find(([t]) => t === "SYSTEM_ERROR")?.[1];
  assert.deepEqual(
    { recoverable: fatalPayload.recoverable, sameRequestRetries: fatalPayload.sameRequestRetries, shapeRecoveries: fatalPayload.shapeRecoveries },
    { recoverable: false, sameRequestRetries: 0, shapeRecoveries: 0 },
  );
});

test("a failure with no retry budget is explained, not retried", async () => {
  const h = harness({ error: Object.assign(new Error("model not found"), { status: 404 }) });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "break");
  assert.equal(r.sameRequestRetries, 0, "D1: configuration errors are never retried");
  assert.equal(r.shapeRecoveries, 0);
  assert.ok(h.logs.some((l) => l.includes("✕ 这类错误不自动重试")));
  assert.doesNotMatch(h.logs.join("\n"), /次重试都失败/, "no retry was attempted, so none is claimed");
});

test("an actionable failure writes one concrete, de-duplicated fact (issue #81)", async () => {
  const h = harness({
    error: Object.assign(new Error("model not found"), { status: 404 }),
    modelContext: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  });
  // Two failing rounds share one memory store, like a real session does.
  await recoverFromModelError(h.input);
  await recoverFromModelError(h.input);
  assert.equal(h.writes.length, 1, "the same fact is not appended twice");
  const entry = h.writes[0];
  assert.match(entry.fact, /模型名对不上/, "the fact names the failure class");
  assert.match(entry.fact, /api\.deepseek\.com/, "the fact names the endpoint");
  assert.doesNotMatch(entry.fact, /^Avoid:/, "no more `Avoid: …` placeholder facts");
});

test("a transient failure never writes memory such as `Avoid: Transient provider error`", async () => {
  const h = harness({ error: Object.assign(new Error("Connection error."), { name: "APIConnectionError" }) });
  const first = await recoverFromModelError(h.input);
  h.input.sameRequestRetries = first.sameRequestRetries;
  await recoverFromModelError(h.input);
  assert.equal(h.writes.length, 0);
});

test("a non-timeout interrupt on a 5xx is still treated as a server error", async () => {
  const h = harness({ error: Object.assign(new Error("upstream aborted the stream"), { status: 500 }) });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.equal(r.sameRequestRetries, 1);
  assert.ok(h.logs.some((l) => l.includes("正在重试（第 1/2 次")));
});

test("a user abort ends the turn without an error block or memory", async () => {
  const h = harness({ error: Object.assign(new Error("The operation was aborted"), { name: "AbortError" }) });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "break");
  assert.deepEqual(h.logs, [], "an interrupt is not a failure to explain");
  assert.equal(h.writes.length, 0);
});
