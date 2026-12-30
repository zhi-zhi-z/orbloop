// Bounded MCP result formatting + in-memory paging.
//
// MCP results are untrusted third-party data. Injection inspection is done on
// the FULL serialized result (see security/injection-guard.ts); this module owns
// only the context-window budget. Results larger than the normal tool-output cap
// (8KB) are cached by result id and exposed through the companion
// `orbloop:mcp_read_result` tool, so nothing is silently unrecoverable.
import { randomUUID } from "node:crypto";
import {
  formatSanitizedExternal, sanitizeExternalContent,
  type PromptInjectionMode, type SanitizedExternal,
} from "../security/injection-guard.js";
import { TOOL_OUTPUT_MAX_CHARS, toolOutputBudgetChars } from "../tools/output.js";
import type { ToolDefinition } from "../types/tools.js";

/** Page output budget = ordinary tool cap, so ToolBatch's sanitizeToolOutput does
 *  not truncate the paging footer/result id a second time. The cap is a token
 *  budget expressed in chars (see tools/output.ts): `page` and
 *  `formatMcpResultForTool` clamp it per body so a CJK page cannot exceed it. */
export const MCP_RESULT_MAX_CHARS = TOOL_OUTPUT_MAX_CHARS;

/** Chars this body may occupy on one page (char ceiling ∧ token budget). */
function pageBudget(body: string): number {
  return Math.min(MCP_RESULT_MAX_CHARS, toolOutputBudgetChars(body));
}
export const MCP_READ_RESULT_FQN = "orbloop:mcp_read_result";
export const MCP_READ_RESULT_DESCRIPTION = "Read the next page of a truncated MCP tool result. Use the result_id and offset shown in the [OrbLoop MCP paging] footer; this reads from cache and does not call the MCP server again.";
export const MCP_READ_RESULT_PARAMETERS: ToolDefinition["parameters"] = [
  { name: "result_id", type: "string", description: "result_id from the MCP paging footer", required: true },
  { name: "offset", type: "number", description: "0-based character offset to continue from", required: false },
];

export function serializeMcpResult(result: unknown): string {
  try { return JSON.stringify(result ?? null) as string; } catch { return String(result); }
}

export interface McpResultEntry {
  id: string;
  source: string;
  toolName: string;
  body: string;
  warning: string | null;
  mode: PromptInjectionMode;
  totalLength: number;
  createdAt: number;
}

export interface McpResultPage {
  output: string;
  resultId: string;
  offset: number;
  endOffset: number;
  totalLength: number;
  nextOffset: number | null;
  truncated: boolean;
}

export interface McpResultStoreOptions {
  maxEntries?: number;
  maxTotalChars?: number;
  ttlMs?: number;
  now?: () => number;
}

/** Bounded LRU-ish cache (insertion-order eviction) of full MCP result bodies. */
export class McpResultStore {
  private readonly entries = new Map<string, McpResultEntry>();
  private totalChars = 0;
  private readonly maxEntries: number;
  private readonly maxTotalChars: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: McpResultStoreOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 32;
    this.maxTotalChars = opts.maxTotalChars ?? 2_000_000;
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  get size(): number { return this.entries.size; }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, entry] of this.entries) {
      if (entry.createdAt < cutoff) {
        this.entries.delete(id);
        this.totalChars -= entry.body.length;
      }
    }
  }

  put(source: string, toolName: string, sanitized: SanitizedExternal): McpResultEntry | null {
    const body = sanitized.stripped ? "" : sanitized.body;
    if (!body || body.length > this.maxTotalChars) return null;
    this.prune();
    while (this.entries.size >= this.maxEntries || this.totalChars + body.length > this.maxTotalChars) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const old = this.entries.get(oldest)!;
      this.entries.delete(oldest);
      this.totalChars -= old.body.length;
    }
    const entry: McpResultEntry = {
      id: randomUUID(), source, toolName, body,
      warning: sanitized.warning, mode: sanitized.mode,
      totalLength: body.length, createdAt: this.now(),
    };
    this.entries.set(entry.id, entry);
    this.totalChars += body.length;
    return entry;
  }

  get(id: string): McpResultEntry | null {
    this.prune();
    return this.entries.get(id) ?? null;
  }

  page(id: string, offset = 0, maxOutputChars = MCP_RESULT_MAX_CHARS): McpResultPage | null {
    const entry = this.get(id);
    if (!entry) return null;
    return renderMcpPage(entry, offset, Math.min(maxOutputChars, pageBudget(entry.body)));
  }
}

function normalizeOffset(body: string, raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  let offset = Math.min(body.length, Math.floor(raw));
  // Do not start a page on a low surrogate (split from its high surrogate).
  if (offset > 0 && offset < body.length) {
    const code = body.charCodeAt(offset);
    if (code >= 0xdc00 && code <= 0xdfff) offset -= 1;
  }
  return offset;
}

function safeEnd(body: string, start: number, end: number): number {
  let safe = end;
  if (safe < body.length && safe - start > 1) {
    const code = body.charCodeAt(safe - 1);
    if (code >= 0xd800 && code <= 0xdbff) safe -= 1;
  }
  return safe;
}

function pagingFooter(entry: McpResultEntry, start: number, end: number): string {
  const total = entry.totalLength;
  if (start === 0 && end >= total) return "";
  if (start >= total) {
    return `\n[OrbLoop MCP paging: offset ${start} is at/after the end of this result (${total} chars).]`;
  }
  if (end >= total) {
    return `\n[OrbLoop MCP paging: chars ${start}-${end} of ${total} — end of result.]`;
  }
  return `\n[OrbLoop MCP paging: chars ${start}-${end} of ${total}. Continue with tool ${MCP_READ_RESULT_FQN} result_id="${entry.id}" offset=${end}.]`;
}

/** Render a bounded page; total output (wrapper + footer) stays <= maxOutputChars. */
function renderMcpPage(entry: McpResultEntry, rawOffset: number, maxOutputChars = MCP_RESULT_MAX_CHARS): McpResultPage {
  const total = entry.totalLength;
  const start = normalizeOffset(entry.body, rawOffset);
  const budget = Math.max(1, Math.floor(maxOutputChars));
  if (start >= total) {
    return { output: pagingFooter(entry, start, start).trimStart(), resultId: entry.id, offset: start, endOffset: start, totalLength: total, nextOffset: null, truncated: true };
  }
  let end = Math.min(total, start + budget);
  let output = "";
  for (let i = 0; i < 8; i++) {
    end = safeEnd(entry.body, start, end);
    const chunk = entry.body.slice(start, end);
    const wrapped = entry.mode === "off"
      ? chunk
      : formatSanitizedExternal(entry.source, { body: chunk, warning: entry.warning, hits: [], mode: entry.mode, stripped: false });
    output = wrapped + pagingFooter(entry, start, end);
    if (output.length <= budget || end <= start + 1) break;
    end = Math.max(start + 1, end - (output.length - budget));
  }
  const nextOffset = end < total ? end : null;
  return { output, resultId: entry.id, offset: start, endOffset: end, totalLength: total, nextOffset, truncated: nextOffset !== null || start > 0 };
}

function uncachedHead(source: string, sanitized: SanitizedExternal, maxChars: number): string {
  const total = sanitized.body.length;
  const marker = `\n... [MCP result too large to page: ${total} chars exceeds cache limit; showing first ${Math.max(0, maxChars - 240)} chars — narrow the tool call]`;
  const head = sanitized.body.slice(0, Math.max(0, maxChars - 240));
  return formatSanitizedExternal(source, { ...sanitized, body: head + marker });
}

/** Format one MCP tool result for the model: full if it fits, else first page +
 *  a paging handle. Injection detection is always over the complete result. */
export function formatMcpResultForTool(
  serverName: string,
  toolName: string,
  result: unknown,
  store: McpResultStore,
): string {
  const source = `mcp:${serverName}`;
  const text = serializeMcpResult(result);
  const sanitized = sanitizeExternalContent(text, source);
  // Budget the FINAL formatted output (wrapper + warning + body) against the
  // char ceiling AND the token budget: a 7.95KB CJK body fits the char cap but
  // costs 4x the tokens, so it must page instead of blowing the turn budget.
  const full = formatSanitizedExternal(source, sanitized);
  const budget = Math.min(MCP_RESULT_MAX_CHARS, toolOutputBudgetChars(full));
  if (full.length <= budget) return full;
  const entry = store.put(source, toolName, sanitized);
  if (!entry) return uncachedHead(source, sanitized, pageBudget(sanitized.body));
  return renderMcpPage(entry, 0, pageBudget(entry.body)).output;
}

export interface McpPageReadResult { success: boolean; output: string; error?: string }

/** Executor body for the companion `orbloop:mcp_read_result` tool. */
export function readMcpResultPage(store: McpResultStore, resultId: unknown, offset: unknown): McpPageReadResult {
  const id = String(resultId ?? "").trim();
  if (!id) return { success: false, output: "", error: "result_id is required." };
  const page = store.page(id, Number(offset ?? 0), MCP_RESULT_MAX_CHARS);
  if (!page) return { success: false, output: "", error: "MCP result handle not found or expired; call the original MCP tool again." };
  return { success: true, output: page.output };
}
