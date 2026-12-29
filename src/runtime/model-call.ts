// =============================================================================
// Model call — extracted from queryLoop (Phase 3).
//
// Owns one provider stream lifecycle: AbortController registration, streaming
// text/tool/usage accumulation, abort detection (thrown error OR cleanly-ended
// aborted stream), token/cache logs, per-call telemetry, transcript event,
// persistent usage totals and autonomous token accounting.
//
// UI rendering, event emission and persistence are injected callbacks so this
// module stays testable/order-preserving while queryLoop no longer manages
// abortCurrent for the REASON phase.
// =============================================================================

import { desanitizeToolName } from "../llm/tool-converter.js";

interface ModelCallUsageChunk {
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

interface ModelCallCallbacks {
  /** Called after a normal stream end, before token/cache summary logs. */
  onStreamComplete: () => void;
  onTextDelta: (delta: string) => void;
  onToolUseStart: (id: string, name: string) => void;
  onToolUseStop: (id: string, name: string, args: any) => void;
  onUsage: (usage: ModelCallUsageChunk) => void;
  onTokenSummary: (tokens: number) => void;
  onCacheSummary: (hitTokens: number, missTokens: number) => void;
}

export interface ModelCallInput {
  provider: any;
  messages: any[];
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  thinking: any;
  tools?: any[];
  toolChoice?: any;
  prefixHash: string;
  isAutonomous: boolean;
  autonomousTokens: number;
  /** Register/clear the Ctrl+C abort hook for the active REASON call. */
  setAbortCurrent: (fn: (() => void) | null) => void;
  isGlobalAborted: () => boolean;
  callbacks: ModelCallCallbacks;
  logEvent: (type: string, payload: any) => void;
  telemetry: { recordLlmCall: (usage: any) => void };
  persistentUsage: any;
  persistUsageMeta: () => void;
  /** Test seam for deterministic durations. */
  now?: () => number;
  /** Explicit per-call timeout in ms (combined with the user abort signal). 0/undefined = no timer. */
  timeoutMs?: number;
}

interface ModelCallSuccess {
  aborted: false;
  turnText: string;
  toolCalls: any[];
  turnUsage: any;
  /** Provider's terminal reason; derived from the calls when it sent none. */
  finishReason: "stop" | "tool_calls" | "length" | "error";
  llmMs: number;
  autonomousTokens: number;
}

interface ModelCallAborted {
  aborted: true;
}

export type ModelCallResult = ModelCallSuccess | ModelCallAborted;

export async function runModelCall(input: ModelCallInput): Promise<ModelCallResult> {
  const now = input.now ?? Date.now;
  // AbortController for Ctrl+C interrupt.
  const ac = new AbortController();
  input.setAbortCurrent(() => ac.abort());
  const timeoutMs = input.timeoutMs ?? 0;
  const timeoutAc = new AbortController();
  const timeoutTimer = timeoutMs > 0 ? setTimeout(() => timeoutAc.abort(), timeoutMs) : null;
  const combinedSignal = timeoutMs > 0 ? AbortSignal.any([ac.signal, timeoutAc.signal]) : ac.signal;
  const timedOutError = () => {
    const err: any = new Error(`LLM call timed out after ${timeoutMs}ms`);
    err.name = "TimeoutError";
    err.code = "ETIMEDOUT";
    return err;
  };

  let turnText = "";
  const toolCalls: any[] = [];
  let providerFinishReason: ModelCallSuccess["finishReason"] | undefined;
  let turnTokens = 0, turnPromptTokens = 0, turnCompletionTokens = 0, turnCacheHitTokens = 0, turnCacheMissTokens = 0;

  try {
    const llmStart = now();
    const s = input.provider.call({
      messages: input.messages,
      systemPrompt: input.systemPrompt,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      thinking: input.thinking,
      tools: input.tools && input.tools.length > 0 ? input.tools : undefined,
      toolChoice: input.toolChoice ?? "auto",
      signal: combinedSignal,
    });
    try {
      for await (const c of s) {
        if (c.type === "text_delta") {
          const d = (c as any).delta ?? "";
          turnText += d;
          input.callbacks.onTextDelta(d);
        }
        if (c.type === "tool_use_start") {
          const id = String((c as any).id ?? "");
          const name = desanitizeToolName(String((c as any).name ?? ""));
          input.callbacks.onToolUseStart(id, name);
        }
        if (c.type === "tool_use_stop" && (c as any).parsedArgs) {
          const id = String((c as any).id ?? "");
          const name = desanitizeToolName(String((c as any).name ?? ""));
          const args = (c as any).parsedArgs;
          toolCalls.push({ id, name, args });
          input.logEvent("TOOL_CALL", { id, name, args });
          input.callbacks.onToolUseStop(id, name, args);
        }
        if (c.type === "finish") {
          // Keep the provider's own verdict: an empty reply with "stop" is the
          // #57 signature, and only the provider can say it was "length".
          providerFinishReason = c.finishReason;
        }
        if (c.type === "usage") {
          const totalTokens = (c as any).totalTokens || 0;
          const promptTokens = (c as any).promptTokens ?? 0;
          const completionTokens = (c as any).completionTokens ?? 0;
          const cacheHitTokens = (c as any).cacheHitTokens ?? 0;
          const cacheMissTokens = (c as any).cacheMissTokens ?? 0;
          turnTokens += totalTokens;
          turnPromptTokens += promptTokens;
          turnCompletionTokens += completionTokens;
          turnCacheHitTokens += cacheHitTokens;
          turnCacheMissTokens += cacheMissTokens;
          input.callbacks.onUsage({ totalTokens, promptTokens, completionTokens, cacheHitTokens, cacheMissTokens });
        }
      }
    } catch (e2: any) {
      if (timeoutMs > 0 && timeoutAc.signal.aborted && !ac.signal.aborted) {
        input.setAbortCurrent(null);
        throw timedOutError();
      }
      const aborted = ac.signal.aborted || e2?.name === "AbortError" || e2?.name === "APIUserAbortError"
        || (typeof e2?.message === "string" && /aborted/i.test(e2.message));
      if (aborted) {
        input.setAbortCurrent(null);
        return { aborted: true };
      }
      throw e2;
    }

    if (timeoutMs > 0 && timeoutAc.signal.aborted && !ac.signal.aborted) {
      input.setAbortCurrent(null);
      throw timedOutError();
    }

    // Some SDK/stream paths end the iterator cleanly when the signal aborts
    // instead of throwing. Treat that as an interrupt too, so a cancelled turn
    // never proceeds into tool execution / another loop iteration.
    if (ac.signal.aborted || input.isGlobalAborted()) {
      input.setAbortCurrent(null);
      return { aborted: true };
    }

    // Normal completion: old order was p("\n") then abortCurrent = null.
    input.callbacks.onStreamComplete();
    input.setAbortCurrent(null);

    const llmMs = now() - llmStart;
    if (turnTokens > 0) input.callbacks.onTokenSummary(turnTokens);
    if (turnCacheHitTokens > 0) input.callbacks.onCacheSummary(turnCacheHitTokens, turnCacheMissTokens);

    const turnUsage = turnTokens > 0 ? {
      promptTokens: turnPromptTokens,
      completionTokens: turnCompletionTokens,
      totalTokens: turnTokens,
      ...(turnCacheHitTokens > 0 ? { cacheHitTokens: turnCacheHitTokens } : {}),
      ...(turnCacheMissTokens > 0 ? { cacheMissTokens: turnCacheMissTokens } : {}),
    } : undefined;

    input.telemetry.recordLlmCall({
      promptTokens: turnPromptTokens,
      completionTokens: turnCompletionTokens,
      totalTokens: turnTokens,
      cacheHitTokens: turnCacheHitTokens,
      cacheMissTokens: turnCacheMissTokens,
      durationMs: llmMs,
    });
    // Derived fallback only for providers that never send a finish chunk: the
    // call shape still tells tool_calls apart from a plain stop.
    const resolvedFinishReason: ModelCallSuccess["finishReason"] = providerFinishReason
      ?? (toolCalls.length > 0 ? "tool_calls" : "stop");

    input.logEvent("LLM_RESPONSE_COMPLETE", { fullText: turnText, finishReason: resolvedFinishReason, prefixHash: input.prefixHash, ...(turnUsage ? { usage: turnUsage } : {}) });

    if (turnUsage) {
      const pu = input.persistentUsage;
      pu.cumulative = pu.cumulative
        ? {
            promptTokens: pu.cumulative.promptTokens + turnUsage.promptTokens,
            completionTokens: pu.cumulative.completionTokens + turnUsage.completionTokens,
            totalTokens: pu.cumulative.totalTokens + turnUsage.totalTokens,
            cacheHitTokens: (pu.cumulative.cacheHitTokens ?? 0) + (turnUsage.cacheHitTokens ?? 0),
            cacheMissTokens: (pu.cumulative.cacheMissTokens ?? 0) + (turnUsage.cacheMissTokens ?? 0),
          }
        : turnUsage;
      pu.last = turnUsage;
      input.persistUsageMeta();
    }

    let autonomousTokens = input.autonomousTokens;
    if (input.isAutonomous && turnUsage) autonomousTokens += turnUsage.totalTokens;

    return { aborted: false, turnText, toolCalls, turnUsage, finishReason: resolvedFinishReason, llmMs, autonomousTokens };
  } catch (e) {
    input.setAbortCurrent(null);
    throw e;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}
