// Caution-command policy. `warn` keeps the pre-v1.6 advisory behavior;
// `confirm` (default) requires an explicit approval even when permission mode
// would auto-allow (bypass / accept-edits / cached allow); `block` hard-denies.
export type CautionPolicy = "warn" | "confirm" | "block";

export function normalizeCautionPolicy(value: unknown): CautionPolicy {
  if (value === "warn" || value === "block" || value === "confirm") return value;
  return "confirm";
}

/** Env override wins over config; invalid values fall back to the default. */
export function getCautionPolicy(configured?: unknown, env: NodeJS.ProcessEnv = process.env): CautionPolicy {
  if (env.OUROBOROS_CAUTION_POLICY !== undefined && env.OUROBOROS_CAUTION_POLICY !== "") {
    return normalizeCautionPolicy(env.OUROBOROS_CAUTION_POLICY);
  }
  return normalizeCautionPolicy(configured);
}

export function cautionRequiresExplicitApproval(policy: CautionPolicy): boolean {
  return policy !== "warn";
}
