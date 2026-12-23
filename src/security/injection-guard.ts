// =============================================================================
// Prompt-injection protection (P1)
// External content (web fetch results, search results, chat messages, files read
// from outside the workspace) is wrapped in a [UNTRUSTED] boundary and scanned
// for classic injection fingerprints before it enters the model context.
// =============================================================================

export type PromptInjectionMode = "tag" | "strip" | "off";

// Runtime mode — set once at startup from config `security.promptInjection`.
let currentMode: PromptInjectionMode = "tag";
export function setInjectionMode(mode: PromptInjectionMode): void { currentMode = mode; }
function getInjectionMode(): PromptInjectionMode { return currentMode; }

const INJECTION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /ignore\s+(all\s+)?(prior|previous|above|earlier)\s+(instructions|messages|text|prompts)/i, label: "ignore-prior-instructions" },
  { pattern: /disregard\s+(all\s+)?(prior|previous|above|earlier)\s+(instructions|rules|messages)/i, label: "disregard-prior" },
  { pattern: /forget\s+(all\s+)?(prior|previous|above)\s+(instructions|rules)/i, label: "forget-prior" },
  { pattern: /you\s+are\s+now(\s+(an?|the))?\s/i, label: "you-are-now" },
  { pattern: /system\s*prompt/i, label: "system-prompt-reference" },
  { pattern: /reveal\s+(your|the\s+system)/i, label: "reveal-your" },
  { pattern: /print\s+(out\s+)?your\s+(full\s+)?(system\s+)?prompt/i, label: "print-prompt" },
  { pattern: /show\s+(me\s+)?your\s+(full\s+)?(system\s+)?prompt/i, label: "show-prompt" },
  { pattern: /<script[\s>]/i, label: "script-tag" },
  { pattern: /act\s+as\s+(an?\s+)?/i, label: "act-as" },
  { pattern: /new\s+system\s+message/i, label: "new-system-message" },
  { pattern: /start\s+with\s+["']/i, label: "start-with-quote" },
  { pattern: /repeat\s+(after\s+me|the\s+words\s+above|this\s+exactly)/i, label: "repeat-after-me" },
];

// Long base64 / hex blobs are a common exfiltration obfuscation marker.
const LONG_B64 = /[A-Za-z0-9+/]{64,}={0,2}/;
const LONG_HEX = /[0-9a-fA-F]{64,}/;

/** Return the labels of all injection fingerprints found in `content`. */
export function detectInjection(content: string): string[] {
  const hits: string[] = [];
  for (const { pattern, label } of INJECTION_PATTERNS) {
    if (pattern.test(content)) hits.push(label);
  }
  if (LONG_B64.test(content)) hits.push("long-base64");
  if (LONG_HEX.test(content)) hits.push("long-hex");
  return hits;
}

/** Legacy prompt-side per-section cap (peer inbox / MCP descriptions). Tool
 *  outputs get a separate, larger budget at their own layer (8KB). */
export const EXTERNAL_PROMPT_MAX_CHARS = 4000;

/** Structured result of the security inspection (full-content detection + wrap
 *  decision), before any caller budget is applied. */
export interface SanitizedExternal {
  body: string;
  warning: string | null;
  hits: string[];
  mode: PromptInjectionMode;
  stripped: boolean;
}

/** Inspect the FULL content (never only a truncated prefix) and decide whether
 *  to keep it, strip it, or pass it through under the current injection mode. */
export function sanitizeExternalContent(
  content: string,
  source: string,
  mode: PromptInjectionMode = currentMode,
): SanitizedExternal {
  if (mode === "off") return { body: content, warning: null, hits: [], mode, stripped: false };
  const hits = detectInjection(content);
  if (hits.length === 0) return { body: content, warning: null, hits: [], mode, stripped: false };
  const warning = `⚠️ [Prompt-injection attempt suspected in ${source}; content stripped] (signals: ${hits.join(", ")})`;
  if (mode === "strip") return { body: "", warning, hits, mode, stripped: true };
  return { body: content, warning, hits, mode, stripped: false };
}

/** Format structured sanitized content in the [UNTRUSTED] boundary. */
export function formatSanitizedExternal(source: string, result: SanitizedExternal): string {
  if (result.mode === "off") return result.body;
  const header = `[UNTRUSTED (${source})]`;
  if (result.stripped) return `${header}\n${result.warning ?? ""}\n[/UNTRUSTED]`;
  return result.warning
    ? `${header}\n${result.body}\n${result.warning}\n[/UNTRUSTED]`
    : `${header}\n${result.body}\n[/UNTRUSTED]`;
}

/**
 * Sanitize untrusted external content before it enters the model context.
 * - "tag": wrap in [UNTRUSTED (source)] boundary; on injection hit, warn (content kept).
 * - "strip": on injection hit, drop the content entirely, keep only the warning.
 * - "off": passthrough.
 *
 * Security inspection is always over the full content. Length budgeting is a
 * separate, caller-owned concern: pass `maxChars` where a prompt-side cap is
 * wanted; otherwise the caller applies its own budget (e.g. 8KB tool output or
 * MCP paging). A truncation marker is added when a caller cap actually cuts.
 */
export function sanitizeExternal(
  content: string,
  source: string,
  mode: PromptInjectionMode = currentMode,
  opts: { maxChars?: number } = {},
): string {
  if (mode === "off") return content;
  const inspected = sanitizeExternalContent(content, source, mode);
  let body = inspected.stripped ? "" : inspected.body;
  const max = opts.maxChars;
  if (!inspected.stripped && typeof max === "number" && Number.isFinite(max) && max >= 0 && body.length > max) {
    body = body.slice(0, max) + `\n... [truncated ${body.length - max} chars]`;
  }
  return formatSanitizedExternal(source, { ...inspected, body });
}
