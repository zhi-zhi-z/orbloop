// =============================================================================
// Permission mode policy — turns `permissions.defaultMode` into a concrete
// decision for the coordinator permission prepass.
//
// Modes:
//   ask          — prompt for every dangerous tool (default; non-TTY denies)
//   accept-edits — auto-allow workspace file edits (write/edit/mkdir) only
//   bypass       — auto-allow all permission prompts
//
// Hard guards live elsewhere and still apply under bypass: system-path write
// blocking, dangerous-command classification, group/autonomy policy gates.
// =============================================================================

import type { PermissionMode } from "../types/config.js";

export function normalizePermissionMode(value: unknown): PermissionMode {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "accept-edits" || v === "bypass") return v;
  return "ask";
}

/** Tool names arrive as `ouroboros_write`, `claude-code_edit`, etc. */
export function isEditToolName(toolName: string): boolean {
  const n = String(toolName ?? "").trim().toLowerCase().replace(/^(?:ouroboros|claude-code)_/, "");
  return n === "write" || n === "edit" || n === "mkdir";
}

/**
 * Return true when the configured mode auto-allows this tool, or null when the
 * normal prompt/delegate/TTY path should decide. Only `true`/null are returned
 * (there is no auto-deny mode beyond the existing non-TTY default).
 */
export function permissionModeAutoAllow(
  mode: PermissionMode | string | null | undefined,
  toolName: string,
): true | null {
  const m = normalizePermissionMode(mode);
  if (m === "bypass") return true;
  if (m === "accept-edits" && isEditToolName(toolName)) return true;
  return null;
}
