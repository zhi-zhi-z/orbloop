// =============================================================================
// LLM retry — attempt count, exponential backoff, and non-retryable short-circuit.
//
// Run: npx tsx tests2/retry.test.ts
//
// Backoff is driven through node:test's fake timers, so asserting the 1s/2s/4s
// schedule does not cost seven real seconds.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { withRetry, classifyError } from "../src/llm/retry.js";

/** Let pending promise continuations run without advancing fake timers. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

test("returns immediately when the first attempt succeeds", async () => {
  let calls = 0;
  const value = await withRetry(async () => {
    calls++;
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(calls, 1);
});

test("retries transient errors MAX_RETRIES times with 1s/2s/4s backoff, then throws", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let calls = 0;
  const retries: Array<{ attempt: number; delay: number; kind: string }> = [];
  const err = httpError(429, "rate limited");

  const promise = withRetry(
    async () => {
      calls++;
      throw err;
    },
    (attempt, delay, classified) => retries.push({ attempt, delay, kind: classified.kind }),
  );

  const rejection = assert.rejects(promise, (thrown: any) => {
    assert.equal(thrown.kind, "transient");
    assert.equal(thrown.statusCode, 429);
    assert.equal(thrown.retryable, true);
    assert.equal(thrown.raw, err);
    return true;
  });

  // Advance the fake clock one scheduled backoff at a time.
  for (const delay of [1000, 2000, 4000]) {
    await flush();
    t.mock.timers.tick(delay);
  }
  await rejection;

  assert.equal(calls, 4, "initial attempt + 3 retries");
  assert.deepEqual(retries, [
    { attempt: 1, delay: 1000, kind: "transient" },
    { attempt: 2, delay: 2000, kind: "transient" },
    { attempt: 3, delay: 4000, kind: "transient" },
  ]);
});

test("recovers when a transient error clears before the attempt budget is spent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let calls = 0;
  const delays: number[] = [];
  const promise = withRetry(
    async () => {
      calls++;
      if (calls <= 2) throw httpError(503, "service unavailable");
      return "ok";
    },
    (_attempt, delay) => delays.push(delay),
  );

  await flush();
  t.mock.timers.tick(1000);
  await flush();
  t.mock.timers.tick(2000);

  assert.equal(await promise, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("does not retry a non-retryable error (short-circuit on first failure)", async () => {
  let calls = 0;
  let retryNotified = 0;

  await assert.rejects(
    withRetry(
      async () => {
        calls++;
        throw httpError(401, "invalid api key");
      },
      () => retryNotified++,
    ),
    (thrown: any) => {
      assert.equal(thrown.kind, "auth");
      assert.equal(thrown.retryable, false);
      assert.equal(thrown.statusCode, 401);
      return true;
    },
  );

  assert.equal(calls, 1, "fatal errors must not be retried");
  assert.equal(retryNotified, 0, "no backoff callback for fatal errors");
});

test("does not retry a user abort", async () => {
  let calls = 0;
  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });

  await assert.rejects(
    withRetry(async () => {
      calls++;
      throw abort;
    }),
    (thrown: any) => {
      assert.equal(thrown.retryable, false);
      assert.equal(thrown.kind, "content");
      return true;
    },
  );
  assert.equal(calls, 1);
});

// ---- classifyError ---------------------------------------------------------

test("classifyError maps HTTP status codes to kinds and retryability", () => {
  const cases: Array<[number, string, boolean]> = [
    [429, "transient", true],
    [500, "transient", true],
    [502, "transient", true],
    [503, "transient", true],
    [504, "transient", true],
    [402, "balance", false],
    [413, "context", false],
    [400, "content", false],
    [401, "auth", false],
    [403, "auth", false],
  ];

  for (const [status, kind, retryable] of cases) {
    const classified = classifyError(httpError(status, `HTTP ${status}`));
    assert.equal(classified.kind, kind, `status ${status} kind`);
    assert.equal(classified.retryable, retryable, `status ${status} retryable`);
    assert.equal(classified.statusCode, status, `status ${status} statusCode`);
  }
});

test("classifyError treats network error codes as transient", () => {
  for (const code of ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND"]) {
    const classified = classifyError(Object.assign(new Error("network down"), { code }));
    assert.equal(classified.kind, "transient", `${code} kind`);
    assert.equal(classified.retryable, true, `${code} retryable`);
  }
});

test("classifyError falls back to message text when no status/code is present", () => {
  const cases: Array<[string, string, boolean]> = [
    ["401 Unauthorized", "auth", false],
    ["Invalid API key provided", "auth", false],
    ["402 Insufficient Balance", "balance", false],
    ["账户余额不足", "balance", false],
    ["413 Request Entity Too Large", "context", false],
    ["maximum context length exceeded", "context", false],
    ["400 Bad Request", "content", false],
    ["429 Too Many Requests", "transient", true],
    ["upstream returned 503", "transient", true],
    ["rate limit exceeded", "transient", true],
  ];

  for (const [message, kind, retryable] of cases) {
    const classified = classifyError(new Error(message));
    assert.equal(classified.kind, kind, `"${message}" kind`);
    assert.equal(classified.retryable, retryable, `"${message}" retryable`);
  }
});

test("classifyError defaults unknown failures to a retryable transient error", () => {
  const fromString = classifyError("weird provider failure");
  assert.equal(fromString.kind, "transient");
  assert.equal(fromString.retryable, true);
  assert.equal(fromString.message, "weird provider failure");
});
