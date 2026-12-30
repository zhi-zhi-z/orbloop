// Phase 7: model-call error recovery extracted from queryLoop.
// Since #79/#81/#86 the retry count, the failure copy and the memory rule are
// all driven by src/llm/error-classify.ts, so these tests pin the integration:
// one counter (n/N, same N in the closing line), no memory for network blips,
// concrete facts (de-duplicated) for failures that are actually actionable.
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
    recoveryAttempts: 0,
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
    assert.equal(r.recoveryAttempts, 0);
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
    assert.equal(r.recoveryAttempts, i + 1);
    assert.deepEqual(r.delayMs, 1000 * Math.pow(2, i));
    h.input.recoveryAttempts = r.recoveryAttempts;
  }
  assert.deepEqual(delays, [1000, 2000], "D1: 429/5xx get at most 2 retries");
  const r3 = await recoverFromModelError(h.input);
  assert.equal(r3.action, "break", "max 2 retries then stop");
  assert.ok(h.events.some(([t]) => t === "TELEMETRY_ERROR"));
  assert.ok(h.chats.some((c) => c.includes("2 次重试后仍无效")));
  assert.ok(h.input.failedStrategies.every((s: string) => s.includes("Transient provider error")));
  assert.equal(h.writes.length, 0, "#81: a transient failure is not long-term memory");
});

test("a transport failure gets exactly one retry (D1)", async () => {
  const delays: number[] = [];
  const h = harness({ error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), sleep: async (ms: number) => { delays.push(ms); } });
  const first = await recoverFromModelError(h.input);
  assert.equal(first.action, "continue");
  assert.equal(first.recoveryAttempts, 1);
  h.input.recoveryAttempts = first.recoveryAttempts;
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
    h.input.recoveryAttempts = r.recoveryAttempts;
  }
  const text = h.logs.join("\n");
  assert.match(text, /⟳ 正在重试（第 1\/2 次，原因：服务商出错）/);
  assert.match(text, /⟳ 正在重试（第 2\/2 次，原因：服务商出错）/);
  assert.doesNotMatch(text, /（第 \d+ 次）/, "no second, differently-numbered failure line");
  assert.doesNotMatch(text, /第 3\//, "the screen never counts past the budget");
});

test("context overflow rolls back to checkpoint and compresses old tool outputs", async () => {
  const h = harness({
    error: Object.assign(new Error("context length exceeded"), { status: 413 }),
    turnCheckpoint: [{ role: "user", content: "keep" }, { role: "tool", content: "x".repeat(800) }],
    messages: [{ role: "user", content: "old" }, { role: "user", content: "too new" }],
  });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.equal(r.recoveryAttempts, 1);
  assert.equal(h.input.messages.length, 2);
  assert.equal(h.input.messages[0].content, "keep");
  assert.ok(h.input.messages[1].content.length < 800 && h.input.messages[1].content.endsWith("..."));
  assert.ok(h.events.some(([t, p]) => t === "LLM_INVALID_REQUEST" && p.kind === "context"));
  assert.ok(h.logs.some((l) => l.includes("回滚并压缩")));
  assert.ok(h.logs.some((l) => l.includes("（第 1/2 次，原因：内容超长）")), "a changed request still reports n/N");
});

test("message/format errors inject a strategy-switch recovery message", async () => {
  const h = harness({ error: Object.assign(new Error("invalid request body"), { status: 400 }), messages: [{ role: "assistant", content: "x", toolCalls: [{ id: "t" }] }] });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "continue");
  assert.equal(r.recoveryAttempts, 1);
  assert.equal(h.input.messages.length, 2);
  assert.equal(h.input.messages[1].role, "user");
  assert.match(h.input.messages[1].content, /\[RECOVERY\] Error: Message format error/);
  assert.ok(h.events.some(([t, p]) => t === "LLM_INVALID_REQUEST" && p.kind === "content"));
  assert.ok(h.logs.some((l) => l.includes("（第 1/1 次，原因：请求被拒绝，换个做法）")));
});

test("a failure with no retry budget is explained, not retried", async () => {
  const h = harness({ error: Object.assign(new Error("model not found"), { status: 404 }) });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "break");
  assert.equal(r.recoveryAttempts, 0, "D1: configuration errors are never retried");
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
  h.input.recoveryAttempts = first.recoveryAttempts;
  await recoverFromModelError(h.input);
  assert.equal(h.writes.length, 0);
});

test("a user abort ends the turn without an error block or memory", async () => {
  const h = harness({ error: Object.assign(new Error("The operation was aborted"), { name: "AbortError" }) });
  const r = await recoverFromModelError(h.input);
  assert.equal(r.action, "break");
  assert.deepEqual(h.logs, [], "an interrupt is not a failure to explain");
  assert.equal(h.writes.length, 0);
});
