// =============================================================================
// queryLoop integration tests — drive the REAL ReAct loop via the test seam.
// Run: npx tsx tests/loop.test.ts
//
// The seam is activated by ORBLOOP_TEST=1 (set below BEFORE the dynamic
// import of repl.ts). It skips boot and exposes queryLoop + dep injection.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// L5 archives originals under the data home — keep tests off the real profile.
process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-loop-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

// ---- helpers ----------------------------------------------------------------

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };

const echoRegistry = {
  listAll: () => [
    { fqn: "orbloop:echo", source: "builtin", defaultVisibility: "Coordinator", parameters: [], description: "echo", dangerous: false },
  ],
  resolve: (fqn: string) => (fqn === "orbloop:echo" ? { fqn, dangerous: false } : undefined),
};

const emptyRegistry = {
  listAll: () => [],
  resolve: () => undefined,
};

/** A tool whose output keeps its own, larger cap (skill bodies: 30,000 chars).
 *  Ordinary tool results are bounded at ingest by the per-result token budget
 *  (tools/output.ts), so a skill page is what L1 still has to deal with. */
const skillRegistry = {
  listAll: () => [
    { fqn: "orbloop:load_skill", source: "builtin", defaultVisibility: "Coordinator", parameters: [], description: "load", dangerous: false },
  ],
  resolve: (fqn: string) => (fqn === "orbloop:load_skill" ? { fqn, dangerous: false } : undefined),
};

/** Provider factory: each `call` invocation yields from scripts[i] (last one repeats). */
function scriptedProvider(scripts: Array<(messages: any[]) => AsyncGenerator<any>>) {
  let calls = 0;
  return {
    call: (params: any) => {
      const i = Math.min(calls++, scripts.length - 1);
      return scripts[i](params.messages);
    },
  };
}

/** Same as scriptedProvider, but recognises the L5 summarizer prompt (which is
 *  issued without a systemPrompt) so compression never consumes a scripted
 *  main-turn reply. */
function summaryAwareProvider(scripts: Array<(messages: any[]) => AsyncGenerator<any>>) {
  let calls = 0;
  return {
    call: (params: any) => {
      const first = params?.messages?.[0]?.content;
      if (
        !params?.systemPrompt &&
        typeof first === "string" &&
        first.includes("Condense the following conversation")
      ) {
        return (async function* () {
          yield { type: "text_delta", delta: "SUMMARY" };
        })();
      }
      const i = Math.min(calls++, scripts.length - 1);
      return scripts[i](params.messages);
    },
  };
}

// ---- tests ------------------------------------------------------------------

test("queryLoop: hard-stops after 5 consecutive identical tool+args calls", async () => {
  seam.resetHistory();
  seam.setCtxWin(10_000_000); // keep compression out of this test
  let calls = 0;
  seam.setDeps({
    provider: {
      call: () => {
        calls++;
        return (async function* () {
          yield { type: "text_delta", delta: "again " };
          yield { type: "tool_use_start", name: "orbloop_echo", id: "tc-same" };
          yield { type: "tool_use_stop", id: "tc-same", name: "orbloop_echo", parsedArgs: { same: true } };
        })();
      },
    },
    toolRegistry: echoRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "ok" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("loop forever");
  assert.strictEqual(calls, 5, `must stop after 5 identical calls (got ${calls})`);
  assert.ok(out.includes("again"));
});

test("queryLoop: L1 fires on a really large tool result at the pre-call gate", async () => {
  seam.resetHistory();
  seam.setCtxWin(1000); // force the pre-call gate on every turn
  seam.setDeps({
    provider: summaryAwareProvider([
      async function* () {
        yield { type: "tool_use_start", name: "orbloop_load_skill", id: "t1" };
        yield { type: "tool_use_stop", id: "t1", name: "orbloop_load_skill", parsedArgs: {} };
      },
      async function* () {
        yield { type: "text_delta", delta: "done" };
      },
    ]),
    toolRegistry: skillRegistry,
    // 20k = one load_skill page, the only result that still exceeds L1's gate.
    toolExecutor: { execute: async () => ({ success: true, output: "x".repeat(20_000) }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("go");
  const events = seam.lastCompressionEvents();
  assert.ok(events.some((e: any) => e.layer === "L1"), `expected L1, got ${JSON.stringify(events)}`);
  assert.ok(
    events.some((e: any) => e.layer === "L1" && /truncated/.test(e.detail)),
    "L1 detail must report the truncation",
  );
  assert.ok(out.includes("done"));
});

test("queryLoop: L3 and L5 fire online on low-relevance history", async () => {
  seam.resetHistory();
  seam.setCtxWin(1000); // force the pre-call gate, all layers eligible
  seam.history().push(
    { role: "user", content: "q0" },
    { role: "assistant", content: "a0", toolCalls: [{ id: "t0", type: "function", function: { name: "orbloop_echo", arguments: "{}" } }] },
    { role: "tool", content: "今天天气不错，出门记得带伞。" + "y".repeat(300), toolCallId: "t0", toolName: "orbloop:echo" },
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
  );
  seam.setDeps({
    provider: summaryAwareProvider([
      async function* () {
        yield { type: "text_delta", delta: "完成" };
      },
    ]),
    toolRegistry: echoRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("检查数据库配置");
  const events = seam.lastCompressionEvents();
  assert.ok(events.some((e: any) => e.layer === "L3"), `expected L3, got ${JSON.stringify(events)}`);
  assert.ok(events.some((e: any) => e.layer === "L5"), `expected L5, got ${JSON.stringify(events)}`);
  assert.ok(out.includes("完成"));
});

test("queryLoop: returns final text when no tools are called", async () => {
  seam.resetHistory();
  seam.setDeps({
    provider: scriptedProvider([
      async function* () {
        yield { type: "text_delta", delta: "hello from the model" };
      },
    ]),
    toolRegistry: emptyRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("say hi");
  assert.ok(out.includes("hello from the model"), `got: ${out}`);
  // conversation history was persisted
  const hist = seam.history();
  assert.ok(hist.some((m: any) => m.role === "assistant" && (m.content || "").includes("hello")), "assistant turn saved");
});

test("queryLoop: executes tool calls and feeds results back", async () => {
  seam.resetHistory();
  const executed: any[] = [];
  seam.setDeps({
    provider: scriptedProvider([
      async function* () {
        yield { type: "text_delta", delta: "running the tool" };
        yield { type: "tool_use_start", name: "orbloop_echo", id: "tc1" };
        yield { type: "tool_use_stop", id: "tc1", name: "orbloop_echo", parsedArgs: { x: 42 } };
      },
      async function* () {
        yield { type: "text_delta", delta: "all done" };
      },
    ]),
    toolRegistry: echoRegistry,
    toolExecutor: {
      execute: async (fqn: string, args: any) => {
        executed.push({ fqn, args });
        return { success: true, output: `echoed:${args.x}` };
      },
    },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("run it");
  assert.strictEqual(executed.length, 1, "one tool executed");
  assert.deepStrictEqual(executed[0], { fqn: "orbloop:echo", args: { x: 42 } });
  assert.ok(out.includes("running the tool") && out.includes("all done"), `got: ${out}`);
});

test("queryLoop: compacts old tool output when ctxUsage crosses 0.8", async () => {
  seam.resetHistory();
  const hist = seam.history();
  // 4 user/assistant/tool triplets = 12 messages; make triplet #1's tool result huge.
  // After adding the user input (13 messages), the loop's compactable range is
  // i in [1, length-4), and i=4 is "old" (i < length-8) → truncated to ~200 chars.
  for (let g = 0; g < 4; g++) {
    hist.push({ role: "user", content: `q${g}` });
    hist.push({ role: "assistant", content: `a${g}`, toolCalls: [{ id: `t${g}`, type: "function", function: { name: "orbloop_echo", arguments: "{}" } }] });
    hist.push({ role: "tool", content: g === 1 ? "x".repeat(2000) : `r${g}`, toolCallId: `t${g}` });
  }

  seam.setDeps({
    provider: scriptedProvider([
      async function* () {
        // ctxWin = max(8192*2, 32000) = 32000 → 30000/32000 = 0.94 > 0.8
        yield { type: "usage", totalTokens: 30000 };
        yield { type: "tool_use_start", name: "orbloop_echo", id: "tc1" };
        yield { type: "tool_use_stop", id: "tc1", name: "orbloop_echo", parsedArgs: {} };
      },
      async function* () {
        yield { type: "text_delta", delta: "compacted and done" };
      },
    ]),
    toolRegistry: echoRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "ok" }) },
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("go");
  const toolMsgs = seam.history().filter((m: any) => m.role === "tool");
  assert.ok(toolMsgs.length >= 1, "tool messages retained");
  assert.ok(
    toolMsgs.some((m: any) => (m.content as string).length < 1000),
    "huge tool output truncated below 1000 chars",
  );
});

test("queryLoop: classifies a 400 error, rolls back, and retries", async () => {
  seam.resetHistory();
  let calls = 0;
  seam.setDeps({
    provider: {
      call: async function* () {
        calls++;
        if (calls === 1) throw new Error("400 Bad Request: message format");
        yield { type: "text_delta", delta: "recovered after rollback" };
      },
    },
    toolRegistry: emptyRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("do it");
  assert.strictEqual(calls, 2, "retried once after the 400");
  assert.ok(out.includes("recovered"), `got: ${out}`);
});

test("queryLoop: a rejected 400 gets one strategy switch, then stops and remembers a concrete fact", async () => {
  seam.resetHistory();
  let calls = 0;
  const written: any[] = [];
  seam.setDeps({
    provider: {
      call: async function* () {
        calls++;
        throw new Error("400 Bad Request: content filter violation");
      },
    },
    toolRegistry: emptyRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: (m: any) => { written.push(m); }, flushToDisk: () => {} },
  });

  const out = await seam.queryLoop("do it");
  // D1: a 400 is never re-sent unchanged — one prompt-shape switch, then stop.
  assert.strictEqual(calls, 2, `one strategy switch, then stop (calls=${calls})`);
  // #81: what is remembered is the concrete failure, never `Avoid: <class>`.
  assert.ok(written.length >= 1, "failure memory persisted");
  const fact: string = written[0].fact;
  assert.ok(!fact.startsWith("Avoid:"), `no placeholder fact: ${fact}`);
  assert.match(fact, /请求被拒绝/, `the fact names the failure class: ${fact}`);
  assert.match(fact, /content filter violation/, `the fact keeps the raw text: ${fact}`);
  assert.strictEqual(out, "");
});

test("queryLoop: retries transient errors with backoff, then succeeds", async () => {
  seam.resetHistory();
  let calls = 0;
  seam.setDeps({
    provider: {
      call: async function* () {
        calls++;
        if (calls === 1) throw new Error("429 Too Many Requests");
        yield { type: "text_delta", delta: "recovered after backoff" };
      },
    },
    toolRegistry: emptyRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("do it");
  assert.strictEqual(calls, 2, "transient error retried once, then succeeded");
  assert.ok(out.includes("recovered"), `got: ${out}`);
});

test("queryLoop: 历史里有带图内容块数组时仍能回复（contextNote 回归）", async () => {
  seam.resetHistory();
  // 上一轮是带图消息：content 保存为多模态内容块数组（模型请求必须保持原形状）。
  // 旧代码在拼 system prompt 的「最近对话」时把它当字符串，`charCodeAt` 直接抛错 —
  // 用户看到的就是"发消息没反应"（2026-10-20 小O）。
  seam.history().push({
    role: "user",
    content: [
      { type: "text", text: "看看这张图" },
      { type: "image", mediaType: "image/jpeg", data: "AAAA" },
    ],
  });
  let systemPromptSeen = "";
  let messagesSeen = "";
  seam.setDeps({
    provider: {
      call: (params: any) => {
        systemPromptSeen = String(params.systemPrompt ?? "");
        messagesSeen = JSON.stringify(params.messages ?? []);
        return (async function* () {
          yield { type: "text_delta", delta: "ok after image history" };
        })();
      },
    },
    toolRegistry: emptyRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("继续");
  assert.ok(out.includes("ok after image history"), `got: ${out}`);
  // 走的是**正常组装**（不是兜底提示词），且图片在动态上下文里以 [图片] 出现。
  assert.ok(messagesSeen.includes("[图片]"), "dynamic context must render image content as text");
  assert.ok(!systemPromptSeen.includes("本次系统上下文组装失败"), "must not fall back for this case");
  // 图片块必须还在（不能被文本化覆盖，否则模型的视觉上下文就丢了）
  assert.ok(
    seam.history().some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "image")),
    "image block preserved in history",
  );
});

console.log("\n✅ loop tests passed.");
