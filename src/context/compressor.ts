// =============================================================================
// Context Compressor — 2-layer compression pipeline
//
// Layer 1: Tool Result Budget (hard truncation of large results)
// Layer 2: Snip Compact (dropping old conversation turns)
// =============================================================================

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FormattedMessage } from "../types/messages.js";
import { estimateTokenCount } from "../llm/token-counter.js";
import { dataPath } from "../data-home.js";
import { SUMMARY_TAG } from "../session/history-budget.js";
import { textOf } from "../llm/content-text.js";

// ---- Layer 1: Tool Result Budget -------------------------------------------

export interface TruncationResult {
  content: string;
  truncated: boolean;
  originalLength: number;
  newLength: number;
  summary: string;
}

/**
 * Truncate tool output based on content type.
 * Preserves head + tail, inserts truncation marker.
 */
export function truncateToolResult(
  output: string,
  kind: "file" | "command" | "list" | "generic",
): TruncationResult {
  const originalLength = output.length;
  let content = output;
  let truncated = false;
  let summary = "";

  switch (kind) {
    case "file": {
      const lines = output.split("\n");
      if (lines.length > 200) {
        const head = lines.slice(0, 100);
        const tail = lines.slice(-20);
        const dropped = lines.length - 120;
        content = [
          ...head,
          `[... ${dropped} lines truncated ...]`,
          ...tail,
        ].join("\n");
        truncated = true;
        summary = `${dropped} lines truncated`;
      }
      break;
    }

    case "command": {
      if (output.length > 5000) {
        const head = output.slice(0, 3000);
        const tail = output.slice(-1000);
        const dropped = output.length - 4000;
        content = `${head}\n[... ${dropped} chars truncated ...]\n${tail}`;
        truncated = true;
        summary = `${dropped} chars truncated`;
      }
      break;
    }

    case "list": {
      const items = output.split("\n").filter((l) => l.trim());
      if (items.length > 50) {
        const head = items.slice(0, 30);
        const tail = items.slice(-10);
        content = [...head, `[... ${items.length - 40} items truncated ...]`, ...tail].join("\n");
        truncated = true;
        summary = `${items.length - 40} items truncated`;
      }
      break;
    }

    default:
      // Generic: truncate at 100KB
      if (output.length > 100_000) {
        content = output.slice(0, 80_000) + `\n[... ${output.length - 100_000} bytes truncated ...]\n` + output.slice(-20_000);
        truncated = true;
        summary = `${output.length - 100_000} bytes truncated`;
      }
      break;
  }

  return {
    content,
    truncated,
    originalLength,
    newLength: content.length,
    summary,
  };
}

/**
 * Auto-detect the kind of tool output based on tool FQN.
 */
export function detectResultKind(toolFqn: string): "file" | "command" | "list" | "generic" {
  if (toolFqn.includes(":read") || toolFqn.includes(":cat")) return "file";
  if (toolFqn.includes(":bash") || toolFqn.includes(":shell") || toolFqn.includes(":exec")) return "command";
  if (toolFqn.includes(":list") || toolFqn.includes(":ls") || toolFqn.includes(":find") || toolFqn.includes(":search")) return "list";
  return "generic";
}

// ---- Layer 2: Snip Compact ------------------------------------------------

export interface SnipResult {
  messages: FormattedMessage[];
  snippedCount: number;
  summary: string;
  /** Boundary marker inserted where messages were snipped */
  boundaryIndex: number;
}

/**
 * Compact conversation history by dropping the oldest text-only turns.
 * Preserves: system messages, recent tool chains, most recent messages.
 */
export function compactHistory(
  messages: FormattedMessage[],
  maxMessages: number,
): SnipResult {
  if (messages.length <= maxMessages) {
    return { messages, snippedCount: 0, summary: "", boundaryIndex: -1 };
  }

  // Strategy: keep system messages + last N messages
  // Drop from the middle (oldest non-system messages)

  const systemMessages = messages.filter((m) => m.role === "system");
  const nonSystemMessages = messages.filter((m) => m.role !== "system");

  const toDrop = nonSystemMessages.length - (maxMessages - systemMessages.length);

  if (toDrop <= 0) {
    return { messages, snippedCount: 0, summary: "", boundaryIndex: -1 };
  }

  // Preserve the most recent messages, drop from the front
  const keepMessages = nonSystemMessages.slice(toDrop);
  const droppedMessages = nonSystemMessages.slice(0, toDrop);

  // Build a summary of what was dropped
  const turnRange = droppedMessages.length > 0
    ? `${droppedMessages.length} messages`
    : "";

  const boundaryMarker: FormattedMessage = {
    role: "system",
    content: `[Context compressed: ${turnRange} removed. Summary: ${buildDropSummary(droppedMessages)}]`,
  };

  const result = [
    ...systemMessages,
    boundaryMarker,
    ...keepMessages,
  ];

  return {
    messages: result,
    snippedCount: toDrop,
    summary: buildDropSummary(droppedMessages),
    boundaryIndex: systemMessages.length,
  };
}

function buildDropSummary(messages: FormattedMessage[]): string {
  if (messages.length === 0) return "No messages dropped";

  const userMsgs = messages.filter((m) => m.role === "user");
  const toolMsgs = messages.filter((m) => m.role === "tool");

  const parts: string[] = [];
  if (userMsgs.length > 0) parts.push(`${userMsgs.length} user messages`);
  if (toolMsgs.length > 0) parts.push(`${toolMsgs.length} tool results`);

  // Sample first user message as context
  if (userMsgs[0]) {
    parts.push(`(e.g., "${textOf(userMsgs[0].content).slice(0, 80)}...")`);
  }

  return parts.join(", ");
}

// ---- Summarize (L5 write-side gate) ---------------------------------------

/** Hard cap for a stored summary — a chatty summarizer must not grow it. */
export const SUMMARY_MAX_CHARS = 1200;

const SUMMARY_TRUNCATED_MARK = "\n…（摘要已截断，可对原文使用 history search 查回）";

/** Cap a generated summary at {@link SUMMARY_MAX_CHARS}, keeping a visible
 *  marker (and the `history search` pointer) when something was cut. */
export function capSummary(text: string): string {
  const t = String(text ?? "");
  if (t.length <= SUMMARY_MAX_CHARS) return t;
  return t.slice(0, SUMMARY_MAX_CHARS - SUMMARY_TRUNCATED_MARK.length) + SUMMARY_TRUNCATED_MARK;
}

/** A summary row is a SYSTEM row carrying SUMMARY_TAG (nothing else counts). */
export function isSummaryRow(m: { role?: string; content?: unknown } | null | undefined): boolean {
  return !!m && m.role === "system" && typeof m.content === "string" && m.content.includes(SUMMARY_TAG);
}

/**
 * Find the first index of a safe tail window. Opening the kept history on a
 * tool result (whose call was dropped) or on a user turn that follows an
 * unresolved tool-call assistant produces a request the provider rejects.
 */
export function findSafeBoundary(messages: FormattedMessage[], keepLast: number): number {
  if (messages.length === 0) return 0;
  let start = Math.max(0, messages.length - Math.max(0, keepLast));
  while (start < messages.length) {
    const cur = messages[start];
    const prev = start > 0 ? messages[start - 1] : undefined;
    const orphanedTool = cur?.role === "tool";
    const afterUnresolvedCall =
      cur?.role === "user" &&
      prev?.role === "assistant" &&
      Array.isArray(prev.toolCalls) &&
      prev.toolCalls.length > 0;
    if (!orphanedTool && !afterUnresolvedCall) break;
    start++;
  }
  if (start >= messages.length) start = messages.length - 1;
  return start;
}

export interface SummarizeResult {
  messages: FormattedMessage[];
  /** How many old messages were condensed/dropped. */
  summarizedCount: number;
  /** true when the summarizer failed/returned empty and we snipped instead. */
  fallback: boolean;
  summary: string;
}

/** Flatten old messages into the summarizer payload, capped head+tail. */
function buildSummaryPayload(old: FormattedMessage[], cap: number): string {
  const full = old.map((m) => `[${m.role}] ${textOf(m.content)}`).join("\n");
  if (full.length <= cap) return full;
  const side = Math.max(1, Math.floor(cap * 0.45));
  const head = full.slice(0, side);
  const tail = full.slice(-side);
  return `${head}\n\n[... 中间 ${old.length} 条已省略 ...]\n\n${tail}`;
}

/**
 * L5: condense the old segment into ONE SUMMARY_TAG system row, keeping a
 * contiguous safe tail. Any pre-existing summary rows are replaced (never
 * appended), so repeated compaction cannot degrade into "summary of summaries".
 * A summarizer failure falls back to a plain snip that still shrinks history.
 */
export async function summarizeHistory(
  messages: FormattedMessage[],
  summarizer: (text: string) => Promise<string>,
  opts: { keepLast?: number; totalCap?: number } = {},
): Promise<SummarizeResult> {
  const keepLast = opts.keepLast ?? 12;
  const totalCap = opts.totalCap ?? 60_000;

  const baseSystem = messages[0]?.role === "system" && !isSummaryRow(messages[0]) ? messages[0] : null;
  const body = messages.filter((m) => !isSummaryRow(m));
  if (baseSystem && body[0] === baseSystem) body.shift();

  if (body.length <= keepLast) {
    return { messages, summarizedCount: 0, fallback: false, summary: "" };
  }

  const boundary = findSafeBoundary(body, keepLast);
  const old = body.slice(0, boundary);
  const tail = body.slice(boundary);
  if (old.length === 0) {
    return { messages, summarizedCount: 0, fallback: false, summary: "" };
  }

  const snipFallback = (): SummarizeResult => {
    const boundaryMarker: FormattedMessage = {
      role: "system",
      content: `[Context compressed: ${old.length} messages removed. Summary: ${buildDropSummary(old)}]`,
    };
    return {
      messages: [...(baseSystem ? [baseSystem] : []), boundaryMarker, ...tail],
      summarizedCount: old.length,
      fallback: true,
      summary: "",
    };
  };

  let raw = "";
  try {
    raw = String((await summarizer(buildSummaryPayload(old, totalCap))) ?? "");
  } catch {
    return snipFallback();
  }
  const trimmed = raw.trim();
  if (!trimmed) return snipFallback();

  const summary = capSummary(trimmed);
  const summaryRow: FormattedMessage = {
    role: "system",
    content: `[更早的 ${old.length} 条对话已压缩为以下摘要]\n${SUMMARY_TAG}\n${summary}`,
  };
  (summaryRow as FormattedMessage & { internal?: boolean }).internal = true;

  return {
    messages: [...(baseSystem ? [baseSystem] : []), summaryRow, ...tail],
    summarizedCount: old.length,
    fallback: false,
    summary,
  };
}

// ---- Check Pipeline --------------------------------------------------------

export interface CompressionResult {
  messages: FormattedMessage[];
  /** Whether any compression was applied */
  compressed: boolean;
  /** Description of what was done */
  description: string;
}

/**
 * Run the full compression pipeline on messages before an LLM call.
 * 1. Layer 1: Truncate oversized tool results
 * 2. Layer 2: Snip compact if still over token budget
 *
 * @param messages Current messages
 * @param estimatedTokens Estimated token count
 * @param maxTokens Model's maximum context tokens
 * @param compressThreshold Fraction of maxTokens that triggers compression (default 0.85)
 */
export function checkAndCompress(
  messages: FormattedMessage[],
  estimatedTokens: number,
  maxTokens: number,
  compressThreshold: number = 0.85,
  opts: { offloadDir?: string } = {},
): CompressionResult {
  let compressed = false;
  const descriptions: string[] = [];

  // Layer 1: Truncate tool results
  const layer1Messages = messages.map((msg, index) => {
    if (msg.role === "tool" && msg.content.length > 5000) {
      const kind = detectResultKind(msg.toolName ?? "generic");
      const truncated = truncateToolResult(msg.content, kind);
      if (truncated.truncated) {
        compressed = true;
        descriptions.push(`Truncated tool result: ${truncated.summary}`);
        let content = truncated.content;
        if (opts.offloadDir) {
          // Keep the FULL original on disk so the truncation is recoverable —
          // and say where, instead of silently losing the tail.
          const safe = (msg.toolCallId || `msg-${index}`).replace(/[^A-Za-z0-9_.-]/g, "_");
          const blobPath = join(opts.offloadDir, `blob-${safe}.txt`);
          try {
            mkdirSync(opts.offloadDir, { recursive: true });
            writeFileSync(blobPath, msg.content, "utf-8");
            content += `\n\n[完整输出已保存至 ${blobPath}]`;
          } catch { /* offload is best-effort — never break compression */ }
        }
        return { ...msg, content };
      }
    }
    return msg;
  });

  // Re-estimate after Layer 1: truncation may have freed a lot of room, and
  // deciding L2 on the pre-truncation number would snip turns although the
  // history now fits the budget.
  const afterL1Tokens = estimateTokenCount(layer1Messages as any);
  const threshold = maxTokens * compressThreshold;

  // Layer 2: Snip compact
  if (afterL1Tokens > threshold) {
    // Calculate how many messages to keep
    const avgTokensPerMsg = afterL1Tokens / Math.max(1, layer1Messages.length);
    const targetTokens = maxTokens * 0.7; // aim for 70% after compression
    const targetMsgCount = Math.floor(targetTokens / avgTokensPerMsg);

    const snipped = compactHistory(layer1Messages, Math.max(10, targetMsgCount));
    if (snipped.snippedCount > 0) {
      compressed = true;
      descriptions.push(`Compacted ${snipped.snippedCount} old messages`);
      return {
        messages: snipped.messages,
        compressed: true,
        description: descriptions.join("; "),
      };
    }
  }

  return {
    messages: layer1Messages,
    compressed,
    description: descriptions.join("; "),
  };
}

// =============================================================================
// Layer 3: Microcompact — Remove low-relevance tool results (Phase 4)
// =============================================================================

export interface MicrocompactResult {
  messages: FormattedMessage[];
  removedCount: number;
  removedIds: string[];
}

/**
 * Tokenize a task description into relevance keywords for L3.
 *
 * Latin text splits on whitespace/punctuation. CJK text carries no spaces, so
 * `split(/\s+/)` alone would turn a whole Chinese sentence into ONE token and
 * make every tool result irrelevant — L3 then silently does nothing. CJK is
 * therefore cut into overlapping bigrams (single chars as a fallback), mirroring
 * memory/storage.ts's tokenizer.
 */
export function tokenizeForRelevance(text: string): string[] {
  const lower = String(text || "").toLowerCase();
  const tokens: string[] = [];
  const words = lower.match(/[a-z0-9_]+/g) || [];
  for (const w of words) if (w.length > 1) tokens.push(w);

  const cjk = lower.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g)?.join("") || "";
  if (cjk.length > 1) {
    for (let i = 0; i < cjk.length - 1; i++) tokens.push(cjk.slice(i, i + 2));
  } else if (cjk.length === 1) {
    tokens.push(cjk);
  }
  return [...new Set(tokens)];
}

/**
 * L3: Microcompact — scan tool_result blocks, remove those with low relevance
 * to the current task description. Keeps results referenced by subsequent calls.
 */
export function microcompact(
  messages: FormattedMessage[],
  taskDescription: string,
  relevanceThreshold: number = 0.3,
): MicrocompactResult {
  const taskKeywords = tokenizeForRelevance(taskDescription);
  if (taskKeywords.length === 0) return { messages, removedCount: 0, removedIds: [] };

  const removedIds: string[] = [];
  const result: FormattedMessage[] = [];
  let removedCount = 0;

  // Find tool results that were referenced by later messages
  const referencedToolIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "assistant" || msg.role === "system") {
      for (const tid of messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)) {
        if (tid && msg.content.includes(tid)) referencedToolIds.add(tid);
      }
    }
  }

  for (const msg of messages) {
    if (msg.role === "tool" && msg.content.length > 200) {
      // Calculate relevance
      const contentLower = msg.content.toLowerCase();
      let relevance = 0;
      for (const kw of taskKeywords) {
        if (contentLower.includes(kw)) relevance += 1;
      }
      relevance /= Math.max(1, taskKeywords.length);

      // Keep if referenced or relevant
      const isReferenced = msg.toolCallId && referencedToolIds.has(msg.toolCallId);
      if (!isReferenced && relevance < relevanceThreshold) {
        const snippet = msg.content.slice(0, 100);
        result.push({
          ...msg,
          content: `[microcompact: tool result for ${msg.toolCallId ?? "unknown"} compressed. Original: ${snippet}...]`,
        });
        removedCount++;
        if (msg.toolCallId) removedIds.push(msg.toolCallId);
        continue;
      }
    }
    result.push(msg);
  }

  return { messages: result, removedCount, removedIds };
}

// =============================================================================
// Layer 4: Context Collapse — Group episodes into summary nodes (Phase 4)
// =============================================================================

export interface CollapsedEpisode {
  index: number;
  summary: string;
  originalRange: { start: number; end: number };
}

export interface CollapseResult {
  messages: FormattedMessage[];
  episodes: CollapsedEpisode[];
  collapsedCount: number;
}

/**
 * L4: Context Collapse — groups consecutive user→agent→tools→result→agent
 * episodes into summary nodes. Non-destructive: originals archived.
 */
export function contextCollapse(
  messages: FormattedMessage[],
  maxMessages: number,
): CollapseResult {
  if (messages.length <= maxMessages) {
    return { messages, episodes: [], collapsedCount: 0 };
  }

  const episodes = identifyEpisodes(messages);
  if (episodes.length === 0) return { messages, episodes: [], collapsedCount: 0 };

  // Collapse oldest episodes first until within limit
  const msgToDrop = messages.length - maxMessages;
  let collapsedCount = 0;
  const collapsedEpisodes: CollapsedEpisode[] = [];

  for (const ep of episodes) {
    if (collapsedCount >= msgToDrop / 3) break; // Don't collapse more than needed

    const summary = buildEpisodeSummary(messages.slice(ep.start, ep.end + 1));
    collapsedEpisodes.push({
      index: ep.start,
      summary,
      originalRange: { start: ep.start, end: ep.end },
    });
    collapsedCount += ep.end - ep.start + 1;
  }

  // Build result with collapsed episodes
  const result: FormattedMessage[] = [];
  let cursor = 0;
  for (const ep of collapsedEpisodes) {
    // Add messages before this episode
    while (cursor < ep.originalRange.start) {
      result.push(messages[cursor]);
      cursor++;
    }
    // Add collapsed summary
    result.push({
      role: "system",
      content: `[Context Collapse: ${ep.summary}]`,
    });
    cursor = ep.originalRange.end + 1;
  }
  // Add remaining messages
  while (cursor < messages.length) {
    result.push(messages[cursor]);
    cursor++;
  }

  return { messages: result, episodes: collapsedEpisodes, collapsedCount };
}

interface Episode {
  start: number;
  end: number;
}

function identifyEpisodes(messages: FormattedMessage[]): Episode[] {
  const episodes: Episode[] = [];
  let epStart = -1;

  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      if (epStart >= 0) {
        episodes.push({ start: epStart, end: i - 1 });
      }
      epStart = i;
    }
  }
  if (epStart >= 0 && epStart < messages.length) {
    episodes.push({ start: epStart, end: messages.length - 1 });
  }

  return episodes;
}

function buildEpisodeSummary(messages: FormattedMessage[]): string {
  const userMsg = messages.find((m) => m.role === "user");
  const assistantMsgs = messages.filter((m) => m.role === "assistant");
  const toolCount = messages.filter((m) => m.role === "tool").length;

  const userText = userMsg ? userMsg.content.slice(0, 80) : "unknown request";
  const result = assistantMsgs.length > 0
    ? assistantMsgs[assistantMsgs.length - 1].content.slice(0, 100)
    : "no response";

  return `User asked "${userText}", ${toolCount} tool(s) called, result: "${result}"`;
}

// =============================================================================
// Layer 5: Auto-Compact — LLM-powered conversation summarization (Phase 4)
//
// Originals are archived to <dataHome>/context-archive/<day>.jsonl before the
// summary replaces them — the same non-destructive guarantee L4 gives.
// =============================================================================

export interface AutoCompactResult {
  messages: FormattedMessage[];
  summary: string;
  originalMessageCount: number;
  compactedMessageCount: number;
}

/** Best-effort archive of the pre-compaction messages. Never blocks L5. */
function archiveOriginalMessages(messages: FormattedMessage[]): void {
  try {
    const dir = dataPath("context-archive");
    mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    appendFileSync(
      join(dir, `compact-${day}.jsonl`),
      JSON.stringify({ archivedAt: Date.now(), messageCount: messages.length, messages }) + "\n",
      "utf-8",
    );
  } catch {
    /* archival is best-effort — compaction must still proceed */
  }
}

/**
 * L5: Auto-Compact — calls lightweight LLM to summarize conversation.
 * This is the most expensive layer; only triggers when L1-L4 have all failed
 * and context is at 95% capacity.
 */
export async function autoCompact(
  messages: FormattedMessage[],
  provider: { call: (params: any) => AsyncGenerator<{ type: string; delta?: string }> },
): Promise<AutoCompactResult> {
  const originalCount = messages.length;
  archiveOriginalMessages(messages);
  const conversationText = messages
    .map((m) => `[${m.role}] ${m.content.slice(0, 500)}`)
    .join("\n");

  const compactPrompt = `Condense the following conversation into a compact summary. Preserve ALL key decisions, constraints, tool outputs, and user preferences. Remove redundant reasoning and repeated attempts. Format as a system message that can stand alone.

## Conversation
${conversationText.slice(0, 8000)}

## Compact Summary`;

  let summary = "";
  try {
    const stream = provider.call({
      messages: [{ role: "user", content: compactPrompt }],
      temperature: 0.1,
      maxTokens: 2000,
    });

    for await (const chunk of stream) {
      if (chunk.type === "text_delta" && chunk.delta) {
        summary += chunk.delta;
      }
    }
  } catch {
    // LLM call failed — fall back to simple concatenation
    summary = messages
      .filter((m) => m.role === "user" || m.role === "system")
      .map((m) => m.content.slice(0, 200))
      .join(" | ");
  }

  return {
    messages: [
      { role: "system", content: `[Auto-Compacted Conversation]\n${summary || "Compaction failed."}` },
    ],
    summary,
    originalMessageCount: originalCount,
    compactedMessageCount: 1,
  };
}
