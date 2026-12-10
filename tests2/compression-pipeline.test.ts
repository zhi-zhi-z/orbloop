// =============================================================================
// L1–L5 pipeline tests — pin the layer that fires at each pressure level.
//
// These call the SAME `compressContextPipeline` the live queryLoop awaits before
// every LLM call, so an assertion here is an assertion about the online path.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  compressContextPipeline,
  detectResultKind,
  truncateToolResult,
} from "../src/context/compressor.js";
import { estimateTokenCount } from "../src/llm/token-counter.js";
import type { FormattedMessage } from "../src/types/messages.js";

const msg = (role: string, content: string, extra: Partial<FormattedMessage> = {}): FormattedMessage => ({
  role,
  content,
  ...extra,
});

test("L1: a real 6KB tool result is truncated (sanitizer-visible size)", async () => {
  const output = Array.from({ length: 800 }, (_, i) => `line-${i}`).join("\n");
  assert.ok(output.length > 5000 && output.length < 8000, `size must survive sanitize: ${output.length}`);

  const messages = [
    msg("user", "读一下日志"),
    msg("tool", output, { toolCallId: "t1", toolName: "ouroboros_read" }),
  ];
  const used = estimateTokenCount(messages as any);
  const r = await compressContextPipeline(messages, { ctxWin: Math.ceil(used / 0.9) });

  assert.ok(r.events.some((e) => e.layer === "L1"), `expected L1, got ${JSON.stringify(r.events)}`);
  assert.ok(r.messages[1].content.length < output.length, "the tool result must shrink");
});

test("kind detection understands both ouroboros:read and ouroboros_read", () => {
  assert.equal(detectResultKind("ouroboros:read"), "file");
  assert.equal(detectResultKind("ouroboros_read"), "file");
  assert.equal(detectResultKind("ouroboros_bash"), "command");
  assert.equal(detectResultKind("ouroboros:ls"), "list");
});

test("generic truncation shares the 5000-char line (no unreachable 100KB threshold)", () => {
  const r = truncateToolResult("x".repeat(6000), "generic");
  assert.equal(r.truncated, true);
  assert.ok(r.content.length < 6000);
  assert.match(r.content, /chars truncated/);
});

test("L3: low-relevance tool results become placeholders that keep toolCallId", async () => {
  const weather = `今天天气不错，出门记得带伞。${"y".repeat(300)}`;
  const messages = [
    msg("user", "检查数据库连接配置"),
    msg("assistant", "查一下"),
    msg("tool", weather, { toolCallId: "t-weather", toolName: "ouroboros_echo" }),
    msg("assistant", "好的"),
  ];
  const used = estimateTokenCount(messages as any);
  const r = await compressContextPipeline(messages, {
    ctxWin: Math.ceil(used / 0.9), // > 0.85 → L3 eligible; < 0.95 → no L5
    taskDescription: "检查数据库连接配置",
  });

  assert.ok(r.events.some((e) => e.layer === "L3"), `expected L3, got ${JSON.stringify(r.events)}`);
  const cleared = r.messages.find((m) => m.toolCallId === "t-weather")!;
  assert.match(cleared.content, /^\[microcompact:/);
  assert.equal(cleared.toolCallId, "t-weather", "placeholder must keep the tool_call pairing");
});

test("order: low-relevance microcompact (L3) runs before the destructive snip (L2)", async () => {
  const messages: FormattedMessage[] = [];
  for (let i = 0; i < 24; i++) {
    messages.push(msg("user", `旧任务 ${i}：${"a".repeat(300)}`));
    messages.push(msg("assistant", `旧回复 ${i}：${"b".repeat(300)}`));
  }
  messages.push(msg("user", "检查数据库连接配置"));
  messages.push(msg("tool", `今天天气不错，出门记得带伞。${"y".repeat(300)}`, { toolCallId: "t-weather", toolName: "ouroboros_echo" }));

  const used = estimateTokenCount(messages as any);
  const r = await compressContextPipeline(messages, {
    ctxWin: Math.ceil(used / 0.9), // > 0.85, ≤ 0.95: L3 + L2 eligible
    taskDescription: "检查数据库连接配置",
  });

  const layers = r.events.map((e) => e.layer);
  assert.ok(layers.includes("L3"), `expected L3, got ${JSON.stringify(layers)}`);
  assert.ok(layers.includes("L2"), `expected L2, got ${JSON.stringify(layers)}`);
  assert.ok(layers.indexOf("L3") < layers.indexOf("L2"), "L3 must run before the destructive L2");
});

test("L4: old complete episodes collapse into a summary node, current user turn survives", async () => {
  const messages: FormattedMessage[] = [
    msg("user", `第一轮任务：${"a".repeat(200)}`),
    msg("assistant", `回复一 ${"b".repeat(300)}`),
    msg("assistant", `补充一 ${"c".repeat(300)}`),
    msg("user", `第二轮任务：${"d".repeat(200)}`),
    msg("assistant", `回复二 ${"e".repeat(300)}`),
    msg("assistant", `补充二 ${"f".repeat(300)}`),
    msg("user", "当前任务：检查配置"),
    msg("assistant", `当前回复 ${"h".repeat(300)}`),
    msg("assistant", `当前补充 ${"i".repeat(300)}`),
  ];
  const used = estimateTokenCount(messages as any);
  const r = await compressContextPipeline(messages, { ctxWin: Math.ceil(used / 0.92) });

  assert.ok(r.events.some((e) => e.layer === "L4"), `expected L4, got ${JSON.stringify(r.events)}`);
  assert.ok(
    r.messages.some((m) => m.role === "system" && m.content.startsWith("[Context Collapse:")),
    "an episode summary node must be inserted",
  );
  assert.ok(
    r.messages.some((m) => m.role === "user" && m.content.includes("当前任务")),
    "the current user turn must never be collapsed away",
  );
});

test("L5: model summary fires at 95% when L1-L4 cannot help", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-pipeline-"));
  const prev = process.env.OUROBOROS_DATA_HOME;
  process.env.OUROBOROS_DATA_HOME = home;
  try {
    const messages = [
      ...Array.from({ length: 5 }, (_, i) => msg("assistant", `history-${i} ${"z".repeat(500)}`)),
      msg("user", "当前问题：订单为什么重复下单？"),
    ];
    const used = estimateTokenCount(messages as any);
    let summarizerCalled = 0;
    const provider = {
      async *call(): AsyncGenerator<{ type: string; delta?: string }> {
        summarizerCalled++;
        yield { type: "text_delta", delta: "这是历史摘要" };
      },
    };

    const r = await compressContextPipeline(messages, {
      ctxWin: Math.ceil(used / 0.98), // > 0.95 → L5
      provider: provider as any,
    });

    assert.equal(summarizerCalled, 1, "L5 must call the provider summarizer");
    assert.ok(r.events.some((e) => e.layer === "L5"), `expected L5, got ${JSON.stringify(r.events)}`);
    assert.match(r.messages[0].content, /Auto-Compacted/);
    assert.ok(
      r.messages.some((m) => m.role === "user" && m.content.includes("当前问题")),
      "L5 must keep the current user turn verbatim",
    );
  } finally {
    if (prev === undefined) delete process.env.OUROBOROS_DATA_HOME;
    else process.env.OUROBOROS_DATA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});
