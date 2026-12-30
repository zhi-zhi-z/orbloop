// =============================================================================
// Answer mark (src/tui/answer-mark.ts) — the solid line-start mark on a model
// reply, the counterpart of the hollow `◇ You >` prompt line.
//
// What these tests pin down:
//   * one glyph per console tier (unicode / legacy code page / plain text) and
//     none of them a symbol already in use (◇ input, ◉ banner, ◆ legacy banner,
//     · status, | plain tiers, → hints, ○ empty states);
//   * the mark lands on the FIRST line only: later lines, code blocks, tool
//     boxes and diffs keep their bytes, so they stay copyable as-is;
//   * it is written with the first visible byte of the stream — never before it,
//     so it can not hang alone in front of a long silent think;
//   * an empty or whitespace-only reply prints no mark (the empty-completion
//     case) and still keeps its own bytes;
//   * a tool-only step never prints one;
//   * engine mode prints nothing: stdout there is the JSONL protocol.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  answerMark,
  answerMarkGlyph,
  answerStreamChunk,
  answerStreamEnd,
  createAnswerStream,
} from "../src/tui/answer-mark.js";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Exactly what repl.ts does for one model call: one stream, one mark. */
function streamReply(chunks: readonly string[], mark: string): string {
  const stream = createAnswerStream();
  let out = "";
  for (const chunk of chunks) out += answerStreamChunk(stream, chunk, mark);
  out += answerStreamEnd(stream);
  return out;
}

/** Symbols with a meaning already: the reply mark must not borrow any of them. */
const TAKEN_GLYPHS = ["◇", "◉", "◆", "·", "|", "→", "○", "✕", "⚠", "✓"];

test("three console tiers each get their own solid mark — no glyph already in use", () => {
  assert.equal(answerMarkGlyph({ tier: "unicode" }), "●");
  assert.equal(answerMarkGlyph({ tier: "compat" }), "■");
  assert.equal(answerMarkGlyph({ tier: "ascii" }), "*");

  const marks = (["unicode", "compat", "ascii"] as const).map((tier) => answerMarkGlyph({ tier }));
  assert.equal(new Set(marks).size, 3, "each tier degrades to a different glyph");
  for (const glyph of marks) {
    assert.ok(!TAKEN_GLYPHS.includes(glyph), `${glyph} is already used elsewhere on screen`);
    assert.notEqual(glyph, "◇", "never the hollow glyph of the input prompt");
  }
});

test("the mark is one glyph plus one space, colored by default and bare when asked", () => {
  assert.equal(answerMark({ tier: "unicode", color: false }), "● ");
  assert.equal(answerMark({ tier: "compat", color: false }), "■ ");
  assert.equal(answerMark({ tier: "ascii", color: false }), "* ");
  const colored = answerMark({ tier: "unicode" });
  assert.notEqual(colored, "● ", "SGR is applied by default");
  assert.equal(stripAnsi(colored), "● ");
});

test("the mark lands on the first line only — later lines keep their bytes", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  const out = streamReply(["Hel", "lo, this is the", "\nsecond line", "\n"], mark);
  assert.equal(out, "● Hello, this is the\nsecond line\n");
  assert.equal(out.split(mark).length - 1, 1, "exactly one mark in the whole reply");
  // No left bar, no indent, nothing added to lines 2..n.
  for (const line of out.split("\n").slice(1)) {
    assert.equal(line.startsWith(" "), false, "later lines are not indented");
    assert.equal(line.startsWith("│") || line.startsWith("|"), false, "no left bar");
  }
});

test("a code block after the first line is kept byte for byte (copyable)", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  const code = "\n```ts\nexport const x = 1;\n```";
  const out = streamReply(["用法如下：", code], mark);
  assert.equal(out, `● 用法如下：${code}`);
});

test("streaming: the first visible byte already carries the mark", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  const stream = createAnswerStream();
  assert.equal(answerStreamChunk(stream, "", mark), "", "an empty chunk prints nothing, not the mark");
  const first = answerStreamChunk(stream, "ok", mark);
  assert.equal(first, "● ok", "the mark arrives together with the first body byte");
  assert.equal(answerStreamChunk(stream, "\nmore", mark), "\nmore", "later chunks are untouched");
});

test("an empty reply prints no mark at all", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  assert.equal(streamReply([], mark), "", "a call that streams nothing prints nothing");
});

test("a whitespace-only reply is an empty reply: no mark, and its own bytes survive", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  const stream = createAnswerStream();
  assert.equal(answerStreamChunk(stream, "\n", mark), "", "held back while nothing visible arrived");
  assert.equal(answerStreamChunk(stream, "   ", mark), "", "still nothing visible");
  assert.equal(stream.printed, false);
  assert.equal(answerStreamEnd(stream), "\n   ", "the held bytes are returned, without a mark");
});

test("leading whitespace is not dropped before the first visible byte", () => {
  const mark = answerMark({ tier: "unicode", color: false });
  const out = streamReply(["\n", "answer"], mark);
  assert.equal(out, "● \nanswer", "the mark is still first: the reply's first line");
});

test("a tool-only turn never prints a mark", () => {
  // repl.ts creates one stream per model call; a tool-only step never sends a
  // text delta, so the stream is still untouched when the turn moves on.
  const stream = createAnswerStream();
  assert.equal(stream.printed, false);
  assert.equal(answerStreamEnd(stream), "");
});

test("engine mode adds not one byte to the stream", () => {
  const mark = answerMark({ engineMode: true });
  assert.equal(mark, "", "no mark in engine mode (stdout is the JSONL protocol)");
  const stream = createAnswerStream();
  const chunks = ["\n", "  ", "hello", "\nworld"];
  const out = chunks.map((c) => answerStreamChunk(stream, c, mark)).join("");
  assert.equal(out, chunks.join(""), "bytes pass through exactly as the provider sent them");
  assert.equal(answerStreamEnd(stream), "");
});
