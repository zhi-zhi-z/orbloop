// =============================================================================
// Instance display name — one default, shared by the REPL boot path, the
// session-control metrics snapshot and the cross-instance metrics registry.
//
// The name used to default to `sessionId.slice(0, 8)`. Session ids are
// `YYYYMMDD-HHmmss-xxxx` (src/session/lifecycle.ts), so those 8 chars are always
// today's DATE: every agent started on the same day introduced itself as
// "20261228" (the ROLE prompt section defines identity), and /instances plus the
// metrics view listed sessions under a bare date. A fixed readable name is
// stable and cannot be mistaken for an identifier the model should adopt.
// =============================================================================

/** Fallback display name for an instance that was not named at launch. */
export const DEFAULT_INSTANCE_NAME = "orbloop";

/**
 * Instance name resolved with the documented precedence:
 * ORBLOOP_INSTANCE_NAME → coordination.name → DEFAULT_INSTANCE_NAME.
 */
export function resolveInstanceName(envName?: string | null, configName?: string | null): string {
  return envName || configName || DEFAULT_INSTANCE_NAME;
}
