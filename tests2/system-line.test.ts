// =============================================================================
// System line (src/tui/system-line.ts) — the third visual layer.
//
// What these tests pin down:
//   * one presentation for all system output: two-space indent + one severity
//     glyph + one severity color, so a normal note can never look like a failure;
//   * severity is separable: error (`✕` red) / warn (`⚠` yellow) / info (`·` dim),
//     plus success (`✓` green) for the lines that already said "done";
//   * the glyphs degrade through the same three console tiers as the banner;
//   * exactly one blank line between a system block and the user's line, the
//     model's reply or a tool box — and never between two system lines, so a
//     block of stats does not get an empty row per line;
//   * `[orbloop:error]` is isolated on BOTH sides (blank line before and after),
//     so it never shares a block with the user's line or the model's reply;
//   * tool/diff box renderers are untouched: no blank line and no prefix inside.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  currentScreenBlock,
  formatSystemLine,
  noteScreenBlock,
  systemGlyph,
  systemLine,
} from "../src/tui/system-line.js";
import { renderToolInBox, renderToolOutBox } from "../src/tui/render.js";
import { clearErrorReports, reportError } from "../src/util/error-report.js";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

test("each console tier prints its own severity glyphs", () => {
  assert.deepEqual(
    (["info", "success", "warn", "error"] as const).map((k) => systemGlyph(k, { tier: "unicode" })),
    ["·", "✓", "⚠", "✕"],
  );
  assert.deepEqual(
    (["info", "success", "warn", "error"] as const).map((k) => systemGlyph(k, { tier: "compat" })),
    ["·", "√", "!", "×"],
  );
  assert.deepEqual(
    (["info", "success", "warn", "error"] as const).map((k) => systemGlyph(k, { tier: "ascii" })),
    ["-", "+", "!", "x"],
  );
});

test("one shape for every system line: indent + glyph + severity color", () => {
  assert.equal(formatSystemLine("turn: 12 tokens", "info", { tier: "unicode", color: false }), "  · turn: 12 tokens");
  assert.equal(formatSystemLine("stopped", "error", { tier: "unicode", color: false }), "  ✕ stopped");
  assert.equal(formatSystemLine("careful", "warn", { tier: "unicode", color: false }), "  ⚠ careful");
  assert.equal(formatSystemLine("done", "success", { tier: "unicode", color: false }), "  ✓ done");
  // marker:false keeps the indent and the color, for a line that already has its own dot.
  assert.equal(formatSystemLine("Saved · orbloop continue s1", "info", { tier: "unicode", color: false, marker: false }), "  Saved · orbloop continue s1");
});

test("severity is visible without reading the text: distinct color and glyph per kind", () => {
  const info = formatSystemLine("x", "info", { tier: "unicode" });
  const warn = formatSystemLine("x", "warn", { tier: "unicode" });
  const error = formatSystemLine("x", "error", { tier: "unicode" });
  const success = formatSystemLine("x", "success", { tier: "unicode" });
  assert.equal(new Set([info, warn, error, success]).size, 4, "no two severities render the same");
  for (const line of [info, warn, error, success]) assert.match(line, /\x1b\[/);
  assert.equal(stripAnsi(info), "  · x");
  assert.equal(stripAnsi(error), "  ✕ x");
});

test("a system block is separated from the user line, the reply and a tool box by one blank line", () => {
  for (const block of ["user", "model", "box"] as const) {
    noteScreenBlock(block);
    assert.equal(systemLine("turn: 1 tokens", "info", { tier: "unicode", color: false }), "\n  · turn: 1 tokens", `blank line after ${block}`);
    assert.equal(currentScreenBlock(), "system");
  }
  // Consecutive system lines share the one blank line: the stats block stays one block.
  assert.equal(systemLine("prefix cache: 1/2 (50%)", "info", { tier: "unicode", color: false }), "  · prefix cache: 1/2 (50%)");
  assert.equal(systemLine("turn: 2 tokens", "info", { tier: "unicode", color: false }), "  · turn: 2 tokens");
});

test("[orbloop:error] is isolated on both sides, with the error glyph and its tag kept", () => {
  const origWrite = process.stderr.write;
  const writes: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { writes.push(String(chunk)); return true; };
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  const oldDedupe = process.env.ORBLOOP_ERROR_DEDUPE_MS;
  delete process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_ERROR_DEDUPE_MS = "0";
  try {
    clearErrorReports();
    noteScreenBlock("user");
    reportError("repl", new Error("Command failed: git status"));
    noteScreenBlock("model");
    reportError("repl.two", new Error("second failure"));

    // The tier is whatever this console really is, so the expected glyph comes
    // from the same tier table instead of assuming a Unicode terminal.
    const errGlyph = systemGlyph("error");
    const first = writes[0];
    assert.ok(first.startsWith("\n"), "the error starts its own block, away from the user's line");
    assert.match(stripAnsi(first), new RegExp(`^\\n {2}${errGlyph} \\[orbloop:error\\] repl: Command failed: git status\\n\\n$`), "blank line + indent + severity glyph + tag, blank line after");
    const second = writes[1];
    assert.ok(second.startsWith("\n"), "an error after a reply is separated from it too");
    assert.match(stripAnsi(second), new RegExp(`^\\n {2}${errGlyph} \\[orbloop:error\\] repl\\.two: second failure`));
    assert.ok(second.endsWith("\n\n"), "the error never runs into what comes next");
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.ORBLOOP_ERROR_DEDUPE_MS; else process.env.ORBLOOP_ERROR_DEDUPE_MS = oldDedupe;
    clearErrorReports();
  }
});

test("a system line right after another system line gets no second blank row", () => {
  noteScreenBlock("model");
  assert.equal(systemLine("turn: 3 tokens", "info", { tier: "unicode", color: false }), "\n  · turn: 3 tokens");
  assert.equal(systemLine("prefix cache: 3/4 (75%)", "info", { tier: "unicode", color: false }), "  · prefix cache: 3/4 (75%)");
  assert.equal(systemLine("Saved · orbloop continue s1", "info", { tier: "unicode", color: false, marker: false }), "  Saved · orbloop continue s1");
});

test("tool and diff boxes keep their bytes: no blank row or prefix inside", () => {
  noteScreenBlock("model");
  const inBox = renderToolInBox("orbloop:read", { path: "package.json" }, 80);
  const outBox = renderToolOutBox("orbloop:read", { success: true, output: "{\n  \"name\": \"orbloop\"\n}" });
  for (const lines of [inBox, outBox]) {
    for (const line of lines) {
      const plain = stripAnsi(line);
      assert.equal(plain.startsWith("\n"), false, "no blank row inserted into a box");
      assert.equal(/^ {2}[·✓⚠✕] /.test(plain), false, "no system prefix inside a box");
    }
  }
  assert.match(stripAnsi(inBox[0]), /^ {2}╭─/, "the box top is unchanged");
});
