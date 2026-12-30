// =============================================================================
// LLM retry — attempt count, exponential backoff, and non-retryable short-circuit.
//
// Run: npx tsx tests2/retry.test.ts
//
// Backoff is driven through node:test's fake timers, so asserting the 1s/2s
// schedule does not cost real seconds. The budgets asserted here are D1 of #89:
// transport failures / 408 → 1 retry, 429 / 5xx → 2 retries, everything the
// provider rejected outright → 0.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { withRetry, classifyError } from "../src/llm/retry.js";
import {
  classifyModelError,
  retryDelayMs,
  sameRequestRetriesOf,
  shapeRecoveriesOf,
  DEFAULT_RETRY_POLICY,
} from "../src/llm/error-classify.js";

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

test("retries a 429 twice (1s/2s) and then throws", async (t) => {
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
    assert.equal(thrown.kind, "rate-limited");
    assert.equal(thrown.statusCode, 429);
    assert.equal(thrown.retryable, true);
    assert.equal(thrown.raw, err);
    return true;
  });

  // Advance the fake clock one scheduled backoff at a time.
  for (const delay of [1000, 2000]) {
    await flush();
    t.mock.timers.tick(delay);
  }
  await rejection;

  assert.equal(calls, 3, "initial attempt + 2 retries");
  assert.deepEqual(retries, [
    { attempt: 1, delay: 1000, kind: "rate-limited" },
    { attempt: 2, delay: 2000, kind: "rate-limited" },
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

test("a transport failure gets exactly one retry (D1)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let calls = 0;
  const delays: number[] = [];
  const promise = withRetry(
    async () => {
      calls++;
      throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    },
    (_attempt, delay) => delays.push(delay),
  );
  const rejection = assert.rejects(promise, (thrown: any) => {
    assert.equal(thrown.kind, "connection", "a bare `Connection error.` is a connection failure");
    return true;
  });

  await flush();
  t.mock.timers.tick(1000);
  await rejection;

  assert.equal(calls, 2, "initial attempt + 1 retry");
  assert.deepEqual(delays, [1000]);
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
      assert.equal(thrown.sameRequestRetries, 0);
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
      assert.equal(thrown.kind, "aborted");
      return true;
    },
  );
  assert.equal(calls, 1);
});

// ---- classifyError ---------------------------------------------------------

test("classifyError maps HTTP status codes to kinds and retryability", () => {
  const cases: Array<[number, string, boolean]> = [
    [429, "rate-limited", true],
    [500, "server", true],
    [502, "server", true],
    [503, "server", true],
    [504, "server", true],
    [402, "balance", false],
    [404, "model-not-found", false],
    [408, "timeout", true],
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

test("classifyError keeps network failures distinct instead of one blob", () => {
  const cases: Array<[string, string]> = [
    ["ENOTFOUND", "dns"],
    ["EAI_AGAIN", "dns"],
    ["ECONNREFUSED", "refused"],
    ["ETIMEDOUT", "timeout"],
    ["ECONNRESET", "connection"],
    ["UND_ERR_SOCKET", "connection"],
  ];
  for (const [code, kind] of cases) {
    const classified = classifyError(Object.assign(new Error("network down"), { code }));
    assert.equal(classified.kind, kind, `${code} kind`);
    assert.equal(classified.retryable, true, `${code} retryable`);
  }
});

test("classifyError: a bare `Connection error.` is not `unknown` (issue #79)", () => {
  // The OpenAI SDK's APIConnectionError: fixed sentence, no status, no code —
  // this is the exact shape that used to be logged as `transient` while the
  // screen said "无法归到已知类别".
  const facts = classifyModelError(Object.assign(new Error("Connection error."), { name: "APIConnectionError" }));
  assert.equal(facts.kind, "connection");
  assert.equal(facts.hasResponse, false);
  assert.equal(facts.status, 0);
  const classified = classifyError(Object.assign(new Error("Connection error."), { name: "APIConnectionError" }));
  assert.equal(classified.kind, "connection");
  assert.equal(classified.sameRequestRetries, DEFAULT_RETRY_POLICY.sameRequestRetries.transport);
});

test("classifyError walks undici AggregateError / cause chains", () => {
  const aggregate = new AggregateError(
    [Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    "socket hang up",
  );
  assert.equal(classifyModelError(aggregate).kind, "connection");
  const wrapped = Object.assign(new Error("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { code: "ENOTFOUND" }),
  });
  assert.equal(classifyModelError(wrapped).kind, "dns");
});

test("classifyError falls back to message text when no status/code is present", () => {
  const cases: Array<[string, string, number]> = [
    ["401 Unauthorized", "auth", 0],
    ["Invalid API key provided", "auth", 0],
    ["402 Insufficient Balance", "balance", 0],
    ["账户余额不足", "balance", 0],
    ["413 Request Entity Too Large", "context", 0],
    ["maximum context length exceeded", "context", 0],
    ["400 Bad Request", "content", 0],
    ["429 Too Many Requests", "rate-limited", 2],
    ["upstream returned 503", "server", 2],
    ["rate limit exceeded", "rate-limited", 2],
  ];

  for (const [message, kind, retries] of cases) {
    const classified = classifyError(new Error(message));
    assert.equal(classified.kind, kind, `"${message}" kind`);
    assert.equal(classified.sameRequestRetries, retries, `"${message}" same-request retries`);
    assert.equal(classified.retryable, retries > 0, `"${message}" retryable`);
  }
});

test("the two ledgers never share a number: 413/400 recover without a retry", () => {
  // D1: a 413 and a 400 never re-send the same request…
  for (const kind of ["context", "content"] as const) {
    assert.equal(sameRequestRetriesOf(kind), 0, `${kind}: no same-request retry`);
  }
  // …but they may continue with a CHANGED request, counted separately.
  assert.equal(shapeRecoveriesOf("context"), DEFAULT_RETRY_POLICY.shapeRecoveries.contextCompress);
  assert.equal(shapeRecoveriesOf("content"), DEFAULT_RETRY_POLICY.shapeRecoveries.strategySwitch);
  // Transport / 429 / 5xx are the only same-request retries, and they never
  // get a shape recovery.
  assert.equal(sameRequestRetriesOf("timeout"), 1);
  assert.equal(sameRequestRetriesOf("rate-limited"), 2);
  assert.equal(sameRequestRetriesOf("server"), 2);
  for (const kind of ["timeout", "rate-limited", "server", "auth", "balance", "unknown", "aborted"] as const) {
    assert.equal(shapeRecoveriesOf(kind), 0, `${kind}: no shape recovery`);
  }
});

test("classifyError never guesses a retry for something it cannot name", () => {
  const fromString = classifyError("weird provider failure");
  assert.equal(fromString.kind, "unknown");
  assert.equal(fromString.retryable, false, "D1: a true unknown is not retried");
  assert.equal(fromString.sameRequestRetries, 0);
  assert.equal(fromString.message, "weird provider failure");
});

test("retryDelayMs doubles from the base, honours retry-after and caps at 30s", () => {
  assert.equal(retryDelayMs("server", 1), 1000);
  assert.equal(retryDelayMs("server", 2), 2000);
  assert.equal(retryDelayMs("server", 9), DEFAULT_RETRY_POLICY.maxDelayMs, "a single wait never exceeds 30s");
  assert.equal(
    retryDelayMs("rate-limited", 1, { retryAfterSeconds: 12 }),
    12_000,
    "the provider's retry-after wins when it asks for longer",
  );
  assert.equal(
    retryDelayMs("rate-limited", 1, { retryAfterSeconds: 600 }),
    DEFAULT_RETRY_POLICY.maxDelayMs,
    "…but it is still capped",
  );
  // D1 covers 429 AND 5xx: a 503 with `Retry-After: 7` must wait 7s, not 1s.
  assert.equal(
    retryDelayMs("server", 1, { retryAfterSeconds: 7 }),
    7_000,
    "a 5xx Retry-After is honoured too",
  );
  assert.equal(
    retryDelayMs("server", 2, { retryAfterSeconds: 90 }),
    DEFAULT_RETRY_POLICY.maxDelayMs,
    "…and the 30s ceiling still applies to 5xx",
  );
});

test("TimeoutError is a timeout, not a user cancel (issue #79 follow-up)", () => {
  // Node/undici reject with `name: "TimeoutError"` and this exact sentence. The
  // old text scan for `aborted` swallowed it: no retry, no explanation.
  const timeoutError = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const facts = classifyModelError(timeoutError);
  assert.equal(facts.kind, "timeout");
  assert.equal(sameRequestRetriesOf(facts.kind), 1, "a timeout is retried once");
  assert.equal(classifyError(timeoutError).retryable, true);
});

test("a 5xx whose text mentions `aborted` still goes through the status branch", () => {
  const serverError = Object.assign(new Error("upstream aborted the stream"), { status: 500 });
  assert.equal(classifyModelError(serverError).kind, "server");
  assert.equal(classifyError(serverError).sameRequestRetries, 2);
  // An explicit interrupt name is still an interrupt, whatever the text says.
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  assert.equal(classifyModelError(abort).kind, "aborted");
  const abortCode = Object.assign(new Error("This operation was aborted"), { code: "ABORT_ERR" });
  assert.equal(classifyModelError(abortCode).kind, "aborted");
});
