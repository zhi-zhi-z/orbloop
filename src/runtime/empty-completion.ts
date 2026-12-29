// =============================================================================
// Empty completion detection + recovery (issue #57).
//
// A provider can end a stream with NO text and NO tool call while reporting
// `finishReason: "stop"` and a completion count pinned at `max_tokens` — every
// token went to invisible reasoning and the user saw nothing. That is a
// protocol-level failure, not a finished turn, and it must not be mistaken for
// "the model had nothing to say".
//
// This module owns the pure decisions so the ReAct loop only threads state:
// what counts as empty, what the provider actually reported, and how the retry
// changes shape (smaller output cap + one concrete [RECOVERY] instruction).
// =============================================================================

type FinishReason = "stop" | "tool_calls" | "length" | "error";

/** finishReason recorded when the provider never sent one. */
type ReportedFinishReason = FinishReason | "unknown";

/** Consecutive empty replies tolerated in one turn before it is interrupted. */
export const EMPTY_TURN_ABORT_THRESHOLD = 3;

/** Floor for the recovery retry's output cap: one sentence + one tool call. */
export const MIN_RECOVERY_MAX_TOKENS = 256;

/** completionTokens / maxTokens ratio that counts as "clipped by the cap". */
const NEAR_LIMIT_RATIO = 0.98;

interface EmptyCompletionUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface EmptyCompletionObservation {
  turnText: string;
  toolCalls: unknown[];
  finishReason?: ReportedFinishReason;
  /** Provider usage for this call; absent when the provider reports none. */
  usage?: EmptyCompletionUsage | null;
  /** Output cap the call actually used (turn-local override applied). */
  maxTokens: number;
}

export interface EmptyCompletionDiagnostics {
  finishReason: ReportedFinishReason;
  /** null = the provider reported no usage at all (not "zero tokens"). */
  completionTokens: number | null;
  promptTokens: number | null;
  maxTokens: number;
  /** True when completionTokens reached the output cap (clipped reply). */
  nearLimit: boolean;
  usageReported: boolean;
}

/**
 * An empty completion is "no visible text AND no tool call". Whitespace-only
 * text counts as empty: it renders as a blank reply and carries no information.
 */
export function isEmptyCompletion(turnText: string, toolCalls: unknown[]): boolean {
  return (toolCalls?.length ?? 0) === 0 && String(turnText ?? "").trim().length === 0;
}

function toTokenCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Describe what the provider actually reported. Detection never depends on
 * these numbers: a provider that reports no usage still gets the same
 * treatment, it just makes the event say "unknown" instead of a count.
 */
export function describeEmptyCompletion(obs: EmptyCompletionObservation): EmptyCompletionDiagnostics {
  const usage = obs.usage ?? null;
  const completionTokens = toTokenCount(usage?.completionTokens);
  const promptTokens = toTokenCount(usage?.promptTokens);
  const totalTokens = toTokenCount(usage?.totalTokens);
  const maxTokens = Number.isFinite(obs.maxTokens) && obs.maxTokens > 0 ? Number(obs.maxTokens) : 0;
  const usageReported = usage !== null
    && (totalTokens !== null && totalTokens > 0
      || (completionTokens ?? 0) > 0
      || (promptTokens ?? 0) > 0);
  const nearLimit = completionTokens !== null && completionTokens > 0 && maxTokens > 0
    && completionTokens >= maxTokens * NEAR_LIMIT_RATIO;
  return {
    finishReason: obs.finishReason ?? "unknown",
    completionTokens,
    promptTokens,
    maxTokens,
    nearLimit,
    usageReported,
  };
}

/**
 * Output cap for the recovery retry: half of the cap that just produced an
 * empty reply, clamped to [MIN_RECOVERY_MAX_TOKENS, base]. A capped reply has
 * no room left for visible output, so the retry must ask for less.
 */
export function recoveryMaxTokens(baseMaxTokens: number): number {
  const base = Number.isFinite(baseMaxTokens) && baseMaxTokens > 0 ? Math.floor(baseMaxTokens) : MIN_RECOVERY_MAX_TOKENS;
  const half = Math.floor(base / 2);
  return Math.min(base, Math.max(MIN_RECOVERY_MAX_TOKENS, half));
}

/**
 * The nudge injected after an empty reply. It must change the request shape,
 * not just restate "consider a different approach": it names what the provider
 * reported and asks for exactly one minimal, observable step.
 */
export function emptyRecoveryPrompt(args: {
  streak: number;
  diagnostics: EmptyCompletionDiagnostics;
  nextMaxTokens: number;
  failedStrategies?: string[];
}): string {
  const { streak, diagnostics: d, nextMaxTokens } = args;
  const spent = d.completionTokens === null ? "an unreported amount of output" : `${d.completionTokens} output tokens`;
  const cap = d.maxTokens > 0 ? ` of a ${d.maxTokens}-token cap` : "";
  const clipped = d.nearLimit
    ? ` The reply was clipped at the cap, so none of those tokens reached the user.`
    : "";
  const failed = (args.failedStrategies ?? []).filter(Boolean);
  const failedHint = failed.length > 0
    ? ` Approaches that already failed this turn: ${failed.join("; ")}.`
    : "";
  return `[RECOVERY] Your previous reply was empty: no text and no tool call (finishReason=${d.finishReason}, ${spent}${cap}).${clipped} This is empty reply ${streak}. `
    + `For this retry the output cap is ${nextMaxTokens} tokens.${failedHint} `
    + `Do exactly one minimal action now: either call ONE tool with the smallest arguments that makes progress, `
    + `or reply with ONE sentence stating your current conclusion. `
    + `Do not restate the task, the plan, or your reasoning. If the task is already complete, reply with the final result in one sentence.`;
}

/**
 * User-facing stop notice for a real stuck loop (empty replies reached the
 * threshold). It must give a concrete next step instead of silently logging
 * AGENT_STUCK and spinning again.
 */
export function emptyAbortNotice(args: {
  streak: number;
  diagnostics: EmptyCompletionDiagnostics;
}): string {
  const { streak, diagnostics: d } = args;
  const spent = d.completionTokens === null ? "未回报" : String(d.completionTokens);
  const cap = d.maxTokens > 0 ? ` / 上限 ${d.maxTokens}` : "";
  const clipped = d.nearLimit ? "，已顶到输出上限" : "";
  const usage = d.usageReported ? "" : "（provider 未回报 usage，判定不依赖它）";
  return `模型连续 ${streak} 次返回空内容（finishReason=${d.finishReason}，completionTokens=${spent}${cap}${clipped}）${usage}，本轮已停止，不再空转。`
    + `下一步任选其一：1) 用 /model 换一个模型，或把该模型 max tokens 调小后重发；`
    + `2) 把任务缩成一句话，并明确要求「只做第一步，先用一句话给结论」；`
    + `3) 如果是同一个工具反复失败，直接用 /rewind 回到出错前，换一条命令或换一个工具。`;
}
