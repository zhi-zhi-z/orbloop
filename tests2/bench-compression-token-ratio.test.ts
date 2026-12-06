// =============================================================================
// Compression token-ratio benchmark (deterministic).
//
// The original CLI had a five-layer compressor and a "how much did compression
// shrink the context" question, but no committed test that measured the ratio.
// This benchmark pins it: build a fixed synthetic conversation, run each layer
// in order, and assert the token ratio (estimated) stays within bounds.
//
// Layers measured (src/context/compressor.ts):
//   baseline → L1 truncateToolResult → L2 compactHistory →
//   L3 microcompact → L4 contextCollapse → L5 summarizeHistory
//
// Token estimate: ASCII chars / 4 + CJK chars (≈1 token each). It is a
// heuristic — the assertions are about *relative* reduction, and the printed
// table exists so a regression in any single layer is visible.
//
// Run: npx tsx --test tests2/bench-compression-token-ratio.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkAndCompress,
  compactHistory,
  contextCollapse,
  microcompact,
  summarizeHistory,
} from "../src/context/compressor.js";
import { textOf } from "../src/llm/content-text.js";
import type { FormattedMessage } from "../src/types/messages.js";

const EPISODES = 18;
const TOOL_OUTPUT_CHARS = 6000;

function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[㐀-鿿぀-ヿ가-힯]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

function tokensOf(messages: FormattedMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(textOf(m.content)), 0);
}

function buildCorpus(): FormattedMessage[] {
  const messages: FormattedMessage[] = [
    {
      role: "system",
      content:
        "You are the coordinator. Follow the user's constraints, verify deliverables, and never invent file contents.",
    },
  ];

  for (let i = 0; i < EPISODES; i++) {
    messages.push({
      role: "user",
      content: `Episode ${i}: inspect services/worker-${i}.ts and report the retry policy used by the queue consumer.`,
    });
    messages.push({
      role: "assistant",
      content: `I will read worker-${i} and summarize its retry policy. This is an intermediate note that also occupies context.`,
      toolCalls: [
        { id: `t${i}`, type: "function", function: { name: "ouroboros_bash", arguments: "{}" } },
      ],
    });
    const body = Array.from({ length: TOOL_OUTPUT_CHARS / 60 }, (_, line) =>
      `line ${String(line).padStart(3, "0")}: worker-${i} emitted retry metadata for queue shard ${line}`,
    ).join("\n");
    messages.push({
      role: "tool",
      content: body,
      toolCallId: `t${i}`,
      toolName: "ouroboros:bash",
    });
  }

  return messages;
}

function pct(tokens: number, base: number): string {
  return `${((tokens / base) * 100).toFixed(1)}%`;
}

test("compression pipeline: fixed corpus shrinks monotonically and lands under 20%", async () => {
  const corpus = buildCorpus();
  const base = tokensOf(corpus);
  assert.ok(base > 20_000, `corpus should be large enough to matter (got ${base} tokens)`);

  // L1 — tool-result truncation only (estimatedTokens=0 keeps L2 out of this stage).
  const l1 = checkAndCompress(corpus, 0, 1_000_000, 0.85).messages;
  const t1 = tokensOf(l1);
  assert.ok(t1 < base * 0.8, `L1 should cut >20%: ${pct(t1, base)}`);
  assert.ok(
    l1.filter((m) => m.role === "tool").every((m) => textOf(m.content).includes("truncated")),
    "every oversized tool result carries a truncation marker",
  );

  // L2 — snip compact (keep at most 24 messages).
  const l2 = compactHistory(l1, 24).messages;
  const t2 = tokensOf(l2);
  assert.ok(t2 < base * 0.5, `L1+L2 should cut >50%: ${pct(t2, base)}`);
  assert.ok(l2.length <= 26, `compactHistory respects the cap (got ${l2.length})`);

  // L3 — microcompact unrelated tool results.
  const l3 = microcompact(l2, "kubernetes helm chart deployment", 0.3).messages;
  const t3 = tokensOf(l3);
  assert.ok(t3 < t2 * 0.6, `L3 should cut >40% of the remaining tokens: ${pct(t3, t2)}`);

  // L4 — collapse old episodes into summary nodes.
  const l4 = contextCollapse(l3, 20).messages;
  const t4 = tokensOf(l4);
  assert.ok(t4 <= t3, `L4 must never grow the context (${t4} > ${t3})`);

  // L5 — LLM summary compact, stub summarizer.
  const l5 = await summarizeHistory(
    l4,
    async () => "SUMMARY: user inspected 18 worker retry policies; all use exponential backoff.",
    { keepLast: 6 },
  );
  const t5 = tokensOf(l5.messages);
  assert.equal(l5.fallback, false);
  assert.ok(l5.summarizedCount > 0, "L5 actually summarized old turns");
  assert.ok(t5 < base * 0.2, `full pipeline should land under 20%: ${pct(t5, base)}`);

  const rows = [
    ["baseline", base, "100.0%"],
    ["L1 truncateToolResult", t1, pct(t1, base)],
    ["L2 compactHistory", t2, pct(t2, base)],
    ["L3 microcompact", t3, pct(t3, base)],
    ["L4 contextCollapse", t4, pct(t4, base)],
    ["L5 summarizeHistory", t5, pct(t5, base)],
  ];
  console.log("\n压缩前后 token 估算（固定语料，18 轮 × 6000 字符工具输出）");
  console.log("stage".padEnd(24), "tokens".padStart(8), "ratio".padStart(8));
  for (const [stage, tokens, ratio] of rows) {
    console.log(String(stage).padEnd(24), String(tokens).padStart(8), String(ratio).padStart(8));
  }
});
