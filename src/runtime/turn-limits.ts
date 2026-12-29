// Hard per-turn limits + per-call LLM timeout defaults. Soft loop detectors
// (empty turns / repeated fingerprint / recovery attempts) remain as early
// hints, but a model that varies tools/args must still hit a hard bound.
// 0 disables a limit. Values are read per call so tests/config can override.

export interface TurnLimits {
  maxSteps: number;
  wallClockMs: number;
  maxTokens: number;
  llmCallTimeoutMs: number;
}

export interface TurnProgress {
  steps: number;
  elapsedMs: number;
  tokens: number;
}

function envInt(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function getTurnLimits(): TurnLimits {
  return {
    maxSteps: envInt("ORBLOOP_MAX_STEPS", 40, 0),
    wallClockMs: envInt("ORBLOOP_TURN_TIMEOUT_MS", 15 * 60_000, 0),
    maxTokens: envInt("ORBLOOP_TURN_MAX_TOKENS", 300_000, 0),
    llmCallTimeoutMs: envInt("ORBLOOP_LLM_TIMEOUT_MS", 180_000, 0),
  };
}

/** Human-readable hard-limit reason, or null when within budget. */
export function turnLimitReason(limits: TurnLimits, p: TurnProgress): string | null {
  // Order matters: steps → wall-clock → tokens. When several limits are already
  // crossed, only the first one is reported.
  if (limits.maxSteps > 0 && p.steps >= limits.maxSteps) return `max steps reached (${limits.maxSteps})`;
  if (limits.wallClockMs > 0 && p.elapsedMs >= limits.wallClockMs) return `wall-clock budget exceeded (${limits.wallClockMs}ms)`;
  if (limits.maxTokens > 0 && p.tokens >= limits.maxTokens) return `token budget exceeded (${p.tokens}/${limits.maxTokens})`;
  return null;
}

/** Where in the turn the stop fired, so the same reason string is not reused
 *  for two situations the user has to tell apart (issue #58). */
export type TurnLimitPhase = "pre" | "post";

/** `token budget exceeded (312450/300000) at step 19/40` — the reason plus the
 *  step counter. Formatting only; the limit decision itself is untouched. */
export function turnStopReason(reason: string, steps: number, maxSteps: number): string {
  return maxSteps > 0 ? `${reason} at step ${steps}/${maxSteps}` : `${reason} at step ${steps}`;
}

const LIMIT_HINT =
  "可简化任务、拆分步骤，或调高 ORBLOOP_MAX_STEPS / ORBLOOP_TURN_TIMEOUT_MS / ORBLOOP_TURN_MAX_TOKENS / ORBLOOP_MAX_TURN_COST_USD。";

/** What each counter in the stop notice counted — `steps` alone could not be
 *  reconciled with the transcript's model replies / tool calls (issue #58). */
const COUNTING =
  "steps = loop iterations (one model reply + its tool batch); llmCalls = model replies; toolCalls = individual tool invocations";

/** Tools the model asked for but that never ran because the limit fired before
 *  the ACT phase. Names are de-namespaced and capped so the notice stays one line. */
function pendingToolsNote(pending: string[]): string {
  if (pending.length === 0) return "模型回复已产出，本轮没有待执行的工具调用";
  const shown = `${pending.slice(0, 3).join("、")}${pending.length > 3 ? "…" : ""}`;
  return `模型回复已产出，但其中 ${pending.length} 个工具调用未执行（${shown}）`;
}

/** User-facing stop notice. `pre` runs before `stepNum++`, so step `steps + 1`
 *  never started; `post` runs after the model reply but before the ACT phase, so
 *  the reply exists while its tool calls were dropped (`pendingTools`). */
export function turnStopNotice(p: {
  reason: string;
  steps: number;
  maxSteps: number;
  phase: TurnLimitPhase;
  llmCalls: number;
  toolCalls: number;
  pendingTools?: string[];
}): string {
  const where = turnStopReason(p.reason, p.steps, p.maxSteps);
  let counts = `本轮计数：循环步数 ${p.steps} / LLM 回复 ${p.llmCalls} 次 / 工具调用 ${p.toolCalls} 个`;
  // The definition only earns its space when the numbers disagree — that is the
  // case the user cannot reconcile on their own (e.g. steps 19 vs 17 replies).
  if (p.steps !== p.llmCalls) counts += `（${COUNTING}）`;
  const phaseNote = p.phase === "pre" ? `第 ${p.steps + 1} 步未执行即停止` : pendingToolsNote(p.pendingTools ?? []);
  return `本轮已停止：${where}；${phaseNote}；${counts}。${LIMIT_HINT}`;
}

/** Tool names as they reach the stop notice: `orbloop:bash` and `orbloop_bash`
 *  both become `bash`. Both forms exist — the model side uses the underscore
 *  spelling, the internal registry the colon. */
export function normalizePendingToolName(name: string): string {
  return String(name).replace(/^orbloop[:_]/, "");
}
