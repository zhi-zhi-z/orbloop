// Phase 7: model-call error recovery extracted from queryLoop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverFromModelError } from "../src/runtime/model-recovery.js";

function harness(overrides: Record<string, any> = {}) {
  const logs: string[] = [];
  const events: Array<[string, any]> = [];
  const chats: string[] = [];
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
    memoryStorage: { writes: [] as any[], write(e: any) { this.writes.push(e); }, flushToDisk() {} },
    sessionId: "sess-1",
    pushRecoveryMessage: (c: string) => out.messages.push({ role: "user", content: c }),
    sleep: async () => {},
    ...overrides,
  };
  return { input: out, logs, events, chats, result: undefined as any };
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

test("transient errors back off 1s → 2s → 4s and continue until attempts exhausted", async () => {
  const delays: number[] = [];
  const h = harness({ error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), sleep: async (ms: number) => { delays.push(ms); } });
  for (let i = 0; i < 3; i++) {
    const r = await recoverFromModelError(h.input);
    assert.equal(r.action, "continue");
    assert.equal(r.recoveryAttempts, i + 1);
    assert.equal(r.delayMs, 1000 * Math.pow(2, i));
    h.input.recoveryAttempts = r.recoveryAttempts;
  }
  assert.deepEqual(delays, [1000, 2000, 4000]);
  const r4 = await recoverFromModelError({ ...h.input, recoveryAttempts: 3, sleep: async () => {} });
  assert.equal(r4.action, "break", "max 3 recoveries then stop");
  assert.ok(h.events.some(([t]) => t === "TELEMETRY_ERROR"));
  assert.ok((h.input.memoryStorage as any).writes.length >= 1, "failure memory persisted");
  assert.ok(h.chats.some((c) => c.includes("重试后仍无效")));
  assert.ok(h.input.failedStrategies.every((s: string) => s.includes("Transient provider error")));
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
  assert.ok(h.logs.some((l) => l.includes("rollback + compress")));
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
});
