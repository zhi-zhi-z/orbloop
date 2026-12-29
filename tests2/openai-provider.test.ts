// =============================================================================
// OpenAI provider — streaming parse & error surface, against a local stub server.
//
// Run: npx tsx tests2/openai-provider.test.ts
//
// The provider wraps the real `openai` SDK, so the only faithful way to exercise
// its SSE parsing is to speak the OpenAI wire protocol over a throwaway HTTP
// server on 127.0.0.1. No real endpoint, no real key, no real user state.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAiProvider, mapUsage, thinkingField, normalizeFinishReason } from "../src/llm/openai-provider.js";
import { classifyError } from "../src/llm/retry.js";
import type { LlmCallParams, LlmChunk } from "../src/llm/types.js";

// ---- Local OpenAI-compatible stub ------------------------------------------

interface StubServer {
  baseUrl: string;
  requests: Array<{ method?: string; url?: string; body: string }>;
  close: () => Promise<void>;
}

type StubHandler = (res: ServerResponse, body: string) => void | Promise<void>;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (raw += c));
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function startStub(handler: StubHandler): Promise<StubServer> {
  const requests: StubServer["requests"] = [];
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ method: req.method, url: req.url, body });
    try {
      await handler(res, body);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // The SDK's fetch pool keeps sockets alive; don't let close() hang on them.
        server.closeAllConnections?.();
      }),
  };
}

function makeProvider(baseUrl: string): OpenAiProvider {
  return new OpenAiProvider({
    name: "stub",
    apiKey: "sk-test-not-a-real-key",
    baseUrl,
    models: ["stub-model"],
  });
}

function callParams(extra: Partial<LlmCallParams> = {}): LlmCallParams {
  return { messages: [{ role: "user", content: "hi" }], ...extra };
}

/** One `chat.completion.chunk` payload. */
function chunk(choices: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id: "chatcmpl-stub",
    object: "chat.completion.chunk",
    created: 0,
    model: "stub-model",
    choices,
    ...extra,
  };
}

const sseHeaders = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

function sse(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function done(res: ServerResponse): void {
  res.write("data: [DONE]\n\n");
  res.end();
}

async function collect(gen: AsyncGenerator<LlmChunk>): Promise<LlmChunk[]> {
  const out: LlmChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

// ---- Tests -----------------------------------------------------------------

test("yields one text_delta per content chunk with a monotonically increasing index", async () => {
  const stub = await startStub((res, _body) => {
    res.writeHead(200, sseHeaders);
    sse(res, chunk([{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }]));
    sse(res, chunk([{ index: 0, delta: { content: "lo " }, finish_reason: null }]));
    sse(res, chunk([{ index: 0, delta: { content: "world" }, finish_reason: "stop" }]));
    done(res);
  });
  try {
    const chunks = await collect(makeProvider(stub.baseUrl).call(callParams()));

    const text = chunks.filter((c): c is Extract<LlmChunk, { type: "text_delta" }> => c.type === "text_delta");
    assert.deepEqual(text.map((c) => c.delta), ["Hel", "lo ", "world"]);
    assert.deepEqual(text.map((c) => c.index), [0, 1, 2]);
    assert.equal(text.map((c) => c.delta).join(""), "Hello world");

    // A "stop" finish with no accumulated tool calls must not fabricate one.
    assert.equal(chunks.some((c) => c.type === "tool_use_stop"), false);

    // The provider's own terminal reason is forwarded (#57): an empty reply
    // whose finish reason is "stop" must be distinguishable from "length".
    assert.deepEqual(chunks.filter((c) => c.type === "finish"), [{ type: "finish", finishReason: "stop" }]);
  } finally {
    await stub.close();
  }
});

test("finish reason is forwarded even when the reply is empty and clipped (length)", async () => {
  const stub = await startStub((res) => {
    res.writeHead(200, sseHeaders);
    // The #57 shape: no content, no tool call, completion pinned at max_tokens.
    sse(res, chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: "length" }]));
    sse(res, chunk([], { usage: { prompt_tokens: 1000, completion_tokens: 8192, total_tokens: 9192 } }));
    done(res);
  });
  try {
    const chunks = await collect(makeProvider(stub.baseUrl).call(callParams({ maxTokens: 8192 })));
    assert.deepEqual(chunks, [
      { type: "finish", finishReason: "length" },
      { type: "usage", promptTokens: 1000, completionTokens: 8192, totalTokens: 9192 },
    ]);
  } finally {
    await stub.close();
  }
});

test("buffers an SSE event split across TCP writes (cross-chunk JSON reassembly)", async () => {
  const stub = await startStub(async (res) => {
    res.writeHead(200, sseHeaders);
    const event = `data: ${JSON.stringify(
      chunk([{ index: 0, delta: { content: "split-ok" }, finish_reason: null }]),
    )}\n\n`;
    // Cut in the middle of the JSON payload so the parser has to buffer.
    const cut = Math.floor(event.length / 2);
    res.write(event.slice(0, cut));
    await new Promise((r) => setTimeout(r, 20));
    res.write(event.slice(cut));
    done(res);
  });
  try {
    const chunks = await collect(makeProvider(stub.baseUrl).call(callParams()));
    const text = chunks.filter((c) => c.type === "text_delta");
    assert.equal(text.length, 1);
    assert.equal((text[0] as Extract<LlmChunk, { type: "text_delta" }>).delta, "split-ok");
  } finally {
    await stub.close();
  }
});

test("accumulates tool-call arguments spread over chunks, then emits one stop with parsed args", async () => {
  const stub = await startStub((res, body) => {
    res.writeHead(200, sseHeaders);
    // First fragment carries id + name. Later fragments only carry argument text.
    sse(res, chunk([
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: "call_abc", type: "function", function: { name: "get_weather", arguments: "" } },
          ],
        },
        finish_reason: null,
      },
    ]));
    sse(res, chunk([
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }, finish_reason: null },
    ]));
    sse(res, chunk([
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris",' } }] }, finish_reason: null },
    ]));
    sse(res, chunk([
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"unit":"c"}' } }] }, finish_reason: null },
    ]));
    sse(res, chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
    sse(res, chunk([], { usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } }));
    done(res);

    // Sanity-check what the provider actually sent upstream.
    const sent = JSON.parse(body) as Record<string, unknown>;
    assert.equal(sent["model"], "stub-model");
    assert.equal(sent["stream"], true);
    assert.deepEqual(sent["stream_options"], { include_usage: true });
  });
  try {
    const chunks = await collect(makeProvider(stub.baseUrl).call(callParams()));

    const starts = chunks.filter((c) => c.type === "tool_use_start");
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0], { type: "tool_use_start", id: "call_abc", name: "get_weather", index: 0 });

    const deltas = chunks.filter((c) => c.type === "tool_use_delta") as Array<{ id: string; delta: string }>;
    assert.deepEqual(deltas.map((d) => d.delta), ['{"city":', '"Paris",', '"unit":"c"}']);
    assert.deepEqual(deltas.map((d) => d.id), ["call_abc", "call_abc", "call_abc"]);

    const stops = chunks.filter((c) => c.type === "tool_use_stop") as Array<{
      id: string;
      name: string;
      rawArgs: string;
      parsedArgs?: Record<string, unknown>;
    }>;
    assert.equal(stops.length, 1, "exactly one finalized tool call");
    assert.equal(stops[0].id, "call_abc");
    assert.equal(stops[0].name, "get_weather");
    assert.equal(stops[0].rawArgs, '{"city":"Paris","unit":"c"}');
    assert.deepEqual(stops[0].parsedArgs, { city: "Paris", unit: "c" });

    const usage = chunks.filter((c) => c.type === "usage");
    assert.deepEqual(usage, [
      { type: "usage", promptTokens: 12, completionTokens: 7, totalTokens: 19 },
    ]);
  } finally {
    await stub.close();
  }
});

test("tracks parallel tool calls by their index", async () => {
  const stub = await startStub((res) => {
    res.writeHead(200, sseHeaders);
    sse(res, chunk([
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: "call_a", type: "function", function: { name: "first", arguments: '{"x":1}' } },
            { index: 1, id: "call_b", type: "function", function: { name: "second", arguments: '{"y":2}' } },
          ],
        },
        finish_reason: null,
      },
    ]));
    sse(res, chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
    done(res);
  });
  try {
    const chunks = await collect(makeProvider(stub.baseUrl).call(callParams()));

    const starts = chunks.filter((c) => c.type === "tool_use_start") as Array<{ id: string; name: string; index: number }>;
    assert.deepEqual(
      starts.map((s) => [s.id, s.name, s.index]),
      [["call_a", "first", 0], ["call_b", "second", 1]],
    );

    const stops = chunks.filter((c) => c.type === "tool_use_stop") as Array<{
      id: string;
      parsedArgs?: Record<string, unknown>;
    }>;
    assert.deepEqual(
      stops.map((s) => [s.id, s.parsedArgs]),
      [["call_a", { x: 1 }], ["call_b", { y: 2 }]],
    );
  } finally {
    await stub.close();
  }
});

test("surfaces API failures from the SDK and classifies them as fatal auth errors", async () => {
  const stub = await startStub((res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: { message: "invalid api key", type: "authentication_error", code: "invalid_api_key" },
    }));
  });
  try {
    const provider = makeProvider(stub.baseUrl);
    let captured: any;
    await assert.rejects(
      (async () => {
        for await (const _c of provider.call(callParams())) {
          // Should never yield: the request fails before the stream opens.
        }
      })(),
      (err: unknown) => {
        captured = err;
        return true;
      },
    );

    assert.equal(captured?.status, 401);
    const classified = classifyError(captured);
    assert.equal(classified.kind, "auth");
    assert.equal(classified.retryable, false);
    assert.equal(classified.statusCode, 401);
    // 401 is not retried by the SDK either, so exactly one request was made.
    assert.equal(stub.requests.length, 1);
  } finally {
    await stub.close();
  }
});

test("usage: DeepSeek prompt_cache_hit_tokens / prompt_cache_miss_tokens are preserved", () => {
  const u = mapUsage({
    prompt_tokens: 1000,
    completion_tokens: 50,
    total_tokens: 1050,
    prompt_cache_hit_tokens: 800,
    prompt_cache_miss_tokens: 200,
  });
  assert.equal(u.promptTokens, 1000);
  assert.equal(u.cacheHitTokens, 800);
  assert.equal(u.cacheMissTokens, 200);
});

test("usage: OpenAI prompt_tokens_details.cached_tokens is normalized and miss is derived", () => {
  const u = mapUsage({
    prompt_tokens: 1000,
    completion_tokens: 50,
    total_tokens: 1050,
    prompt_tokens_details: { cached_tokens: 640 },
  });
  assert.equal(u.cacheHitTokens, 640);
  assert.equal(u.cacheMissTokens, 360);
});

test("usage: providers without cache data keep the fields absent", () => {
  const u = mapUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  assert.equal(u.cacheHitTokens, undefined);
  assert.equal(u.cacheMissTokens, undefined);
});

test("normalizeFinishReason: known reasons pass through, everything else is 'error'", () => {
  assert.equal(normalizeFinishReason("stop"), "stop");
  assert.equal(normalizeFinishReason("tool_calls"), "tool_calls");
  assert.equal(normalizeFinishReason("function_call"), "tool_calls");
  assert.equal(normalizeFinishReason("length"), "length");
  assert.equal(normalizeFinishReason("content_filter"), "error");
  assert.equal(normalizeFinishReason(undefined), "error");
});

test("thinking: explicit disabled is honored even without tools", () => {
  assert.deepEqual(thinkingField("disabled", false), { type: "disabled" });
  assert.deepEqual(thinkingField("disabled", true), { type: "disabled" });
});

test("thinking: explicit enabled is honored", () => {
  assert.deepEqual(thinkingField("enabled", false), { type: "enabled" });
});

test("thinking: auto preserves the legacy tools rule", () => {
  assert.deepEqual(thinkingField("auto", true), { type: "disabled" });
  assert.equal(thinkingField("auto", false), undefined);
  assert.equal(thinkingField(undefined, false), undefined);
  assert.deepEqual(thinkingField(undefined, true), { type: "disabled" });
});
