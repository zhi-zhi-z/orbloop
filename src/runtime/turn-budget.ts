// Issue #1: the per-turn token budget was charged with the WHOLE prompt on
// every call, so a long-context session (65k prompt) could only run 4-5 steps
// before `token budget exceeded (300000/300000)` — and "继续" started the
// counter from 0 again, which is why the user had to type 继续 every 5 steps.
//
// The fix keeps the same env var and the same hard stop, but charges what the
// turn actually ADDED: the prompt that was re-sent (cached and identical to the
// previous call) is no longer billed to the budget. First call of a turn is
// charged in full (nothing to compare against), later calls are charged
// `max(0, promptTokens - previousPromptTokens) + completionTokens`.
//
// Kept in its own module so turn-limits.ts (whose strings are asserted by
// tests2/turn-limits.test.ts) stays byte-for-byte unchanged.
//
// WHAT "ADDED" IS NOT: this is a heuristic about how much NEW context a turn
// consumed, not a meter of what the provider billed. A compressed prompt, or
// one rewritten to the same size, bills only its completion here even though
// the provider charges the whole re-sent prompt again. So the 300k budget is a
// bound on a turn's GROWTH, not on its spend: real spend can be several times
// higher and the turn keeps running. It exists to stop "5 steps and then stop",
// not to cap the bill — `ORBLOOP_MAX_TURN_COST_USD` is the money bound.

export interface TurnBudgetCharge {
  /** Tokens to add to the turn's spent counter. */
  added: number;
  /** The prompt that was re-sent (already billed to the turn once). */
  carried: number;
  /** Total tokens this call actually cost (prompt + completion). */
  raw: number;
}

export interface TurnBudgetState {
  /** promptTokens of the previous call in this turn, 0 before the first call. */
  lastPromptTokens: number;
  /** How many calls have been charged this turn (0 = none yet). The first call
   *  has nothing to compare against and is always charged in full. */
  calls: number;
}

export function createTurnBudgetState(): TurnBudgetState {
  return { lastPromptTokens: 0, calls: 0 };
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Charge ONE model call to the turn's token budget.
 *
 * Precondition: `u` is the usage of a single call (`promptTokens` = the whole
 * prompt sent, `completionTokens` = what came back). Mutates `state` so the
 * next call can compute its own increment.
 */
export function chargeTurnTokens(state: TurnBudgetState, u: { promptTokens?: number; completionTokens?: number; totalTokens?: number }): TurnBudgetCharge {
  const prompt = num(u.promptTokens);
  const total = num(u.totalTokens);
  // OpenAI-compatible providers always send `completion_tokens`, but a provider
  // that only sends prompt+total would otherwise have its completion dropped
  // from the charge — the one error direction that must not happen (it would let
  // a turn run forever). Derive it from the totals when it is absent.
  const completion = num(u.completionTokens) || (total > prompt ? total - prompt : 0);
  const raw = total || prompt + completion;
  // Some providers omit promptTokens; fall back to the whole raw total then —
  // never under-bill a call we cannot break down.
  state.calls++;
  if (prompt === 0) {
    state.lastPromptTokens = 0;
    return { added: raw, carried: 0, raw };
  }
  // Only GROWTH is charged: a prompt that stays the same size was already paid
  // for by the previous call, so it is not billed again. That is the whole
  // point — 6 calls at a flat 65k prompt used to cost 390k and trip the 300k
  // budget after 4-5 steps.
  const carried = state.lastPromptTokens > 0 ? Math.min(state.lastPromptTokens, prompt) : 0;
  const added = Math.max(0, prompt - carried) + completion;
  state.lastPromptTokens = prompt;
  return { added, carried, raw };
}

/** `token budget exceeded (312450/300000)` reaches the user as-is today; this
 *  suffix explains where the number came from, because the old counter made
 *  "5 steps and then stop" look like a bug (#94 asks every stop to say why). */
export function tokenBudgetNote(p: { spent: number; max: number; calls: number; lastPromptTokens: number }): string {
  if (p.max <= 0) return "";
  const carried = Math.max(0, p.lastPromptTokens);
  const perCall = p.calls > 0 ? Math.round(p.spent / p.calls) : 0;
  return `（本轮新增 ${p.spent} / ${p.max} token：首次调用全额计，之后只计新增，重复送出的上下文不再重复计入；`
    + `共 ${p.calls} 次模型调用，平均每次 ${perCall}；最后一次 prompt 约 ${carried} token。`
    + `这是增长口径的启发式，压缩或等长改写会少计，真实花费可能远高于此）`;
}
