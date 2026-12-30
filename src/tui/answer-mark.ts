// =============================================================================
// Answer mark — the solid line-start marker in front of a model reply.
//
// The user's turn starts on the hollow `◇ You >` prompt line. The reply used to
// begin on the very next line with nothing in front of it, so in a long
// multi-turn session the two read as one block. This module owns the one SOLID
// glyph that separates them, and the rule for where it lands.
//
// Rules (pinned by tests2/answer-mark.test.ts):
//   * the FIRST line only — later lines get no marker, no left bar and no
//     indent, so code blocks, tool boxes and diffs stay copyable byte for byte;
//   * the same three console tiers as the banner (`glyphTier()` from
//     runtime/startup-guidance.ts decides, the user never configures it), and
//     no glyph already in use: `◇` input prompt, `◉` banner, `◆` legacy-code-page
//     banner, `·` tool rows/status, `|` plain-text tier, `→` hints, `○` empty
//     todo/agent states;
//   * written on the first visible byte of the stream, not when the call starts:
//     a marker printed before a long silent think would hang there alone;
//   * only when the reply really has visible text. An empty or whitespace-only
//     reply (the empty-completion case) and a tool-only step print nothing;
//   * engine mode prints nothing — stdout there is the JSONL protocol and the
//     desktop draws its own reply bubbles.
// =============================================================================

import { A } from "./render.js";
import { glyphTier } from "../runtime/startup-guidance.js";
import type { GlyphTier } from "../runtime/startup-guidance.js";

/**
 * Solid marker per tier. `◇` is hollow, so the reply needs a solid shape of the
 * same visual weight; the legacy code page has no `●`, plain text has neither.
 */
const ANSWER_MARKS: Record<GlyphTier, string> = {
  unicode: "●",
  compat: "■",
  ascii: "*",
};

export interface AnswerMarkOptions {
  /** Console tier; defaults to `glyphTier()` — the same probe the banner uses. */
  tier?: GlyphTier;
  /** Engine mode: nothing is drawn here at all. */
  engineMode?: boolean;
  /** False = the bare glyph plus one space, no SGR. */
  color?: boolean;
}

/** The marker glyph alone (`●` / `■` / `*`); empty in engine mode. */
export function answerMarkGlyph(opts: AnswerMarkOptions = {}): string {
  if (opts.engineMode) return "";
  return ANSWER_MARKS[opts.tier ?? glyphTier()];
}

/** What is written in front of the first body byte: marker + one separating space. */
export function answerMark(opts: AnswerMarkOptions = {}): string {
  const glyph = answerMarkGlyph(opts);
  if (!glyph) return "";
  if (opts.color === false) return `${glyph} `;
  return `${A.m}${A.B}${glyph}${A.R} `;
}

export interface AnswerStream {
  /** True once the marker has been written (or deliberately suppressed). */
  printed: boolean;
  /** Leading whitespace held back until we know the reply has visible text. */
  held: string;
}

/** One reply (one model call) gets one mark. */
export function createAnswerStream(): AnswerStream {
  return { printed: false, held: "" };
}

/**
 * Bytes to write for one streamed chunk. The marker is prepended to the chunk
 * that carries the first visible character; every other chunk — and every line
 * after the first — comes back byte-identical.
 *
 * Leading whitespace is held (never dropped) until that first visible character:
 * that is what keeps a whitespace-only reply, which the loop already classifies
 * as an empty completion, from showing a lone marker with no body behind it.
 */
export function answerStreamChunk(stream: AnswerStream, delta: string, mark: string): string {
  if (stream.printed) return delta;
  // No mark to place (engine mode): nothing to hold back either, so the bytes
  // flow exactly as they did before this module existed.
  if (!mark) { stream.printed = true; return delta; }
  const held = stream.held + delta;
  if (!/\S/.test(held)) { stream.held = held; return ""; }
  stream.printed = true;
  stream.held = "";
  return mark + held;
}

/**
 * The reply ended: give back the held bytes so even a whitespace-only reply is
 * recorded exactly as the model sent it. No marker — there was no body for it.
 */
export function answerStreamEnd(stream: AnswerStream): string {
  const rest = stream.held;
  stream.held = "";
  return rest;
}
