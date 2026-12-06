import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "./harness.js";
import {
  truncateToolResult,
  tokenizeForRelevance,
  microcompact,
  compactHistory,
  checkAndCompress,
  autoCompact,
} from "../src/context/compressor.js";
import type { FormattedMessage } from "../src/types/messages.js";

const msg = (role: string, content: string, extra: Partial<FormattedMessage> = {}): FormattedMessage => ({
  role,
  content,
  ...extra,
});

test("L1 truncates a long file listing with a marker", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line-${i}`);
  const r = truncateToolResult(lines.join("\n"), "file");
  assert.equal(r.truncated, true);
  assert.match(r.content, /lines truncated/);
  assert.ok(r.newLength < r.originalLength);
});

test("L1 truncates a long command output head+tail", () => {
  const out = "A".repeat(8000);
  const r = truncateToolResult(out, "command");
  assert.equal(r.truncated, true);
  assert.match(r.content, /chars truncated/);
  assert.ok(r.content.startsWith("A".repeat(3000)));
});

test("L3 tokenizer cuts Chinese into bigrams (not one giant token)", () => {
  const toks = tokenizeForRelevance("检查数据库连接配置");
  assert.ok(toks.length >= 5, `expected bigrams, got ${toks.length}: ${toks.join("/")}`);
  assert.ok(toks.includes("数据") || toks.includes("连接"));
  // Latin still word-split
  assert.deepEqual(tokenizeForRelevance("fix the config").includes("config"), true);
});

test("L3 keeps a Chinese-relevant tool result and clears an irrelevant one", () => {
  const relevant = msg("tool", `数据库连接配置：${"x".repeat(220)} host=127.0.0.1 port=5432`, { toolCallId: "t1" });
  const irrelevant = msg("tool", `今天天气不错，出门记得带伞。${"y".repeat(220)}`, { toolCallId: "t2" });
  const messages = [msg("user", "检查数据库连接配置"), relevant, irrelevant];
  const r = microcompact(messages, "检查数据库连接配置");
  assert.ok(r.removedCount >= 1, "irrelevant result should be cleared");
  assert.match(r.messages[1].content, /host=127\.0\.0\.1/, "relevant result must survive");
  assert.match(r.messages[2].content, /^\[microcompact:/, "cleared result becomes a placeholder");
  assert.equal(r.messages[2].toolCallId, "t2", "toolCallId is preserved so the call chain stays intact");
});

test("L2 keeps system messages and inserts a boundary marker", () => {
  const messages: FormattedMessage[] = [msg("system", "system rules")];
  for (let i = 0; i < 20; i++) messages.push(msg(i % 2 ? "assistant" : "user", `turn ${i}`));
  const r = compactHistory(messages, 6);
  assert.ok(r.snippedCount > 0);
  assert.equal(r.messages[0].role, "system");
  assert.equal(r.messages[0].content, "system rules");
  assert.match(r.messages[1].content, /\[Context compressed:/);
  assert.equal(r.messages.at(-1)!.content, "turn 19");
});

test("L2 is judged on the POST-L1 estimate, not the pre-truncation number", () => {
  const messages = [msg("user", "small ask"), msg("tool", "B".repeat(200_000), { toolCallId: "big" })];
  // Caller claims 95% full: the old code snipped although L1 leaves plenty of room.
  const maxTokens = 100_000;
  const r = checkAndCompress(messages, maxTokens * 0.95, maxTokens);
  assert.equal(r.compressed, true, "L1 must still truncate");
  assert.equal(r.messages.length, 2, "L2 must not snip once L1 freed the room");
  assert.doesNotMatch(r.description, /Compacted/);
});

test("L5 archives originals before replacing them with a summary", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-ctx-"));
  const prev = process.env.OUROBOROS_DATA_HOME;
  process.env.OUROBOROS_DATA_HOME = home;
  try {
    const messages = [msg("user", "do the thing"), msg("assistant", "done")];
    const provider = {
      async *call(): AsyncGenerator<{ type: string; delta?: string }> {
        yield { type: "text_delta", delta: "summary" };
      },
    };
    const r = await autoCompact(messages, provider as any);
    assert.equal(r.compactedMessageCount, 1);
    assert.match(r.messages[0].content, /Auto-Compacted/);
    const files = readdirSync(join(home, "context-archive"));
    assert.equal(files.length, 1);
    const line = readFileSync(join(home, "context-archive", files[0]), "utf-8").trim();
    assert.match(line, /do the thing/, "originals must be recoverable from the archive");
  } finally {
    if (prev === undefined) delete process.env.OUROBOROS_DATA_HOME;
    else process.env.OUROBOROS_DATA_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});
