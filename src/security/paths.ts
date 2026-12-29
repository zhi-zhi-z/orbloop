// =============================================================================
// Workspace path constraints (P1)
// Tool-level enforcement of "only write inside the workspace". The prompt alone
// is not enough — models forget it mid-task — so write/edit/mkdir/rm tools gate
// paths through here, and out-of-workspace writes trigger a permission prompt.
// =============================================================================

import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { secretReadsAllowed, isSecretPath } from "./secrets.js";
import {
  canonicalPath,
  normalizeCanonicalPath,
  sameWorkspacePath,
  isSystemWriteBlockedNormalized,
  checkWorkspaceChoice,
} from "../../bin/workspace-choice.js";

export { canonicalPath, normalizeCanonicalPath, sameWorkspacePath, isSystemWriteBlockedNormalized, checkWorkspaceChoice };

export interface SecurityPathsConfig {
  workspaceRoot?: string;
  allowedWritePaths?: string[];
  /** Persisted "workspace the user selected" (desktop/CLI). */
  selectedWorkspace?: string;
  /** Opt-in for reading secret-like files (.env, keys, credentials); default deny. */
  allowSecretReads?: boolean;
}

let config: SecurityPathsConfig = {};
/** The workspace the user explicitly selected. null = none selected → writes denied. */
let selectedWorkspace: string | null = null;

/** Called once at startup with the merged security config (see config/defaults.ts). */
export function setSecurityPathsConfig(cfg: SecurityPathsConfig): void {
  config = cfg ?? {};
  if (typeof cfg?.selectedWorkspace === "string" && cfg.selectedWorkspace.trim()) {
    selectedWorkspace = resolve(cfg.selectedWorkspace.trim());
  }
}

/**
 * Select (or clear, with null/"") the workspace writes are allowed in.
 * The project root (`workspaceRoot`) is the READ set / desanitization root; it
 * is NOT writable by default anymore. Callers must select a workspace — the CLI
 * selects its project root at startup so the default flow keeps working, while a
 * worker with no selection gets a clear "outside workspace" denial.
 */
export function setSelectedWorkspace(dir: string | null | undefined): void {
  selectedWorkspace = dir && String(dir).trim() ? resolve(String(dir).trim()) : null;
}

/** Currently selected workspace, or null when none is selected. */
export function getSelectedWorkspace(): string | null {
  return selectedWorkspace;
}

/** True only when env/config explicitly opts into secret-file reads. */
export function isSecretReadAllowed(): boolean {
  return secretReadsAllowed(config.allowSecretReads);
}

/** True if `path` lives inside the selected workspace (false when none selected). */
function isInsideSelectedWorkspace(path: string): boolean {
  if (!selectedWorkspace) return false;
  const root = norm(selectedWorkspace);
  const target = norm(path);
  return target === root || target.startsWith(root + "/");
}

/** Canonical scratch roots (`<root>/.orbloop/workspace`) for the project root and
 *  the selected workspace. Exported so the per-turn environment block reports the
 *  same directories the write guard exempts, instead of a second copy. */
export function getScratchWorkspacePaths(): string[] {
  const roots = [getWorkspaceRoot(), ...(selectedWorkspace ? [selectedWorkspace] : [])];
  return roots.map((root) => norm(join(root, ".orbloop", "workspace")));
}

/** `.orbloop/workspace/` under the project root (or selected workspace) is a
 *  task-scratch area and never needs a permission prompt. */
function isScratchWorkspacePath(path: string): boolean {
  const target = norm(path);
  for (const scratch of getScratchWorkspacePaths()) {
    if (target === scratch || target.startsWith(scratch + "/")) return true;
  }
  return false;
}

/** Workspace root — config `security.workspaceRoot` ?? cwd. */
export function getWorkspaceRoot(): string {
  return resolve(config.workspaceRoot || process.cwd());
}

function norm(p: string): string {
  return normalizeCanonicalPath(p);
}

/** True if `path` equals the workspace root or lives underneath it. */
export function isInsideWorkspace(path: string): boolean {
  const root = norm(getWorkspaceRoot());
  const target = norm(path);
  return target === root || target.startsWith(root + "/");
}

/** True if `path` matches one of config `security.allowedWritePaths` (prefix match). */
export function isAllowedOutsideWrite(path: string): boolean {
  const target = norm(path);
  for (const allowed of config.allowedWritePaths ?? []) {
    const a = norm(allowed);
    if (target === a || target.startsWith(a + "/")) return true;
  }
  return false;
}

/** Raw configured write-allow roots (for hot loops that canonicalize once). */
export function getAllowedWriteRoots(): string[] {
  return [...(config.allowedWritePaths ?? [])];
}

/** Hard system-path block: returns a reason string, or null if the path is not system-protected. */
export function isSystemWriteBlocked(path: string): string | null {
  return isSystemWriteBlockedNormalized(norm(path));
}

// Workspace metadata / agent-control files that write/edit/rm may never touch
// through the file tools. `.orbloop/workspace` is the explicit scratch exception.
export const PROTECTED_WRITE_SEGMENTS: ReadonlySet<string> = new Set([".git", ".orbloop", ".claude", ".env"]);
/** Filename prefixes treated like PROTECTED_WRITE_SEGMENTS (`.env.local`, ...). */
export const PROTECTED_WRITE_PREFIXES: readonly string[] = [".env."];

// Path segments whose deletion is always refused by the delete guard, even
// outside the workspace (there is no safe "delete my .git").
export const PROTECTED_DELETE_SEGMENTS: ReadonlySet<string> = new Set([".git", ".orbloop", "node_modules"]);

/** Roots outside the workspace whose deletion is always refused (SSH config). */
export function getProtectedDeleteRoots(): string[] {
  return [norm(join(homedir(), ".ssh"))];
}

/** Returns a reason when a write/edit/delete targets workspace control metadata. */
function protectedWriteReason(path: string): string | null {
  if (isScratchWorkspacePath(path)) return null;
  const target = norm(path);
  const roots = [norm(getWorkspaceRoot()), ...(selectedWorkspace ? [norm(selectedWorkspace)] : [])];
  for (const root of roots) {
    if (target === root) return "workspace root";
    if (!target.startsWith(root + "/")) continue;
    const rel = target.slice(root.length + 1);
    for (const seg of rel.split("/")) {
      if (PROTECTED_WRITE_SEGMENTS.has(seg) || PROTECTED_WRITE_PREFIXES.some((p) => seg.startsWith(p))) {
        return `protected workspace metadata (${seg})`;
      }
    }
  }
  return null;
}

/** Extra hard-delete protections on top of guardWrite (case-insensitive, realpath). */
export function protectedDeleteReason(path: string): string | null {
  const target = norm(path);
  const segments = target.split("/");
  for (const seg of segments) {
    if (PROTECTED_DELETE_SEGMENTS.has(seg)) {
      return `protected path (${seg})`;
    }
  }
  for (const root of getProtectedDeleteRoots()) {
    if (target === root || target.startsWith(root + "/")) return "SSH config";
  }
  const sys = isSystemWriteBlocked(path);
  if (sys) return sys;
  const prot = protectedWriteReason(path);
  if (prot) return prot;
  return null;
}

// -----------------------------------------------------------------------------
// Pure judgments (no prompt, no I/O) — shared by the file tools and by bash.
//
// guardWrite()/guardRead() below answer "may this tool touch this path", and for
// an out-of-workspace target they ASK THE USER. A caller that already has its own
// approval step (orbloop:bash does: the whole command is approved before it runs)
// must not trigger a second prompt — it needs the decision without the prompt.
// These three verdicts are that shared decision; a "needs-approval" verdict is
// exactly the point where the file tools prompt and bash must not.
// -----------------------------------------------------------------------------
export type PathVerdict =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "needs-approval"; reason: string };

/** Judgment for a write/edit target: system paths and workspace metadata are a
 *  hard deny; anything inside the write set is allowed; the rest needs approval. */
export function judgeWritePath(path: string): PathVerdict {
  const sys = isSystemWriteBlocked(path);
  if (sys) return { kind: "deny", reason: `Blocked: cannot write to ${sys}: ${path}` };
  const prot = protectedWriteReason(path);
  if (prot) return { kind: "deny", reason: `Blocked: ${prot}: ${path}` };
  // Task scratch space never prompts.
  if (isScratchWorkspacePath(path)) return { kind: "allow" };
  if (isInsideSelectedWorkspace(path) || isAllowedOutsideWrite(path)) return { kind: "allow" };
  // Outside the selected workspace the coordinator prompts the user; a worker has
  // no hook and gets this message as a hard deny. With no workspace selected the
  // project root is NOT implicitly writable: say so instead of denying silently.
  const selected = getSelectedWorkspace();
  return {
    kind: "needs-approval",
    reason: selected
      ? `Denied: outside workspace — ${path}`
      : `Denied: outside workspace — no workspace selected (project root ${getWorkspaceRoot()} is read-only for writes by default); select a workspace first: ${path}`,
  };
}

/** Judgment for a read target: secret-like files are a deny unless opted in,
 *  the project root + allowed roots are readable, the rest needs approval. */
export function judgeReadPath(path: string): PathVerdict {
  if (isSecretPath(path) && !isSecretReadAllowed()) {
    return {
      kind: "deny",
      reason: `Blocked: secret-like file (${path}) requires explicit opt-in — set security.allowSecretReads=true or ORBLOOP_ALLOW_SECRET_READS=1 for redacted reads`,
    };
  }
  if (isInsideWorkspace(path) || isAllowedOutsideWrite(path)) return { kind: "allow" };
  return { kind: "needs-approval", reason: `需要用户授权：路径在工作区外，未获授权 — ${path}` };
}

/** Judgment for a delete target: hard-delete protections first, then the write
 *  rules (a delete is a write that removes the path). */
export function judgeDeletePath(path: string): PathVerdict {
  const prot = protectedDeleteReason(path);
  if (prot) return { kind: "deny", reason: `DENIED: Cannot delete protected path: ${path} (${prot})` };
  return judgeWritePath(path);
}

/** Cross-platform test hook (unit tests). */
export function _resetSecurityPathsConfigForTest(): void {
  config = {};
  selectedWorkspace = null;
}
