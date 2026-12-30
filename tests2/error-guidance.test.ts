// =============================================================================
// Error translation: every upstream failure is explained as
//   what you see (one unlabeled line) → 原因 (why) → 下一步 (a command)
// and the ORIGINAL error text is kept on an indented `原文：` line.
//
// Reverse-verification contract: the raw-message assertion, the "one block per
// failure streak" assertion and the "screen kind === log code" assertion all
// fail if the translation is removed, if the raw text loses its label (issue
// #85), or if the screen and the transcript start deciding kinds separately
// again (issue #79).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import { explainModelError, modelEndpointContext, oneLineRaw } from "../src/llm/error-guidance.js";
import { classifyModelError } from "../src/llm/error-classify.js";
import { recoverFromModelError } from "../src/runtime/model-recovery.js";
import { displayWidth } from "../src/util/text-width.js";

const MAX_COLUMNS = 80;
const CTX = { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };

function httpError(status: number, message: string, headers?: Record<string, string>): Error {
  return Object.assign(new Error(message), headers ? { status, headers } : { status });
}

function netError(message: string, code: string): Error {
  return Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error(message), { code }) });
}

/**
 * Every block: what you see → cause → next step → (optional command) → raw.
 * `command` is only expected when the user really has to reconfigure something;
 * a "run orbloop again" line is exactly what issue #85 removed.
 */
function assertStructure(lines: string[], label: string, opts: { command?: boolean } = {}): void {
  assert.ok(lines.length >= 4, `${label}: needs phenomenon/cause/next/raw`);
  assert.match(lines[1], /^  · 原因：/, `${label}: second line states the cause`);
  assert.equal(lines[0].startsWith("  · "), false, `${label}: the first line is not a labelled field`);
  assert.doesNotMatch(lines[0], /现象：/, `${label}: the first line says it plainly, no label`);
  assert.ok(lines.some((l) => l.startsWith("  · 下一步：")), `${label}: a next step is given`);
  assert.equal(
    lines.filter((l) => /^  → \S/.test(l)).length,
    opts.command ? 1 : 0,
    `${label}: ${opts.command ? "a copy-pasteable command" : "no command (nothing to re-run)"}`,
  );
  const raw = lines[lines.length - 1];
  assert.match(raw, /^ {4}原文：/, `${label}: the raw error stays on an indented, labelled line`);
  assert.deepEqual(
    lines.filter((l) => displayWidth(l) > MAX_COLUMNS),
    [],
    `${label}: every line must be ≤ ${MAX_COLUMNS} columns`,
  );
}

/** The raw original with its label stripped. */
function rawOf(lines: string[]): string {
  return lines[lines.length - 1].replace(/^ {4}原文：/, "");
}

/** The single `下一步` line of a block. */
function stepOf(lines: string[]): string {
  const steps = lines.filter((l) => l.startsWith("  · 下一步："));
  assert.equal(steps.length, 1, `exactly one next step, got ${steps.length}`);
  return steps[0];
}

test("402 insufficient balance: translated, marked fatal, raw text preserved", () => {
  const raw = "402 Insufficient Balance";
  const g = explainModelError(httpError(402, raw), CTX);
  assert.equal(g.kind, "balance");
  assert.equal(g.fatal, true, "402 is still not retried");
  assertStructure(g.lines, "402");
  assert.match(g.lines.join("\n"), /余额不足/);
  assert.equal(rawOf(g.lines), raw, "the provider's own message is not swallowed");
});

test("404 model-not-found names the configured base URL and model", () => {
  const g = explainModelError(httpError(404, "model not found"), CTX);
  assert.equal(g.kind, "model-not-found");
  assertStructure(g.lines, "404", { command: true });
  const text = g.lines.join("\n");
  assert.ok(text.includes(CTX.baseUrl), `must print the base URL, got:\n${text}`);
  assert.ok(text.includes(CTX.model), `must print the model name, got:\n${text}`);
  assert.match(text, /base URL/, "the term is explained where it is used");
});

test("429 rate limit copies the provider's retry-after seconds into cause AND step", () => {
  const g = explainModelError(httpError(429, "rate limit", { "retry-after": "12" }), CTX);
  assert.equal(g.kind, "rate-limited");
  assert.equal(g.retryAfterSeconds, 12);
  assertStructure(g.lines, "429");
  assert.match(g.lines[1], /12 秒/, "the provider's number is quoted verbatim");
  // Three-part structure: the wait AND what to do after it.
  const step = stepOf(g.lines);
  assert.match(step, /12 秒/, "the step says how long to wait");
  assert.match(step, /再发一次/, "the step says what to do once the wait is over");
  // Without a retry-after header the same three parts still exist.
  const noHeader = explainModelError(httpError(429, "rate limit"), CTX);
  assertStructure(noHeader.lines, "429 without retry-after");
  assert.match(stepOf(noHeader.lines), /等几十秒再发一次/);
});

test("DNS failure, connection refused, timeout and a dropped connection are four explanations", () => {
  const dns = explainModelError(netError("getaddrinfo ENOTFOUND api.example.com", "ENOTFOUND"), CTX);
  const refused = explainModelError(netError("connect ECONNREFUSED 127.0.0.1:8080", "ECONNREFUSED"), CTX);
  const timeout = explainModelError(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), CTX);
  const dropped = explainModelError(Object.assign(new Error("Connection error."), { name: "APIConnectionError" }), CTX);

  assert.equal(dns.kind, "dns");
  assert.equal(refused.kind, "refused");
  assert.equal(timeout.kind, "timeout");
  assert.equal(dropped.kind, "connection");
  const phenomena = [dns, refused, timeout, dropped].map((g) => g.lines[0]);
  assert.equal(new Set(phenomena).size, 4, "the four causes must not share one sentence");
  assert.match(dns.lines[0], /域名解析/);
  assert.match(refused.lines[0], /连接被拒绝/);
  assert.match(timeout.lines[0], /超时/);
  assert.match(dropped.lines[0], /连接/);
  // Different causes need different actions, not one shared "check your config".
  const actions = [dns, refused, timeout, dropped].map((g) => stepOf(g.lines));
  assert.equal(new Set(actions).size, 4, "each network failure gets its own next step");
  // DNS: check the network first; proxy is called out separately.
  assert.match(actions[0], /上网/);
  assert.ok(dns.lines.includes("  · 如果用了代理：先关掉再试一次"), "the proxy case keeps the user's 如果…：… form");
  // Refused: address/port, then the network-policy case — no "the port is shut".
  assert.match(actions[1], /地址和端口/);
  assert.doesNotMatch(refused.lines.join("\n"), /端口没开/, "a refusal is not proof that the port is closed");
  assert.ok(
    refused.lines.includes("  · 如果地址和端口都对：那么换手机热点，或先关掉代理再试一次"),
    "the network-policy case keeps the user's 如果…：那么… form",
  );
  // Every connection-family block that has no other lead must print the endpoint
  // and a self-check the user can actually perform (issue #80).
  for (const g of [dns, refused, timeout, dropped]) {
    assertStructure(g.lines, g.kind, { command: g.kind === "dns" || g.kind === "refused" });
    assert.ok(g.lines.join("\n").includes(CTX.baseUrl), `${g.kind}: must print the endpoint it tried`);
  }
  assert.match(dropped.lines.join("\n"), /自检 1/, "a bare `Connection error.` now comes with a check to run");
  assert.match(dropped.lines.join("\n"), /不读系统代理/, "proxy support is a known gap: say so, do not imply it works");
});

test("a non-JSON reply points at the OpenAI-compatible endpoint", () => {
  const g = explainModelError(new SyntaxError("Unexpected token '<', \"<!doctype\" is not valid JSON"), CTX);
  assert.equal(g.kind, "invalid-json");
  assertStructure(g.lines, "invalid-json", { command: true });
  assert.match(g.lines.join("\n"), /OpenAI 兼容/);
  assert.match(g.lines.join("\n"), /\/v1/);
});

test("auth failure keeps its reconfiguration command", () => {
  const auth = explainModelError(httpError(401, "invalid api key"), CTX);
  assert.equal(auth.kind, "auth");
  assert.equal(auth.fatal, true);
  assertStructure(auth.lines, "401", { command: true });
  assert.ok(auth.lines.includes("  → /switch"));
});

test("unknown errors: no dead `→ orbloop`, a labelled raw line, a real next step", () => {
  const unknown = explainModelError(Object.assign(new Error("boom"), {}), CTX);
  assert.equal(unknown.kind, "unknown");
  assertStructure(unknown.lines, "unknown");
  assert.equal(rawOf(unknown.lines), "boom");
  // Issue #85: the block used to end with `→ orbloop` glued to the raw text, so
  // it read as the fake error message `orbloop: Connection error.`
  assert.deepEqual(unknown.lines.filter((l) => l.includes("orbloop")), [], "no re-run-the-program line");
  assert.doesNotMatch(stepOf(unknown.lines), /重新运行/, "re-running the same failing call is not a next step");
  assert.match(stepOf(unknown.lines), /自检/, "the next step is something the user can actually do");
  assert.ok(unknown.lines.join("\n").includes(CTX.baseUrl), "the endpoint is printed even when unclassified (#80)");
});

test("screen kind and transcript code come from the same verdict (issue #79)", () => {
  const cases: Array<[string, unknown]> = [
    ["Connection error.", Object.assign(new Error("Connection error."), { name: "APIConnectionError" })],
    ["socket hang up", new AggregateError([Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })], "socket hang up")],
    ["dns", netError("getaddrinfo ENOTFOUND api.example.com", "ENOTFOUND")],
    ["timeout", Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })],
    ["401", httpError(401, "unauthorized")],
    ["402", httpError(402, "insufficient balance")],
    ["404", httpError(404, "model not found")],
    ["429", httpError(429, "slow down")],
    ["500", httpError(500, "boom")],
    ["413", httpError(413, "too large")],
  ];
  for (const [label, error] of cases) {
    const facts = classifyModelError(error);
    const guidance = explainModelError(error, CTX);
    assert.equal(guidance.kind, facts.kind, `${label}: the screen must render the logged code`);
    assert.notEqual(facts.kind, "unknown", `${label}: a known failure must not fall back to unknown`);
  }
});

test("very long raw errors are cut on display width, never on code units", () => {
  const g = explainModelError(new Error("错".repeat(200)), CTX);
  const raw = g.lines[g.lines.length - 1];
  assert.ok(displayWidth(raw) <= MAX_COLUMNS, `raw line must fit: ${displayWidth(raw)}`);
  assert.ok(raw.endsWith("…"), "truncation is visible");
  assert.equal(oneLineRaw(new Error("a\nb\tc")), "a b c", "multi-line raw errors collapse to one line");
});

test("modelEndpointContext reads the provider entry, else the legacy model config", () => {
  const fromProviders = modelEndpointContext(
    { providers: [{ name: "deepseek", baseUrl: "https://api.deepseek.com", models: ["deepseek-chat"] }], model: { apiEndpoint: "https://legacy", model: "legacy-model" } },
    "deepseek",
    undefined,
  );
  assert.deepEqual(fromProviders, { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" });
  const legacy = modelEndpointContext({ providers: [], model: { apiEndpoint: "https://legacy", model: "legacy-model" } }, undefined, "resolved");
  assert.deepEqual(legacy, { baseUrl: "https://legacy", model: "resolved" });
});

// ---- integration with the recovery loop -------------------------------------

function recoveryHarness(error: unknown) {
  const logs: string[] = [];
  const chats: string[] = [];
  const sleeps: number[] = [];
  const input: any = {
    error,
    sameRequestRetries: 0,
    shapeRecoveries: 0,
    failedStrategies: [] as string[],
    turnCheckpoint: [] as any[],
    messages: [] as any[],
    colors: { r: "", y: "", g: "", D: "" },
    log: (l: string) => logs.push(l),
    logEvent: () => {},
    errToChat: (t: string) => chats.push(t),
    telemetry: { recordError: () => {} },
    memoryStorage: null,
    sessionId: "sess-1",
    modelContext: CTX,
    pushRecoveryMessage: () => {},
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
  return { input, logs, chats, sleeps };
}

test("recovery prints the translated block once and keeps the raw error", async () => {
  const { input, logs, chats } = recoveryHarness(httpError(402, "402 Insufficient Balance"));
  const r = await recoverFromModelError(input);
  assert.equal(r.action, "break", "402 is not retried");
  const text = logs.join("\n");
  assert.match(text, /  ✕ 余额不足/, "the failure is explained, not just echoed");
  assert.match(text, /原文：402 Insufficient Balance/, "the raw error stays for debugging");
  assert.ok(chats[0].includes("余额不足"), chats[0]);
});

test("a retried failure is explained once, then only progress lines", async () => {
  const { input, logs, sleeps } = recoveryHarness(httpError(503, "upstream unavailable"));
  const first = await recoverFromModelError(input);
  assert.equal(first.action, "continue");
  input.sameRequestRetries = first.sameRequestRetries;
  const second = await recoverFromModelError(input);
  assert.equal(second.action, "continue");
  input.sameRequestRetries = second.sameRequestRetries;
  const third = await recoverFromModelError(input);
  assert.equal(third.action, "break", "D1: a 5xx gets 2 retries, then the turn stops");

  // The explanation block carries exactly one 原因 line; a retry streak must not
  // re-print it (the closing `✕ N 次重试都失败` line is not an explanation).
  const explanations = logs.filter((l) => l.startsWith("  · 原因："));
  assert.equal(explanations.length, 1, `the same hint must not be repeated (got ${explanations.length})`);
  assert.deepEqual(sleeps, [1000, 2000], "backoff 1s → 2s, within the D1 ceiling");
  const rawLines = logs.filter((l) => l.startsWith("    原文：upstream unavailable"));
  assert.equal(rawLines.length, 1, "the raw error is printed with the block, not on every retry");
  assert.equal(logs.filter((l) => l.includes("次重试都失败")).length, 1);
  assert.match(logs.join("\n"), /✕ 2 次重试都失败/, "the closing count matches the n/N denominator");
});
