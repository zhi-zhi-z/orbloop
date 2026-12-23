// Headless (unattended) tool allowlist. Used by WeChat shared runtime:
// - repl.mkTools filters the model-facing tool schema;
// - ToolExecutor enforces centrally before any execution, so a hallucinated or
//   alias-resolved call cannot bypass the missing schema entry.
//
// Two separate layers, because one mutable value cannot be both a security lock
// and a per-runtime policy:
//   - readOnlyBase: one-way read-only latch (never widened by set/clear). It is
//     installed by OUROBOROS_READ_ONLY=1 OR by an unattended runtime (WeChat);
//   - allowlist: optional per-runtime narrowing; null here means "no extra
//     narrowing", NOT "unrestricted" when the read-only latch is on.
// Effective permission = readOnlyBase ∩ allowlist.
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

let readOnlyBase: ReadonlySet<string> | null = process.env.OUROBOROS_READ_ONLY === "1" ? READ_ONLY_TOOL_FQNS : null;

function intersectSets(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const fqn of a) if (b.has(fqn)) out.add(fqn);
  return out;
}

/** `.env` is loaded inside bootstrap(), after module evaluation. Observe the env
 *  lazily (and latch once seen) so a late-set OUROBOROS_READ_ONLY=1 still takes
 *  effect before the first tool check, even if repl's module-init line missed it.
 *  An existing base (e.g. WeChat) is intersected, never widened. */
function readOnlyActive(): boolean {
  if (process.env.OUROBOROS_READ_ONLY === "1") {
    if (!readOnlyBase) readOnlyBase = READ_ONLY_TOOL_FQNS;
    else if (readOnlyBase !== READ_ONLY_TOOL_FQNS) readOnlyBase = intersectSets(readOnlyBase, READ_ONLY_TOOL_FQNS);
  }
  return readOnlyBase !== null;
}

/** One-way base installation. Never widens an existing base. */
function lockReadOnlyBase(fqns: readonly string[]): void {
  readOnlyActive(); // env lock, if any, is imposed first
  const incoming = new Set(fqns);
  readOnlyBase = readOnlyBase ? intersectSets(readOnlyBase, incoming) : incoming;
}

/** One-way read-only latch (used by OUROBOROS_READ_ONLY=1). Cannot be undone by
 *  clearHeadlessToolAllowlist() or widened by setHeadlessToolAllowlist(). */
export function enableReadOnlyToolset(): void {
  lockReadOnlyBase([...READ_ONLY_TOOL_FQNS]);
}

/** Lock an unattended runtime's allowlist as a one-way base (WeChat). It may
 *  narrow an existing env/read-only base but can never widen it; a later
 *  clearHeadlessToolAllowlist() clears only the runtime narrowing, not this.
 *  Because the read-only base is process-wide, an embedded WeChat runtime keeps
 *  the process read-only for its lifetime (fail-closed). */
export function lockHeadlessToolset(fqns: readonly string[]): void {
  lockReadOnlyBase(fqns);
}

/** Whether the process is under a one-way read-only latch (for diagnostics/tests). */
export function isReadOnlyToolsetLocked(): boolean {
  return readOnlyActive();
}

export function setHeadlessToolAllowlist(fqns: readonly string[] | null): void {
  allowlist = fqns === null ? null : new Set(fqns);
}

/** Clear the per-runtime narrowing. Under a read-only base the fixed base remains
 *  in force; this never re-opens the tool surface. */
export function clearHeadlessToolAllowlist(): void {
  allowlist = null;
}

export function getHeadlessToolAllowlist(): string[] | null {
  readOnlyActive();
  if (!readOnlyBase) return allowlist ? [...allowlist] : null;
  if (!allowlist) return [...readOnlyBase];
  return [...allowlist].filter((fqn) => readOnlyBase!.has(fqn));
}

export function isHeadlessToolAllowed(fqn: string): boolean {
  readOnlyActive();
  if (readOnlyBase && !readOnlyBase.has(fqn)) return false;
  return allowlist === null || allowlist.has(fqn);
}

export function filterHeadlessTools<T extends { fqn: string }>(tools: T[]): T[] {
  return tools.filter((t) => isHeadlessToolAllowed(t.fqn));
}
