// =============================================================================
// LLM Types — Standardized chunk types for the provider abstraction
// All vendor-specific formats are translated to these types.
// =============================================================================

// ---- Chunk ------------------------------------------------------------------

type ChunkType =
  | "text_delta"
  | "tool_use_start"
  | "tool_use_delta"
  | "tool_use_stop"
  | "finish"
  | "usage";

export interface TextDeltaChunk {
  type: "text_delta";
  delta: string;
  index: number;
}

export interface ToolUseStartChunk {
  type: "tool_use_start";
  id: string;
  name: string;
  index: number;
}

export interface ToolUseDeltaChunk {
  type: "tool_use_delta";
  id: string;
  delta: string; // JSON fragment
}

export interface ToolUseStopChunk {
  type: "tool_use_stop";
  id: string;
  name: string;
  /** Parsed JSON arguments */
  parsedArgs?: Record<string, unknown>;
  /** Raw JSON string before parsing */
  rawArgs: string;
}

export interface UsageChunk {
  type: "usage";
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Provider-reported prefix-cache hit tokens (DeepSeek / OpenAI). */
  cacheHitTokens?: number;
  /** Provider-reported cache-miss tokens, when the provider exposes it. */
  cacheMissTokens?: number;
}

/**
 * Terminal chunk: the provider's own reason for ending this completion.
 * Emitted once per stream, after the deltas. Without it an empty reply is
 * indistinguishable from a clipped one (issue #57: finishReason "stop" with a
 * full max_tokens of invisible reasoning).
 */
export interface FinishChunk {
  type: "finish";
  finishReason: "stop" | "tool_calls" | "length" | "error";
}

export type LlmChunk =
  | TextDeltaChunk
  | ToolUseStartChunk
  | ToolUseDeltaChunk
  | ToolUseStopChunk
  | FinishChunk
  | UsageChunk;

// ---- Call Params ------------------------------------------------------------

/** How to ask the provider to handle reasoning/thinking tokens. */
export type ThinkingMode = "auto" | "disabled" | "enabled";

export interface LlmCallParams {
  messages: LlmMessage[];
  tools?: LlmTool[];
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  /** Force tool use behavior */
  toolChoice?: "auto" | "any" | "none";
  /**
   * Thinking/reasoning control. "auto" preserves the provider default (and the
   * legacy rule: DeepSeek disables thinking when tools are present). "disabled"
   * must be honored even without tools; "enabled" explicitly asks for it.
   */
  thinking?: ThinkingMode;
  /** Abort signal for cancellation */
  signal?: AbortSignal;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | LlmContentBlock[];
  toolCallId?: string;
  name?: string;
  /** Tool calls made by assistant (required by OpenAI before tool responses) */
  toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

type LlmContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string };

export interface LlmTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

// ---- Call Result ------------------------------------------------------------

interface LlmCallResult {
  text: string;
  toolCalls: ParsedToolCall[];
  finishReason: "stop" | "tool_calls" | "length" | "error";
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

// ---- Error Classification ---------------------------------------------------

// The verdict comes from ONE table (src/llm/error-classify.ts): the same kind is
// written to the transcript as `code=…` and rendered on screen, so the two can
// no longer disagree about one failure (issue #79).
import type { ModelErrorKind } from "./error-classify.js";

export interface LlmError {
  kind: ModelErrorKind;
  message: string;
  statusCode?: number;
  /** True when re-sending the SAME request can plausibly succeed. */
  retryable: boolean;
  /** Same-request retries this class may spend (D1; 0 = never re-sent). */
  sameRequestRetries: number;
  raw?: unknown;
}
