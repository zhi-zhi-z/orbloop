// =============================================================================
// System line — the third and last visual layer of the screen.
//
// A conversation is three kinds of output, and they used to look the same:
//   * the user's turn  → the hollow `◇ You >` prompt line (unchanged);
//   * the model's reply → one solid mark on its first line (tui/answer-mark.ts);
//   * everything else  → tool boxes, this turn's stats, warnings, errors, the
//     `Saved` line. That is what this module owns.
//
// The presentation, and why this one:
//   * two-space indent + one severity glyph + one severity color. The indent is
//     the product's existing system shape (startup guidance, tool rows, stats all
//     already sit two columns in), so nothing new has to be learned; the glyph is
//     what the same files already used (`·` note, `✓` success, `⚠` warning,
//     `✕` failure), only now picked by severity instead of per call site;
//   * severity is separable at a glance: `✕` red / `⚠` yellow / `✓` green /
//     `·` dim. Errors and warnings never borrow the info look, so a normal note
//     can never be mistaken for a failure;
//   * the glyphs degrade through the same three console tiers as the banner
//     (`glyphTier()`: unicode → compat → plain text) — a legacy code page has no
//     `✕`/`⚠`/`✓`, and a dumb terminal has neither;
//   * a system line never shares a visual block with the user's line or the
//     model's reply: exactly one blank line goes in front of the block, and
//     never inside a tool/diff/approval box (those renderers are untouched).
//
// Engine mode needs nothing special: every caller writes through repl.ts `ln()`,
// which already routes to stderr while stdout stays the JSONL protocol.
// =============================================================================

import { A } from "./render.js";
import { glyphTier } from "../runtime/startup-guidance.js";
import type { GlyphTier } from "../runtime/startup-guidance.js";

export type SystemKind = "info" | "success" | "warn" | "error";

/** What currently occupies the screen; decides whether a blank line is due. */
export type ScreenBlock = "none" | "user" | "model" | "box" | "system";

const SYSTEM_GLYPHS: Record<GlyphTier, Record<SystemKind, string>> = {
  unicode: { info: "·", success: "✓", warn: "⚠", error: "✕" },
  // Legacy Windows code page (936/437): `·`/`√`/`×` exist, `✓`/`⚠`/`✕` do not.
  compat: { info: "·", success: "√", warn: "!", error: "×" },
  // Plain text only.
  ascii: { info: "-", success: "+", warn: "!", error: "x" },
};

const SYSTEM_COLORS: Record<SystemKind, string> = {
  info: A.dim,
  success: A.g,
  warn: A.y,
  error: A.r,
};

export interface SystemLineOptions {
  /** Console tier; defaults to `glyphTier()` — the same probe the banner uses. */
  tier?: GlyphTier;
  /** False = indent + color only, for a line that already carries its own marker. */
  marker?: boolean;
  /** False = no SGR at all (plain text). */
  color?: boolean;
}

/** One severity glyph, degraded to what this console can print. */
export function systemGlyph(kind: SystemKind, opts: SystemLineOptions = {}): string {
  return SYSTEM_GLYPHS[opts.tier ?? glyphTier()][kind];
}

/**
 * Format one system line, without any separator and without touching the screen
 * state: `  · turn: 123 tokens` with the whole line dimmed by severity.
 */
export function formatSystemLine(text: string, kind: SystemKind = "info", opts: SystemLineOptions = {}): string {
  const mark = opts.marker === false ? "" : `${systemGlyph(kind, opts)} `;
  const body = `  ${mark}${text}`;
  return opts.color === false ? body : `${SYSTEM_COLORS[kind]}${body}${A.R}`;
}

// ---- screen-block tracking ------------------------------------------------
// One screen, one process: the composition root (repl.ts) reports what it just
// drew, and every system line asks whether it still owes the blank line that
// keeps it out of that block.

let lastBlock: ScreenBlock = "none";

/** Record what the screen currently shows (user line, model body, tool box). */
export function noteScreenBlock(block: ScreenBlock): void {
  lastBlock = block;
}

/** What the screen currently shows — used by tests and by the save line. */
export function currentScreenBlock(): ScreenBlock {
  return lastBlock;
}

/**
 * A system line ready to print: the severity line above, preceded by exactly one
 * blank line when the previous block was the user's turn, the model's reply or a
 * tool box — and by nothing when system output is already running, so a block of
 * stats does not get an empty line between every row.
 */
export function systemLine(text: string, kind: SystemKind = "info", opts: SystemLineOptions = {}): string {
  const line = formatSystemLine(text, kind, opts);
  const separator = lastBlock === "system" ? "" : "\n";
  lastBlock = "system";
  return separator + line;
}
