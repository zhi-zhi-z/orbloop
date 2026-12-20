// Estimated LLM cost budgets (USD). Token caps remain the hard floor; this adds
// turn / session / local-day cost ceilings computed from prompt/completion and
// cache token usage. Prices are planning estimates (override per model); the
// fallback price is deliberately conservative so unconfigured models still get
// a bounded budget. 0 disables an individual ceiling.
import type { CostConfig, ModelPrice } from "../types/config.js";

export interface CostLimits {
  pricing: Record<string, ModelPrice>;
  fallback: ModelPrice;
  maxTurnUsd: number;
  maxSessionUsd: number;
  maxDailyUsd: number;
}

export interface CostState {
  dayKey: string;
  dayUsd: number;
  sessionUsd: number;
}

export interface CostEstimate {
  usd: number;
  priced: boolean;
  source: "model" | "fallback";
}

const DEFAULT_FALLBACK: ModelPrice = { inputPerMillion: 2, outputPerMillion: 8, cacheHitPerMillion: 0.2, cacheMissPerMillion: 2 };

function envNum(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseJson<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

export function getCostLimits(configured?: Partial<CostConfig>, env: NodeJS.ProcessEnv = process.env): CostLimits {
  const envPricing = parseJson<Record<string, ModelPrice>>(env.OUROBOROS_PRICING_JSON);
  const envFallback = parseJson<ModelPrice>(env.OUROBOROS_FALLBACK_PRICING_JSON);
  return {
    pricing: envPricing ?? configured?.pricing ?? {},
    fallback: envFallback ?? configured?.fallback ?? DEFAULT_FALLBACK,
    maxTurnUsd: envNum("OUROBOROS_MAX_TURN_COST_USD", configured?.maxTurnUsd ?? 1, env),
    maxSessionUsd: envNum("OUROBOROS_MAX_SESSION_COST_USD", configured?.maxSessionUsd ?? 10, env),
    maxDailyUsd: envNum("OUROBOROS_MAX_DAILY_COST_USD", configured?.maxDailyUsd ?? 25, env),
  };
}

export function localDayKey(now: number = Date.now()): string {
  const d = new Date(now);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Reset the daily bucket on local-day rollover (session bucket persists). */
export function rollCostDay(state: CostState, now: number = Date.now()): CostState {
  const key = localDayKey(now);
  if (state.dayKey !== key) { state.dayKey = key; state.dayUsd = 0; }
  return state;
}

export function estimateCostUsd(model: string, usage: any, limits: CostLimits): CostEstimate {
  const explicit = limits.pricing?.[model];
  const price = explicit ?? limits.fallback;
  const input = Number(usage?.promptTokens ?? 0);
  const output = Number(usage?.completionTokens ?? 0);
  const cacheHit = Number(usage?.cacheHitTokens ?? 0);
  const cacheMissRaw = Number(usage?.cacheMissTokens ?? 0);
  const hasCache = cacheHit > 0 || cacheMissRaw > 0;
  let usd = 0;
  if (hasCache) {
    usd += cacheHit * (price.cacheHitPerMillion ?? price.inputPerMillion);
    const cacheMiss = cacheMissRaw > 0 ? cacheMissRaw : Math.max(0, input - cacheHit);
    usd += cacheMiss * (price.cacheMissPerMillion ?? price.inputPerMillion);
  } else {
    usd += input * price.inputPerMillion;
  }
  usd += output * price.outputPerMillion;
  return { usd: usd / 1_000_000, priced: !!explicit, source: explicit ? "model" : "fallback" };
}

function fmtUsd(n: number): string {
  return `$${n < 0.01 ? n.toFixed(6) : n.toFixed(4)}`;
}

/** Human-readable cost-limit reason, or null when within all budgets. */
export function costLimitReason(limits: CostLimits, state: CostState, turnUsd: number): string | null {
  if (limits.maxTurnUsd > 0 && turnUsd >= limits.maxTurnUsd) return `turn cost budget exceeded (${fmtUsd(turnUsd)}/${fmtUsd(limits.maxTurnUsd)})`;
  if (limits.maxSessionUsd > 0 && state.sessionUsd >= limits.maxSessionUsd) return `session cost budget exceeded (${fmtUsd(state.sessionUsd)}/${fmtUsd(limits.maxSessionUsd)})`;
  if (limits.maxDailyUsd > 0 && state.dayUsd >= limits.maxDailyUsd) return `daily cost budget exceeded (${fmtUsd(state.dayUsd)}/${fmtUsd(limits.maxDailyUsd)})`;
  return null;
}
