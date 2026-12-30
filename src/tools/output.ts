// Tool output sanitization: strip binary garbage and bound text before it enters
// the model context. Pure; extracted from src/repl.ts.
import { SKILL_TOOL_MAX_OUTPUT } from "../skills/skill-content.js";
import { estimateTokenCount } from "../llm/token-counter.js";

/**
 * Provider-facing prompt budget for ONE tool result, in tokens — the same unit
 * the turn budget counts.
 *
 * Sized from the 2026-12-30 trial (feedback pack 191217, session
 * 20261230-175536-0daf, v1.25.15), where the turn budget counts the prompt of
 * EVERY step, so each result is re-billed on every later step:
 *
 *   turn 2  10 steps, prompts 15,400 → 46,381   = 318,260  stop at step 10/40
 *   turn 5   5 steps, prompts 65,418 → 81,634   = 367,370  stop at step 5/40
 *   turn 7   4 steps, prompts 92,142 → 104,640  = 393,238  stop at step 4/40
 *
 * Replaying those recorded prompts/completions and deriving each step's
 * tool-result cost from its prompt delta (Δ − completion) shows what the legacy
 * 8,000-char cap really cost: 76 results, 50 above 1,000 tokens, up to 3,151
 * tokens each (it kept 6,000 chars: head 4,000 + tail 2,000).
 * Capping each result's provider cost at t keeps every recorded turn inside
 * 300,000 only for t ≤ 1,550 (at 2,000 the deepest turn reaches 345,033).
 * 1,000 is that measured ceiling minus 35% headroom.
 * See tests2/tool-output-budget.test.ts for the replay.
 */
export const TOOL_OUTPUT_MAX_TOKENS = 1000;

/**
 * How far the local estimator undershoots the provider on real tool output.
 * Measured on this incident's bodies: the estimator charges 0.311 tokens/char
 * (1 token ≈ 3.5 ASCII chars) while the provider billed 0.42–0.525 tokens/char
 * — URLs, ids and hashes tokenize far denser than prose — i.e. 1.35–1.69×.
 * The token budget is therefore spent at TOOL_OUTPUT_MAX_TOKENS / 1.5.
 */
export const ESTIMATOR_SAFETY_RATIO = 1.5;

/** Hard char ceiling per result: 1,000 tokens × 3.5 chars/token ÷ 1.5 safety.
 *  MCP paging budgets its pages against the same number. */
export const TOOL_OUTPUT_MAX_CHARS = Math.floor((TOOL_OUTPUT_MAX_TOKENS * 3.5) / ESTIMATOR_SAFETY_RATIO);

/** Share of the kept budget spent on the original head (a JSON/HTML prefix is
 *  usually the most informative part); the tail keeps error lines and totals. */
const TRUNC_HEAD_SHARE = 0.75;

/** Tool families whose output the model can page by re-issuing the call with a
 *  narrower range — the truncation marker must say how, not just what was cut. */
const RANGE_PAGEABLE: Record<string, string> = {
  read: "re-read the same path with offset/limit",
  cat: "re-read the same path with offset/limit",
  grep: "re-run the same pattern with maxResults or a narrower path",
  find: "re-run with maxDepth or a narrower path",
  search: "re-run with maxResults or a narrower pattern",
  ls: "list a subdirectory instead",
  view: "view a subdirectory or lower depth",
  bash: "re-run with head/tail/grep, or redirect to a file and read it in ranges",
  websearch: "re-search with fewer/more specific keywords",
  webfetch: "fetch a concrete page URL, or use orbloop:curl for the raw source",
  curl: "request with limit/offset or a narrower query",
  mcp_read_result: "continue with a larger offset",
};

export interface ToolOutputOptions {
  /** Call arguments; `read`'s `path` lets the marker name the exact offset. */
  args?: Record<string, unknown>;
  /** Explicit char budget for callers with their own (load_skill, tests). */
  maxChars?: number;
}

/** Estimated prompt tokens for one tool result (provider-agnostic heuristic;
 *  CJK counts as ~1 token/char, other text as ~3.5 chars/token). */
export function estimateOutputTokens(text: string): number {
  if (!text) return 0;
  return estimateTokenCount([{ role: "tool", content: text }] as never);
}

/** How many leading chars of `text` fit the per-result token budget. Uses the
 *  text's own density, so a Chinese page and an English JSON blob both stay
 *  inside the same provider cost instead of the same char count. The budget is
 *  divided by ESTIMATOR_SAFETY_RATIO because this estimate runs optimistic on
 *  the dense text tool output is made of. */
export function toolOutputBudgetChars(text: string, maxTokens = TOOL_OUTPUT_MAX_TOKENS): number {
  if (!text) return 0;
  const budget = maxTokens / ESTIMATOR_SAFETY_RATIO;
  const tokens = estimateOutputTokens(text);
  if (tokens <= budget) return Math.min(text.length, TOOL_OUTPUT_MAX_CHARS);
  const scaled = Math.floor((text.length * budget) / tokens);
  return Math.max(0, Math.min(scaled, TOOL_OUTPUT_MAX_CHARS));
}

function shortToolName(fqn?: string): string {
  if (!fqn) return "";
  return fqn.replace(/^orbloop[:_]/, "").replace(/^mcp[:_]/, "");
}

/** How the model can reach the part that was cut — tool-specific when we know
 *  the family, honest and generic otherwise.
 *
 *  `keptLines` is the number of newlines inside the kept head. `read` prints
 *  "N: text" starting at the offset it was called with, so the first unread
 *  line is `args.offset + keptLines`; returning `keptLines + 1` made a model
 *  that followed the hint re-read the same window forever (offset 57 → hint 57
 *  → offset 57 …). A head without a single newline (one minified JSON/JS line)
 *  has no next line at all, so it must not advertise one either. */
export function truncationHint(fqn: string | undefined, args: Record<string, unknown> | undefined, keptLines: number): string {
  const name = shortToolName(fqn);
  const path = args && typeof args.path === "string" ? args.path : "";
  if ((name === "read" || name === "cat") && path) {
    if (keptLines <= 0) {
      return "the kept head is one unbroken line, so there is no next line to jump to; read a character range instead (bash: cut -c1-2000 / sed / fold) or narrow the request";
    }
    const baseOffset = Math.max(1, Number(args?.offset) || 1);
    return `continue with read path="${path}" offset=${baseOffset + keptLines}`;
  }
  return RANGE_PAGEABLE[name] ?? "narrow the request (offset/limit/pattern) and call the tool again";
}

/** Say exactly how much was kept and cut, and how to get the rest. Silent
 *  truncation used to make a clipped JSON blob look like the whole answer. */
function truncationMarker(total: number, kept: number, headKept: number, tailKept: number, hint: string): string {
  return `\n[... output truncated: kept ${kept} of ${total} chars (head ${headKept} + tail ${tailKept}, dropped ${total - kept}); ${hint}]\n`;
}

export function sanitizeToolOutput(output: string, fqn?: string, opts: ToolOutputOptions = {}): string {
  if (!output) return "";
  let clean = output.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
  const highByteCount = (clean.match(/[\x80-\xFF]/g) || []).length;
  if (clean.length > 0 && highByteCount / clean.length > 0.3) {
    return `[Binary content detected — ${output.length} bytes, not displayed]`;
  }
  const max = opts.maxChars ?? (fqn?.endsWith(":load_skill") ? SKILL_TOOL_MAX_OUTPUT : toolOutputBudgetChars(clean));
  if (max <= 0 || clean.length <= max) return clean;

  const total = clean.length;
  const headKept = Math.floor(max * TRUNC_HEAD_SHARE);
  const tailKept = max - headKept;
  const head = clean.slice(0, headKept);
  const tail = clean.slice(-tailKept);
  const keptLines = head.split("\n").length - 1;
  const hint = truncationHint(fqn, opts.args, keptLines);
  return head + truncationMarker(total, max, headKept, tailKept, hint) + tail;
}
