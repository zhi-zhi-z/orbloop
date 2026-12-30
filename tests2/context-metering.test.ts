// =============================================================================
// context-metering tests —— 上下文计量必须看见 tool_call 参数，并以真实 usage 为准。
//
// 背景（2026-12-28，v1.25.12）：`estimateTokenCount` 只统计 content，不看
// `msg.toolCalls[].function.arguments`。同样 700KB 文本放 content 估 ~20 万 token，
// 塞进 tool_call 参数只估 1–22 token，于是 pre-call 压缩闸门与轮末历史裁剪都不触发，
// 真实 prompt 涨到 26 万时没有任何告警。
//
// 本文件守住三件事：
//   1. tool_call 参数与 content 同量级、且不重复计数；
//   2. 压缩闸门在这类回合真的会触发；
//   3. 上一轮真实 promptTokens 大于估算时，以真实值为准；超窗口发一次警告。
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { estimateTokenCount } from "../src/llm/token-counter.js";

// L5 archives originals under the data home — keep tests off the real profile.
process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-meter-"));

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

/** A tool result that keeps its own large cap (skill body: 30,000 chars).
 *  Ordinary results are bounded at ingest by the per-result token budget, so a
 *  skill page is the one case L1 still trims when the window is tight. */
const skillRegistry = {
  listAll: () => [
    { fqn: "orbloop:load_skill", source: "builtin", defaultVisibility: "Coordinator", parameters: [], description: "load", dangerous: false },
  ],
  resolve: (fqn: string) => (fqn === "orbloop:load_skill" ? { fqn, dangerous: false } : undefined),
};

/** Same as the loop tests: recognises the L5 summarizer prompt so compression
 *  never consumes a scripted main-turn reply. */
function summaryAwareProvider(scripts: Array<(messages: any[]) => AsyncGenerator<any>>) {
  let calls = 0;
  return {
    call: (params: any) => {
      const first = params?.messages?.[0]?.content;
      if (!params?.systemPrompt && typeof first === "string" && first.includes("Condense the following conversation")) {
        return (async function* () {
          yield { type: "text_delta", delta: "SUMMARY" };
        })();
      }
      const i = Math.min(calls++, scripts.length - 1);
      return scripts[i](params.messages);
    },
  };
}

/** 700KB of realistic ASCII (long lines, so JSON escaping stays ~1% overhead). */
function bigPayload(): string {
  return Array.from({ length: 7000 }, (_, i) => `line-${i}: ${"x".repeat(90)}`).join("\n");
}

function toolCallMsg(args: string) {
  return {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call-big", type: "function" as const, function: { name: "orbloop_write", arguments: args } }],
  };
}

// ---- estimator --------------------------------------------------------------

test("700KB 的 tool_call 参数与同内容放 content 估同一量级", () => {
  const body = bigPayload();
  assert.ok(body.length > 700_000, `payload must stay ~700KB (got ${body.length})`);

  const asContent = estimateTokenCount([{ role: "user", content: body } as any]);
  const args = JSON.stringify({ path: "huge.log", content: body });
  const asToolArgs = estimateTokenCount([toolCallMsg(args) as any]);

  // 同量级：JSON 转义只会让参数侧略大（换行变 \\n，约 +1%）。
  assert.ok(asContent > 190_000, `700KB 内容应估出 ~20 万 token（got ${asContent}）`);
  assert.ok(
    asToolArgs > asContent * 0.95 && asToolArgs < asContent * 1.15,
    `tool_call 参数估算必须与 content 同量级（content=${asContent}, toolArgs=${asToolArgs}）`,
  );
});

test("content 与 toolCalls 不重复计数：assistant 行 content 为空时只算一次", () => {
  const args = "a".repeat(3500);
  const argsOnly = estimateTokenCount([toolCallMsg(args) as any]);
  const contentOnly = estimateTokenCount([{ role: "assistant", content: args } as any]);
  assert.equal(argsOnly, contentOnly, `应恰好等于同内容放 content（args=${argsOnly}, content=${contentOnly}）`);

  // 两者同时存在时是两段独立 prompt 文本，各算一次（不是三次、也不忽略参数）。
  const both = estimateTokenCount([
    { role: "assistant", content: args, toolCalls: toolCallMsg(args).toolCalls } as any,
  ]);
  assert.equal(both, argsOnly + contentOnly);
});

// ---- live loop --------------------------------------------------------------

test("queryLoop: 700KB tool_call 参数在该回合触发压缩闸门", async () => {
  seam.resetHistory();
  seam.setCtxWin(100_000); // 200k 估算 → 远超 85%；修复前估算只有几十 token，闸门不触发
  seam.history().push(
    { role: "user", content: "q0" },
    toolCallMsg(JSON.stringify({ path: "huge.log", content: bigPayload() })),
    { role: "tool", content: "ok", toolCallId: "call-big", toolName: "orbloop:write" },
  );
  seam.setDeps({
    provider: summaryAwareProvider([
      async function* () {
        yield { type: "text_delta", delta: "done" };
      },
    ]),
    toolRegistry: echoRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "ok" }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("检查一下");
  const events = seam.lastCompressionEvents();
  // 只钉住"闸门真的开了"：具体先命中哪一层取决于上下文构成（环境事实块会让
  // L4 先合并 episode，合并后可能已低于 L5 的 95% 线），不该把层号写死。
  assert.ok(
    events.length > 0,
    `超窗上下文必须触发压缩（got ${JSON.stringify(events)}）`,
  );
  assert.ok(out.includes("done"));
});

test("queryLoop: 上一轮真实 promptTokens 大于估算时，闸门按真实值触发", async () => {
  seam.resetHistory();
  seam.setCtxWin(100_000);
  seam.setDeps({
    provider: summaryAwareProvider([
      async function* () {
        // 真实 prompt 90k（≥ 85% 窗口），而本地估算只有几千 token。
        yield { type: "usage", promptTokens: 90_000, completionTokens: 5, totalTokens: 90_005 };
        yield { type: "tool_use_start", name: "orbloop_load_skill", id: "t1" };
        yield { type: "tool_use_stop", id: "t1", name: "orbloop_load_skill", parsedArgs: {} };
      },
      async function* () {
        yield { type: "text_delta", delta: "done" };
      },
    ]),
    toolRegistry: skillRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "x".repeat(20_000) }) },
    memoryStorage: fakeMem,
  });

  const out = await seam.queryLoop("go");
  const events = seam.lastCompressionEvents();
  // 纯估算在这里只有几千 token（远低于 85% 线），只有拿 90k 的真实 usage 做锚点才会触发 L1。
  assert.ok(
    events.some((e: any) => e.layer === "L1" && /truncated/.test(e.detail)),
    `真实 usage 超线时必须压缩（got ${JSON.stringify(events)}）`,
  );
  // 压缩生效后锚点清空：描述的是刚被缩小的那份上下文，留着会让本轮剩余步骤反复触发。
  assert.equal(seam.state().lastPromptTokens, 0, "压缩后旧锚点必须失效");
  assert.ok(out.includes("done"));
});

test("queryLoop: usage.promptTokens 超过模型窗口时发一次警告", async () => {
  seam.resetHistory();
  seam.setCtxWin(1000);
  const before = seam.telemetry().getAudit(300).filter((e: any) => e.type === "CONTEXT_PROMPT_OVER_WINDOW").length;
  seam.setDeps({
    provider: summaryAwareProvider([
      async function* () {
        yield { type: "usage", promptTokens: 5000, completionTokens: 10, totalTokens: 5010 };
        yield { type: "tool_use_start", name: "orbloop_echo", id: "t1" };
        yield { type: "tool_use_stop", id: "t1", name: "orbloop_echo", parsedArgs: {} };
      },
      async function* () {
        yield { type: "usage", promptTokens: 6000, completionTokens: 5, totalTokens: 6005 };
        yield { type: "text_delta", delta: "done" };
      },
    ]),
    toolRegistry: echoRegistry,
    toolExecutor: { execute: async () => ({ success: true, output: "ok" }) },
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("go");
  const after = seam.telemetry().getAudit(300).filter((e: any) => e.type === "CONTEXT_PROMPT_OVER_WINDOW").length;
  assert.equal(after - before, 1, "超窗口警告每会话只记一次");
  assert.equal(seam.state().promptOverflowWarned, true);

  const ev = seam.telemetry().getAudit(300).filter((e: any) => e.type === "CONTEXT_PROMPT_OVER_WINDOW").pop();
  assert.equal((ev.payload as any).promptTokens, 5000);
  assert.equal((ev.payload as any).ctxWin, 1000);
});

console.log("\n✅ context-metering tests passed.");
