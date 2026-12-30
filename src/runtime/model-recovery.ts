import { reportError } from "../util/error-report.js";

// Model-call error recovery extracted from queryLoop (Phase 7).
// Classifies provider errors, decides fatal vs recoverable, performs context
// rollback / exponential backoff / strategy-switch messages and persists the
// final failure memory. Callers pass all UI/logging/persistence side effects.
//
// Three invariants this file exists to keep (issues #79 / #81 / #86):
//  1. the verdict comes from ONE classifier (src/llm/error-classify.ts), so the
//     transcript `code=…` and the screen copy always agree;
//  2. there is ONE retry counter, printed as `第 n/N 次` with the same N in the
//     closing line — no second "第 N 次" numbering for failures;
//  3. a transient/network failure is never written to long-term memory.
import {
  classifyModelError,
  resendableKind,
  retryBudgetOf,
  retryDelayMs,
  DEFAULT_RETRY_POLICY,
  type ModelErrorKind,
  type RetryPolicy,
} from "../llm/error-classify.js";
import { guidanceFromFacts, type ModelErrorContext } from "../llm/error-guidance.js";
import { slicePairSafe } from "../llm/sanitize.js";

export interface ModelRecoveryInput {
  error: any;
  recoveryAttempts: number;
  /** Failure memory for this turn; mutated with the root cause. */
  failedStrategies: string[];
  /** Pre-step message snapshot used for context-overflow rollback. */
  turnCheckpoint: any[];
  messages: any[];
  colors: { r: string; y: string; g?: string; D?: string };
  log: (line: string) => void;
  logEvent: (type: string, payload: any) => void;
  errToChat: (text: string) => void;
  telemetry: { recordError: (rootCause: string) => void };
  /** `recent` is only used to keep the same failure out of memory twice. */
  memoryStorage?: {
    write: (entry: any) => any;
    flushToDisk?: () => void;
    recent?: (limit: number) => Array<{ fact?: string }>;
  } | null;
  sessionId: string;
  /** Push a [RECOVERY] user message (strips dangling tool_calls first, same as repl). */
  pushRecoveryMessage: (content: string) => void;
  /** Endpoint/model actually used, so a 404 hint can name what to change. */
  modelContext?: ModelErrorContext;
  /** Retry budgets; defaults are D1 of #89. */
  retryPolicy?: Partial<RetryPolicy>;
  /** Test seam for backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ModelRecoveryResult {
  action: "continue" | "break";
  recoveryAttempts: number;
  delayMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Failures that are worth remembering: they describe something the user (or the
 * next session) can act on. Network blips, 429s, 5xx and unclassified errors are
 * deliberately absent — retrying the same call is the fix, writing a memory that
 * says "Avoid: Transient provider error" only bloats the next prompt (issue #81).
 */
const DURABLE_KINDS: ReadonlySet<ModelErrorKind> = new Set<ModelErrorKind>([
  "auth",
  "balance",
  "model-not-found",
  "invalid-json",
  "context",
  "content",
]);

function rootCauseOf(kind: ModelErrorKind): string {
  if (kind === "context") return "Context overflow";
  if (kind === "auth") return "Authentication failed";
  if (kind === "balance") return "Insufficient balance";
  if (resendableKind(kind)) return "Transient provider error";
  if (kind === "model-not-found") return "Model not found";
  return "Message format error";
}

/** Concrete fact (endpoint + model + raw text), never a bare "Avoid: …". */
function memoryFactOf(title: string, raw: string, ctx: ModelErrorContext | undefined): string {
  const where = [ctx?.model, ctx?.baseUrl]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" @ ");
  const detail = raw.replace(/\s+/g, " ").trim().slice(0, 80);
  return `模型调用失败（${title}）${where ? ` ${where}` : ""} — 原文：${detail || "(无原文)"}`;
}

/** True when the same fact is already in memory — memory is a set, not a log. */
function alreadyRemembered(store: ModelRecoveryInput["memoryStorage"], fact: string): boolean {
  if (!store?.recent) return false;
  try {
    return store.recent(50).some((m) => String(m?.fact ?? "") === fact);
  } catch (err) {
    reportError("runtime.model-recovery", err);
    return false;
  }
}

export async function recoverFromModelError(input: ModelRecoveryInput): Promise<ModelRecoveryResult> {
  const { error: e, messages, colors: A, log: ln } = input;
  let recoveryAttempts = input.recoveryAttempts;
  const facts = classifyModelError(e);
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(input.retryPolicy ?? {}) };
  const budget = retryBudgetOf(facts.kind, policy);
  const guidance = guidanceFromFacts(facts, e, input.modelContext);
  const errMsg = facts.message || String(e);

  // A user interrupt is not a provider failure: no block, no retry, no memory.
  if (facts.kind === "aborted") return { action: "break", recoveryAttempts };

  // The full explanation block (what you see / 原因 / 下一步) is printed once per
  // failure streak: repeating it on every retry attempt is noise, and the same
  // sentence twice is a bug. Fatal kinds always get it — they end the turn
  // immediately, so there is nothing to repeat.
  if (recoveryAttempts === 0 || guidance.fatal) {
    for (const line of guidance.lines) ln(line);
  } else {
    // Deliberately unnumbered: the only count the user sees is the retry one
    // printed right before each wait (issue #86).
    ln(`  ${A.y}⟳ ${guidance.title}${A.r}`);
  }
  input.logEvent("SYSTEM_ERROR", { code: facts.kind, message: errMsg.slice(0, 200), recoverable: budget > 0 });

  const rootCause = rootCauseOf(facts.kind);
  input.failedStrategies.push(rootCause.slice(0, 60));

  // Auth failure → fatal, tell the user how to fix it.
  if (facts.kind === "auth") {
    input.errToChat(guidance.chatText);
    return { action: "break", recoveryAttempts };
  }

  // Balance exhausted → fatal (no retry; money won't reappear during backoff).
  if (facts.kind === "balance") {
    input.errToChat(guidance.chatText);
    return { action: "break", recoveryAttempts };
  }

  // ---- Recovery: analyze + switch strategy + rollback ----
  if (recoveryAttempts < budget) {
    recoveryAttempts++;
    // 413 → rollback + compress. This is not a re-send: the request changes
    // before it is issued again, which is why it has its own budget (D1: a 413
    // must never be retried unchanged).
    if (facts.kind === "context") {
      input.logEvent("LLM_INVALID_REQUEST", { kind: facts.kind, statusCode: facts.status || undefined, message: errMsg.slice(0, 200), retryable: false });
      ln(`  ${A.y}⟳ 正在重试（第 ${recoveryAttempts}/${budget} 次，原因：${guidance.title}）${A.r}`);
      ln(`  ${A.y}· 回滚并压缩后再发一次${A.r}`);
      if (input.turnCheckpoint.length > 0) {
        messages.length = 0;
        messages.push(...input.turnCheckpoint.slice(-20));
        for (const m of messages) {
          if (m.role === "tool" && m.content?.length > 500) m.content = slicePairSafe(m.content, 0, 250) + "...";
        }
      }
      return { action: "continue", recoveryAttempts, delayMs: 0 };
    }
    // Transport (no response) and 429/5xx (answered, come back later) → wait,
    // then re-send. Waits come from the shared policy: 1s → 2s, capped at 30s,
    // and a 429 `retry-after` is honoured when it asks for longer.
    if (resendableKind(facts.kind)) {
      const delay = retryDelayMs(facts.kind, recoveryAttempts, {
        policy,
        ...(facts.retryAfterSeconds ? { retryAfterSeconds: facts.retryAfterSeconds } : {}),
      });
      ln(`  ${A.y}⟳ 正在重试（第 ${recoveryAttempts}/${budget} 次，原因：${guidance.title}）${A.r}`);
      await (input.sleep ?? defaultSleep)(delay);
      return { action: "continue", recoveryAttempts, delayMs: delay };
    }
    // 400/protocol rejection → change the request shape instead of re-sending it.
    input.logEvent("LLM_INVALID_REQUEST", { kind: facts.kind, statusCode: facts.status || undefined, message: errMsg.slice(0, 200), retryable: false });
    ln(`  ${A.y}⟳ 正在重试（第 ${recoveryAttempts}/${budget} 次，原因：${guidance.title}，换个做法）${A.r}`);
    input.pushRecoveryMessage(`[RECOVERY] Error: ${rootCause}. Failed strategies so far: ${input.failedStrategies.join(" | ")}. Analyze the root cause and use a DIFFERENT approach.`);
    return { action: "continue", recoveryAttempts, delayMs: 0 };
  }

  // Budget exhausted (or this class never retries at all).
  if (budget > 0) ln(`  ${A.r}✕ ${budget} 次重试都失败${A.r}`);
  else ln(`  ${A.r}✕ 这类错误不自动重试${A.r}`);
  input.telemetry.recordError(rootCause);
  const tail = budget > 0 ? `、${budget} 次重试后仍无效` : "（这类错误不自动重试）";
  input.errToChat(`模型调用失败${tail}：${rootCause}（${errMsg.slice(0, 160)}）。`);
  if (DURABLE_KINDS.has(facts.kind)) {
    try {
      const fact = memoryFactOf(guidance.title, errMsg, input.modelContext);
      if (!alreadyRemembered(input.memoryStorage, fact)) {
        input.memoryStorage?.write({ fact, category: "correction", scope: `project:${input.sessionId}`, source: { agentId: "coordinator", sessionId: input.sessionId }, confidence: "auto_high" } as any);
        input.memoryStorage?.flushToDisk?.();
      }
    } catch (__orbloopErr) { reportError("runtime.model-recovery", __orbloopErr);  /* memory persistence must not mask the original failure */ }
  }
  return { action: "break", recoveryAttempts };
}
