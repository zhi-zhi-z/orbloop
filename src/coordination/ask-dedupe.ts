// =============================================================================
// Ask dedupe — a pure gate for the ask() loop.
// The original failure mode: agent A asks B, times out, immediately re-asks the
// same question; B answers both, A's inbox fills with duplicate replies.
// =============================================================================

export function askKey(target: string, question: string): string {
  return `${String(target).trim()}\u0000${String(question).trim().slice(0, 500)}`;
}

export function shouldSuppressAsk(seenAt: number | undefined, now: number, windowMs: number = 120_000): boolean {
  return typeof seenAt === "number" && now - seenAt < windowMs;
}

/** Bounds per LLM turn so a model cannot chain arbitrary blocking asks. */
export const MAX_ASKS_PER_TURN = 4;
export const MAX_ASKS_PER_TARGET_PER_TURN = 2;

export interface AskTurnBudget {
  total: number;
  byTarget: Map<string, number>;
}

export function createAskTurnBudget(): AskTurnBudget {
  return { total: 0, byTarget: new Map() };
}

export function resetAskTurnBudget(budget: AskTurnBudget): void {
  budget.total = 0;
  budget.byTarget.clear();
}

/** Return an error message when the turn's ask budget is exhausted, else null. */
export function askBudgetBlock(budget: AskTurnBudget, target: string): string | null {
  const t = String(target).trim();
  if (budget.total >= MAX_ASKS_PER_TURN) {
    return `Ask limit reached for this turn (${MAX_ASKS_PER_TURN} questions). Continue with what you have, or report the blocker to the user.`;
  }
  if ((budget.byTarget.get(t) ?? 0) >= MAX_ASKS_PER_TARGET_PER_TURN) {
    return `Already asked ${t} ${MAX_ASKS_PER_TARGET_PER_TURN} times this turn. Wait for the replies or report the blocker; do not spam the same instance.`;
  }
  return null;
}

export function recordAskSent(budget: AskTurnBudget, target: string): void {
  const t = String(target).trim();
  budget.total++;
  budget.byTarget.set(t, (budget.byTarget.get(t) ?? 0) + 1);
}
