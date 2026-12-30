// =============================================================================
// Session-grant scope — what one permission keypress is allowed to widen.
//
// Issue #59: approving a single `curl` used to be written to the audit trail as
// `tool:"*"` with a 1-hour session TTL, so writing files and `bash` overwrites
// stopped asking. A session-wide grant still exists, but it is now a deliberate
// two-step choice and it never covers the tools that change the workspace or
// run shell commands. The prompt text, the JIT token and the audit record all
// read their tool list from this module so they cannot drift apart.
// =============================================================================

/** Tools a session-wide ("all") grant must never auto-cover (issue #59). */
export const SESSION_ALL_EXCLUDED_TOOL_KEYS = ["write", "edit", "rm", "bash"] as const;

/** Examples of dangerous tools an "all other tools" grant DOES cover. The prompt
 *  must say so: `curl`/`docker`/`db`/`groups` have side effects, so the grant is
 *  not "read-only" and must not read like that. */
export const SESSION_ALL_INCLUDED_EXAMPLE_KEYS = ["curl", "docker", "db", "groups"] as const;

/** What the user actually approved: every (non-excluded) tool, or one exact tool. */
type GrantScopeKind = "all" | "tool";

/** Audit provenance for a grant: which tool raised the prompt and what it covers. */
export interface GrantScope {
  /** Tool that raised the prompt (as the prompt path saw it, e.g. `orbloop_curl`). */
  triggerTool: string;
  grantedScope: GrantScopeKind;
  /** Exact tool names (`orbloop:curl`) for a `tool` grant. */
  grantedTools?: string[];
  /** Tools a `tool:"*"` grant explicitly does not cover; `[]` = really all tools. */
  excludedTools?: string[];
}

/** Tool names arrive as `orbloop_bash`, `orbloop:bash`, `claude-code_edit`, … */
export function toolNameSegments(toolName: string): string[] {
  return String(toolName ?? "").trim().toLowerCase().split(/[:_-]+/).filter(Boolean);
}

/** True for write/edit/rm/bash — the class a session-wide grant must not cover. */
export function isSessionAllExcluded(toolName: string): boolean {
  return !wildcardGrantCovers(toolName, SESSION_ALL_EXCLUDED_TOOL_KEYS);
}

/** Does a `tool:"*"` grant cover this tool? `excluded` defaults to the #59 list,
 *  so a legacy wildcard token (no `excludedTools` field) is treated as a session
 *  grant, not as an "all tools really" mode token. */
export function wildcardGrantCovers(toolName: string, excluded?: readonly string[]): boolean {
  const list = excluded ?? SESSION_ALL_EXCLUDED_TOOL_KEYS;
  if (list.length === 0) return true;
  const keys = new Set(list.map((k) => String(k).toLowerCase()));
  return !toolNameSegments(toolName).some((s) => keys.has(s));
}

/** Human list of the carve-outs; the prompt line and the audit reason both use it. */
export function excludedToolKeysText(sep = " / "): string {
  return SESSION_ALL_EXCLUDED_TOOL_KEYS.join(sep);
}

/** Human list of the side-effecting tools the grant still covers. */
export function includedToolKeysText(sep = " / "): string {
  return SESSION_ALL_INCLUDED_EXAMPLE_KEYS.join(sep);
}

/** `orbloop_bash` → `orbloop:bash` (the fqn form JIT tokens and tools use). */
export function toolFqn(toolName: string): string {
  return String(toolName ?? "").trim().replace(/_/g, ":");
}

/** `orbloop_curl` → `curl` for the prompt line. */
export function shortToolName(toolName: string): string {
  return String(toolName ?? "").replace(/orbloop_/g, "").replace(/_/g, " ").trim();
}

/** Scope descriptor for a single-tool grant. */
export function toolGrantScope(triggerTool: string): GrantScope {
  const fqn = toolFqn(triggerTool);
  return { triggerTool, grantedScope: "tool", grantedTools: [fqn] };
}

/** Scope descriptor for a session-wide grant. Callers pass `[]` only for the
 *  `bypass` mode (an explicit config choice, not a user session grant). */
export function allToolsGrantScope(triggerTool: string, excluded: readonly string[] = SESSION_ALL_EXCLUDED_TOOL_KEYS): GrantScope {
  return { triggerTool, grantedScope: "all", excludedTools: [...excluded] };
}
