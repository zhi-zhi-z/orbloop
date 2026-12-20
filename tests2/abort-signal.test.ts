// =============================================================================
// LLM abort propagation:
//   - OpenAiProvider passes params.signal to the SDK request options;
//   - an aborted SDK stream rejects with an abort error (no retry);
//   - queryLoop breaks cleanly on Ctrl+C (`interruptLLM` seam) instead of
//     retrying/continuing;
//   - a real local HTTP stream is actually cancelled by the SDK signal.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAiProvider } from "../src/llm/openai-provider.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-abort-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

function abortErr() {
  return Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
}

test("OpenAiProvider forwards params.signal as SDK request options and yields stream chunks", async () => {
  let seenOpts: any;
  const client = {
    chat: {
      completions: {
        create: async (_body: any, opts: any) => {
          seenOpts = opts;
          return (async function* () {
            yield { choices: [{ delta: { content: "hel" } }] };
            yield { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] };
          })();
        },
      },
    },
  };
  const provider = new OpenAiProvider({ name: "fake", apiKey: "k", baseUrl: "http://x", models: ["m"], client });
  const ac = new AbortController();
  let text = "";
  for await (const c of provider.call({
    messages: [{ role: "user", content: "hi" }],
    systemPrompt: "",
    temperature: 0.2,
    maxTokens: 16,
    signal: ac.signal,
  })) {
    if (c.type === "text_delta") text += (c as any).delta;
  }
  assert.equal(seenOpts?.signal, ac.signal, "signal must reach the SDK request options");
  assert.equal(text, "hello");
});

test("aborting during an SDK stream rejects with an abort error and is not retried", async () => {
  let createCalls = 0;
  const client = {
    chat: {
      completions: {
        create: async (_body: any, opts: any) => {
          createCalls++;
          return (async function* () {
            await new Promise((_res, rej) => {
              if (opts.signal?.aborted) { rej(abortErr()); return; }
              opts.signal?.addEventListener("abort", () => rej(abortErr()), { once: true });
            });
          })();
        },
      },
    },
  };
  const provider = new OpenAiProvider({ name: "fake", apiKey: "k", baseUrl: "http://x", models: ["m"], client });
  const ac = new AbortController();
  const run = (async () => {
    for await (const _ of provider.call({
      messages: [{ role: "user", content: "hi" }],
      systemPrompt: "",
      signal: ac.signal,
    })) { /* wait for abort */ }
  })();
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(run, /aborted/i);
  assert.equal(createCalls, 1, "one request only — abort must not trigger a retry");
});

test("queryLoop breaks on Ctrl+C abort instead of hanging or continuing", async () => {
  let calls = 0;
  let sawSignal: AbortSignal | undefined;
  let startedResolve!: () => void;
  const started = new Promise<void>((r) => { startedResolve = r; });
  const provider = {
    call: (params: any) => {
      calls++;
      sawSignal = params.signal;
      return (async function* () {
        yield { type: "text_delta", delta: "partial" };
        startedResolve();
        await new Promise((_res, rej) => {
          if (params.signal?.aborted) { rej(abortErr()); return; }
          params.signal?.addEventListener("abort", () => rej(abortErr()), { once: true });
        });
      })();
    },
  };
  seam.resetHistory();
  seam.setSessionId("abort-loop-session");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setDeps({
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });

  const pending = seam.queryLoop("do something");
  await started;
  seam.interruptLLM();
  const outcome = await Promise.race([
    pending.then((out: string) => ({ ok: true, out }), (e: any) => ({ ok: false, e })),
    new Promise((r) => setTimeout(() => r({ ok: false, e: new Error("queryLoop did not abort in time") }), 3000)),
  ]) as any;
  assert.equal(outcome.ok, true, `queryLoop should resolve after abort, got: ${outcome.e?.message}`);
  assert.equal(calls, 1, "aborted turn must not be retried");
  assert.equal(sawSignal?.aborted, true, "the provider received an aborted signal");
});

test("queryLoop breaks even when the aborted stream ends cleanly instead of throwing", async () => {
  let calls = 0;
  let sawSignal: AbortSignal | undefined;
  let startedResolve!: () => void;
  const started = new Promise<void>((r) => { startedResolve = r; });
  const provider = {
    call: (params: any) => {
      calls++;
      sawSignal = params.signal;
      return (async function* () {
        yield { type: "text_delta", delta: "partial" };
        startedResolve();
        await new Promise<void>((res) => {
          if (params.signal?.aborted) { res(); return; }
          params.signal?.addEventListener("abort", () => res(), { once: true });
        });
      })();
    },
  };
  seam.resetHistory();
  seam.setSessionId("abort-loop-clean-session");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setDeps({
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
  const pending = seam.queryLoop("do something");
  await started;
  seam.interruptLLM();
  const outcome = await Promise.race([
    pending.then((out: string) => ({ ok: true, out }), (e: any) => ({ ok: false, e })),
    new Promise((r) => setTimeout(() => r({ ok: false, e: new Error("queryLoop did not stop in time") }), 3000)),
  ]) as any;
  assert.equal(outcome.ok, true, `queryLoop should resolve after clean abort, got: ${outcome.e?.message}`);
  assert.equal(calls, 1, "cleanly-ended aborted stream must not be retried");
  assert.equal(sawSignal?.aborted, true);
});

test("real OpenAI SDK stream is cancelled by the signal (local SSE server)", async () => {
  let requests = 0;
  let notifyRequest: (() => void) | null = null;
  const requestSeen = new Promise<void>((resolve) => { notifyRequest = resolve; });
  const sockets = new Set<any>();
  const server = createServer((_req, res) => {
    requests++;
    notifyRequest?.();
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(": connected\n\n");
    // Intentionally never send an SSE data event / never end.
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  try {
    const provider = new OpenAiProvider({
      name: "local",
      apiKey: "test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: ["m"],
    });
    const ac = new AbortController();
    let settled = false;
    let rejected: any = null;
    const run = (async () => {
      try {
        for await (const _ of provider.call({
          messages: [{ role: "user", content: "hi" }],
          systemPrompt: "",
          signal: ac.signal,
        })) { /* wait */ }
      } catch (e) {
        rejected = e;
        throw e;
      } finally {
        settled = true;
      }
    })();
    run.catch(() => {});
    // Deterministic synchronization: wait until the SDK request actually
    // reaches the local SSE server before aborting. A fixed sleep raced with
    // CI scheduling and could abort before the request was sent (requests=0).
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      requestSeen,
      new Promise<never>((_, reject) => {
        requestTimer = setTimeout(() => reject(new Error("local SSE server did not receive the request in time")), 3000);
      }),
    ]);
    if (requestTimer) clearTimeout(requestTimer);
    assert.equal(requests, 1, "local SSE request must reach the server before abort");
    assert.equal(settled, false, "SDK stream should still be open before abort");
    ac.abort();
    const result = await Promise.race([
      run.then(() => ({ ok: true as const }), (e: any) => ({ ok: false as const, e })),
      new Promise((r) => setTimeout(() => r({ ok: false as const, e: new Error("SDK abort timeout") }), 3000)),
    ]) as any;
    assert.equal(settled, true, "SDK stream must settle promptly after abort");
    if (!result.ok) {
      assert.match(String(result.e?.name ?? "") + " " + String(result.e?.message ?? ""), /abort/i);
    } else {
      // Some SDK versions end the stream cleanly on abort; either way the request
      // was cancelled before any data and queryLoop has a post-loop abort check.
      assert.equal(rejected, null);
    }
    assert.equal(requests, 1, "SDK must not retry an aborted request");
  } finally {
    for (const s of sockets) { try { s.destroy(); } catch {} }
    await new Promise<void>((r) => server.close(() => r()));
  }
});
