// =============================================================================
// Workspace path constraints (P1)
// Tool-level enforcement of "only write inside the workspace". The prompt alone
// is not enough — models forget it mid-task — so write/edit/mkdir/rm tools gate
// paths through here, and out-of-workspace writes trigger a permission prompt.
// =============================================================================

import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { secretReadsAllowed } from "./secrets.js";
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
export function isInsideSelectedWorkspace(path: string): boolean {
  if (!selectedWorkspace) return false;
  const root = norm(selectedWorkspace);
  const target = norm(path);
  return target === root || target.startsWith(root + "/");
}

/** `.orbloop/workspace/` under the project root (or selected workspace) is a
 *  task-scratch area and never needs a permission prompt. */
export function isScratchWorkspacePath(path: string): boolean {
  const target = norm(path);
  const roots = [getWorkspaceRoot(), ...(selectedWorkspace ? [selectedWorkspace] : [])];
  for (const root of roots) {
    const scratch = norm(join(root, ".orbloop", "workspace"));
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
const PROTECTED_WRITE_SEGMENTS = new Set([".git", ".orbloop", ".claude", ".env"]);

/** Returns a reason when a write/edit/delete targets workspace control metadata. */
export function protectedWriteReason(path: string): string | null {
  if (isScratchWorkspacePath(path)) return null;
  const target = norm(path);
  const roots = [norm(getWorkspaceRoot()), ...(selectedWorkspace ? [norm(selectedWorkspace)] : [])];
  for (const root of roots) {
    if (target === root) return "workspace root";
    if (!target.startsWith(root + "/")) continue;
    const rel = target.slice(root.length + 1);
    for (const seg of rel.split("/")) {
      if (PROTECTED_WRITE_SEGMENTS.has(seg) || seg.startsWith(".env.")) {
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
    if (seg === ".git" || seg === ".orbloop" || seg === "node_modules") {
      return `protected path (${seg})`;
    }
  }
  const ssh = norm(join(homedir(), ".ssh"));
  if (target === ssh || target.startsWith(ssh + "/")) return "SSH config";
  const sys = isSystemWriteBlocked(path);
  if (sys) return sys;
  const prot = protectedWriteReason(path);
  if (prot) return prot;
  return null;
}

/** Cross-platform test hook (unit tests). */
export function _resetSecurityPathsConfigForTest(): void {
  config = {};
  selectedWorkspace = null;
}
