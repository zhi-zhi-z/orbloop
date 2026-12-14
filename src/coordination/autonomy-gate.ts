// =============================================================================
// Autonomy gates — pure scheduling decisions for group autonomous turns.
// Kept independent of repl/engine so the "who may wake, how often, and why"
// rules are unit-testable without spawning anything.
// =============================================================================

export type AutonomyMode = "off" | "on-message" | "patrol" | "always";

/** patrol/always are lead-only: members are strictly reactive. */
export function cycleDue(input: {
  mode: AutonomyMode;
  role: string | null | undefined;
  now: number;
  lastAt: number;
  intervalMs: number;
  currentFp: string;
  lastFp: string;
}): boolean {
  if (input.mode !== "patrol" && input.mode !== "always") return false;
  if (input.role !== "lead") return false;
  if (input.now - input.lastAt < input.intervalMs) return false;
  return input.currentFp !== input.lastFp;
}

/** Drop turn timestamps older than one rolling hour. */
export function pruneHour(times: number[], now: number): number[] {
  const cutoff = now - 60 * 60 * 1000;
  return times.filter((t) => t > cutoff);
}

/**
 * on-message gate: a real unread work message may wake a turn only when the
 * cooldown elapsed AND the rolling-hour turn cap is not exhausted. Blocked
 * wakes leave the message unread, so the next poll retries cheaply.
 */
export function canWakeOnMessage(input: {
  now: number;
  lastAt: number;
  cooldownMs: number;
  turnTimes: number[];
  maxTurnsPerHour: number;
}): boolean {
  if (input.now - input.lastAt < input.cooldownMs) return false;
  return pruneHour(input.turnTimes, input.now).length < input.maxTurnsPerHour;
}

export interface TokenSpend { at: number; tokens: number }

/** Per-process rolling-hour token budget for autonomous turns. */
export function withinTokenBudget(spend: TokenSpend[], now: number, maxTokensPerHour: number): boolean {
  const cutoff = now - 60 * 60 * 1000;
  const used = spend.filter((s) => s.at > cutoff).reduce((n, s) => n + Math.max(0, s.tokens), 0);
  return used < maxTokensPerHour;
}
