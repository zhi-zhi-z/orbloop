// Headless (unattended) tool allowlist. Used by WeChat shared runtime:
// - repl.mkTools filters the model-facing tool schema;
// - ToolExecutor enforces centrally before any execution, so a hallucinated or
//   alias-resolved call cannot bypass the missing schema entry.
//
// Two separate layers, because one mutable value cannot be both a security lock
// and a per-runtime policy:
//   - readOnlyBase: one-way env/`OUROBOROS_READ_ONLY=1` latch (never widened by
//     set/clear);
//   - allowlist: optional per-runtime narrowing (WeChat); null here means "no
//     extra narrowing", NOT "unrestricted" when the read-only latch is on.
// Effective permission = readOnlyBase ∩ allowlist.
let allowlist: Set<string> | null = null;
let readOnlyLocked = process.env.OUROBOROS_READ_ONLY === "1";

/** Hard read-only tool surface for unattended / untrusted-input use
 *  (`OUROBOROS_READ_ONLY=1`). No bash, write/edit/rm/mkdir, docker, db, curl,
 *  github, delegation or memory-save tools — only read/search/web fetch and
 *  read-only memory/skill lookups. Enforced in mkTools (schema) and ToolExecutor. */
export const READ_ONLY_TOOL_FQNS: ReadonlySet<string> = new Set([
  "ouroboros:read",
  "ouroboros:ls",
  "ouroboros:search",
  "ouroboros:grep",
  "ouroboros:find",
  "ouroboros:view",
  "ouroboros:time",
  "ouroboros:memory",
  "ouroboros:load_skill",
  "ouroboros:webfetch",
  "ouroboros:websearch",
]);

/** One-way read-only latch (used by OUROBOROS_READ_ONLY=1). Cannot be undone by
 *  clearHeadlessToolAllowlist() or widened by setHeadlessToolAllowlist(). */
export function enableReadOnlyToolset(): void {
  readOnlyLocked = true;
}

/** `.env` is loaded inside bootstrap(), after module evaluation. Observe the env
 *  lazily (and latch once seen) so a late-set OUROBOROS_READ_ONLY=1 still takes
 *  effect before the first tool check, even if repl's module-init line missed it. */
function readOnlyActive(): boolean {
  if (!readOnlyLocked && process.env.OUROBOROS_READ_ONLY === "1") readOnlyLocked = true;
  return readOnlyLocked;
}

/** Whether the process is under the one-way read-only latch (for diagnostics/tests). */
export function isReadOnlyToolsetLocked(): boolean {
  return readOnlyActive();
}

export function setHeadlessToolAllowlist(fqns: readonly string[] | null): void {
  allowlist = fqns === null ? null : new Set(fqns);
}

/** Clear the per-runtime narrowing. Under read-only latch the fixed base remains
 *  in force; this never re-opens the tool surface. */
export function clearHeadlessToolAllowlist(): void {
  allowlist = null;
}

export function getHeadlessToolAllowlist(): string[] | null {
  const locked = readOnlyActive();
  if (!locked) return allowlist ? [...allowlist] : null;
  if (!allowlist) return [...READ_ONLY_TOOL_FQNS];
  return [...allowlist].filter((fqn) => READ_ONLY_TOOL_FQNS.has(fqn));
}

export function isHeadlessToolAllowed(fqn: string): boolean {
  if (readOnlyActive()) {
    if (!READ_ONLY_TOOL_FQNS.has(fqn)) return false;
    return allowlist === null || allowlist.has(fqn);
  }
  return allowlist === null || allowlist.has(fqn);
}

export function filterHeadlessTools<T extends { fqn: string }>(tools: T[]): T[] {
  return tools.filter((t) => isHeadlessToolAllowed(t.fqn));
}
