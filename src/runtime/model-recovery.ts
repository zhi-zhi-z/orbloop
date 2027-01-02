import { reportError } from "../util/error-report.js";

// Model-call error recovery extracted from queryLoop (Phase 7).
// Classifies provider errors, decides fatal vs recoverable, performs context
// rollback / exponential backoff / strategy-switch messages and persists the
// final failure memory. Callers pass all UI/logging/persistence side effects.
//
// Three invariants this file exists to keep (issues #79 / #81 / #86):
//  1. the verdict comes from ONE classifier (src/llm/error-classify.ts), so the
//     transcript `code=…` and the screen copy always agree;
//  2. TWO separate ledgers, never mixed: same-request retries (`第 n/N 次`,
//     「N 次重试都失败」) and shape recoveries (`第 n/N 次恢复`,
//     「2 次压缩恢复后仍失败」 / 「换做法后仍失败」). A 413/400 recovery is not a
//     retry and never consumes the retry denominator;
//  3. a transient/network failure is never written to long-term memory.
import {
  classifyModelError,
  resendableKind,
  resolveRetryPolicy,
  sameRequestRetriesOf,
  shapeRecoveriesOf,
  retryDelayMs,
  type ModelErrorKind,
  type RetryPolicyOverride,
} from "../llm/error-classify.js";
import { guidanceFromFacts, type ModelErrorContext } from "../llm/error-guidance.js";
import { redactProxyCredentials } from "../security/proxy-env.js";
import { slicePairSafe } from "../llm/sanitize.js";

export interface ModelRecoveryInput {
  error: any;
  /** Same-request retries already spent in this failure streak (D1 ledger). */
  sameRequestRetries: number;
  /** Shape recoveries already spent in this failure streak (compress/switch). */
  shapeRecoveries?: number;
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
  /** Retry/recovery budgets; defaults are D1 of #89. */
  retryPolicy?: RetryPolicyOverride;
  /** Test seam for backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ModelRecoveryResult {
  action: "continue" | "break";
  sameRequestRetries: number;
  shapeRecoveries: number;
  delayMs?: number;
  /** True when a user interrupt (not a provider failure) ended the turn. */
  aborted?: boolean;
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
  // The endpoint can carry userinfo; memory is long-lived on disk.
  const where = redactProxyCredentials([ctx?.model, ctx?.baseUrl]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" @ "));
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
  const facts = classifyModelError(e);
  const policy = resolveRetryPolicy(input.retryPolicy);
  // Two ledgers, deliberately not summed: same-request retries (D1) and
  // shape recoveries (413 compress / 400 switch) are reported apart.
  const retryBudget = sameRequestRetriesOf(facts.kind, policy);
  const recoveryBudget = shapeRecoveriesOf(facts.kind, policy);
  const guidance = guidanceFromFacts(facts, e, input.modelContext);
  // One redaction for every sink below: the SYSTEM_ERROR / LLM_INVALID_REQUEST
  // events (transcript, kept for replay and shipped in feedback bundles), the
  // chat bubble and the failure memory. A provider that names the proxy URL it
  // dialled must not write `user:pass@` into any of them.
  const errMsg = redactProxyCredentials(facts.message || String(e));
  let retries = input.sameRequestRetries;
  let recoveries = input.shapeRecoveries ?? 0;

  // A user interrupt is not a provider failure: no block, no retry, no memory.
  if (facts.kind === "aborted") return { action: "break", aborted: true, sameRequestRetries: retries, shapeRecoveries: recoveries };

  // The full explanation block (what you see / 原因 / 下一步) is printed once per
  // failure streak: repeating it on every attempt is noise, and the same
  // sentence twice is a bug. Fatal kinds always get it — they end the turn
  // immediately, so there is nothing to repeat.
  if ((retries === 0 && recoveries === 0) || guidance.fatal) {
    for (const line of guidance.lines) ln(line);
  } else {
    // Deliberately unnumbered: the only counts the user sees are the retry and
    // recovery ones printed right before each attempt (issue #86).
    ln(`  ${A.y}⟳ ${guidance.title}${A.r}`);
  }
  input.logEvent("SYSTEM_ERROR", {
    code: facts.kind,
    message: errMsg.slice(0, 200),
    // "recoverable" means the turn may continue — NOT that this is a D1 retry.
    // The two ledgers are reported explicitly so logs cannot be read as "retried".
    recoverable: retryBudget > 0 || recoveryBudget > 0,
    sameRequestRetries: retryBudget,
    shapeRecoveries: recoveryBudget,
  });

  const rootCause = rootCauseOf(facts.kind);
  input.failedStrategies.push(rootCause.slice(0, 60));

  // Auth failure → fatal, tell the user how to fix it.
  if (facts.kind === "auth") {
    input.errToChat(guidance.chatText);
    return { action: "break", sameRequestRetries: retries, shapeRecoveries: recoveries };
  }

  // Balance exhausted → fatal (no retry; money won't reappear during backoff).
  if (facts.kind === "balance") {
    input.errToChat(guidance.chatText);
    return { action: "break", sameRequestRetries: retries, shapeRecoveries: recoveries };
  }

  // ---- Shape recovery: the request itself changes, so this is NOT a retry ----
  // 413 → roll back + compress, then issue the smaller request (D1: 2 recoveries).
  if (facts.kind === "context" && recoveries < recoveryBudget) {
    recoveries++;
    input.logEvent("LLM_INVALID_REQUEST", { kind: facts.kind, statusCode: facts.status || undefined, message: errMsg.slice(0, 200), retryable: false });
    ln(`  ${A.y}⟳ 正在压缩上下文后继续（第 ${recoveries}/${recoveryBudget} 次恢复）${A.r}`);
    ln(`  ${A.y}· 回滚并压缩后再发一次${A.r}`);
    if (input.turnCheckpoint.length > 0) {
      messages.length = 0;
      messages.push(...input.turnCheckpoint.slice(-20));
      for (const m of messages) {
        if (m.role === "tool" && m.content?.length > 500) m.content = slicePairSafe(m.content, 0, 250) + "...";
      }
    }
    return { action: "continue", sameRequestRetries: retries, shapeRecoveries: recoveries, delayMs: 0 };
  }
  // 400 / protocol rejection → switch approach, then issue again (D1: 1 recovery).
  if (facts.kind === "content" && recoveries < recoveryBudget) {
    recoveries++;
    input.logEvent("LLM_INVALID_REQUEST", { kind: facts.kind, statusCode: facts.status || undefined, message: errMsg.slice(0, 200), retryable: false });
    ln(`  ${A.y}⟳ 正在换一种做法（第 ${recoveries}/${recoveryBudget} 次恢复）${A.r}`);
    input.pushRecoveryMessage(`[RECOVERY] Error: ${rootCause}. Failed strategies so far: ${input.failedStrategies.join(" | ")}. Analyze the root cause and use a DIFFERENT approach.`);
    return { action: "continue", sameRequestRetries: retries, shapeRecoveries: recoveries, delayMs: 0 };
  }

  // ---- Same-request retry (D1 only): transport / 408, 429 / 5xx ----
  // Waits come from the shared policy: 1s → 2s, capped at 30s, and a provider
  // `Retry-After` is honoured for both 429 and 5xx when it asks for longer.
  if (resendableKind(facts.kind) && retries < retryBudget) {
    retries++;
    const delay = retryDelayMs(facts.kind, retries, {
      policy,
      ...(facts.retryAfterSeconds ? { retryAfterSeconds: facts.retryAfterSeconds } : {}),
    });
    ln(`  ${A.y}⟳ 正在重试（第 ${retries}/${retryBudget} 次，原因：${guidance.title}）${A.r}`);
    await (input.sleep ?? defaultSleep)(delay);
    return { action: "continue", sameRequestRetries: retries, shapeRecoveries: recoveries, delayMs: delay };
  }

  // ---- Exhausted: report each ledger with its own wording ----
  if (retryBudget > 0) ln(`  ${A.r}✕ ${retryBudget} 次重试都失败${A.r}`);
  else if (recoveryBudget > 0 && facts.kind === "context") ln(`  ${A.r}✕ ${recoveryBudget} 次压缩恢复后仍失败${A.r}`);
  else if (recoveryBudget > 0 && facts.kind === "content") ln(`  ${A.r}✕ 换做法后仍失败${A.r}`);
  else ln(`  ${A.r}✕ 这类错误不自动重试${A.r}`);
  input.telemetry.recordError(rootCause);
  const tail = retryBudget > 0
    ? `${retryBudget} 次重试后仍无效`
    : recoveryBudget > 0 && facts.kind === "context"
      ? `${recoveryBudget} 次压缩恢复后仍无效`
      : recoveryBudget > 0 && facts.kind === "content"
        ? "换做法后仍无效"
        : "这类错误不自动重试";
  input.errToChat(`模型调用失败（${tail}）：${rootCause}（${errMsg.slice(0, 160)}）。`);
  if (DURABLE_KINDS.has(facts.kind)) {
    try {
      const fact = memoryFactOf(guidance.title, errMsg, input.modelContext);
      if (!alreadyRemembered(input.memoryStorage, fact)) {
        input.memoryStorage?.write({ fact, category: "correction", scope: `project:${input.sessionId}`, source: { agentId: "coordinator", sessionId: input.sessionId }, confidence: "auto_high" } as any);
        input.memoryStorage?.flushToDisk?.();
      }
    } catch (__orbloopErr) { reportError("runtime.model-recovery", __orbloopErr);  /* memory persistence must not mask the original failure */ }
  }
  return { action: "break", sameRequestRetries: retries, shapeRecoveries: recoveries };
}
