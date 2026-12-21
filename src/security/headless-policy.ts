// Headless (unattended) tool allowlist. Used by WeChat shared runtime:
// - repl.mkTools filters the model-facing tool schema;
// - ToolExecutor enforces centrally before any execution, so a hallucinated or
//   alias-resolved call cannot bypass the missing schema entry.
// Default null = interactive/normal runtime unchanged.
let allowlist: Set<string> | null = null;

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
