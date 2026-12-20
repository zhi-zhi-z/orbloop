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
    maxSteps: envInt("OUROBOROS_MAX_STEPS", 40, 0),
    wallClockMs: envInt("OUROBOROS_TURN_TIMEOUT_MS", 15 * 60_000, 0),
    maxTokens: envInt("OUROBOROS_TURN_MAX_TOKENS", 300_000, 0),
    llmCallTimeoutMs: envInt("OUROBOROS_LLM_TIMEOUT_MS", 180_000, 0),
  };
}

/** Human-readable hard-limit reason, or null when within budget. */
export function turnLimitReason(limits: TurnLimits, p: TurnProgress): string | null {
  if (limits.maxSteps > 0 && p.steps >= limits.maxSteps) return `max steps reached (${limits.maxSteps})`;
  if (limits.wallClockMs > 0 && p.elapsedMs >= limits.wallClockMs) return `wall-clock budget exceeded (${limits.wallClockMs}ms)`;
  if (limits.maxTokens > 0 && p.tokens >= limits.maxTokens) return `token budget exceeded (${p.tokens}/${limits.maxTokens})`;
  return null;
}
