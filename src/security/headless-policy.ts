// Headless (unattended) tool allowlist. Used by WeChat shared runtime:
// - repl.mkTools filters the model-facing tool schema;
// - ToolExecutor enforces centrally before any execution, so a hallucinated or
//   alias-resolved call cannot bypass the missing schema entry.
// Default null = interactive/normal runtime unchanged.
let allowlist: Set<string> | null = null;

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

/** Install the fixed read-only allowlist (used by OUROBOROS_READ_ONLY=1). */
export function enableReadOnlyToolset(): void {
  setHeadlessToolAllowlist([...READ_ONLY_TOOL_FQNS]);
}

export function setHeadlessToolAllowlist(fqns: readonly string[] | null): void {
  allowlist = fqns === null ? null : new Set(fqns);
}

export function clearHeadlessToolAllowlist(): void {
  allowlist = null;
}

export function getHeadlessToolAllowlist(): string[] | null {
  return allowlist ? [...allowlist] : null;
}

export function isHeadlessToolAllowed(fqn: string): boolean {
  return allowlist === null || allowlist.has(fqn);
}

export function filterHeadlessTools<T extends { fqn: string }>(tools: T[]): T[] {
  return allowlist === null ? tools : tools.filter((t) => allowlist!.has(t.fqn));
}
