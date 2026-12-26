// =============================================================================
// Workspace path constraints (P1)
// Tool-level enforcement of "only write inside the workspace". The prompt alone
// is not enough — models forget it mid-task — so write/edit/mkdir/rm tools gate
// paths through here, and out-of-workspace writes trigger a permission prompt.
// =============================================================================

import { resolve, join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { realpathSync, existsSync, statSync } from "node:fs";
import { secretReadsAllowed } from "./secrets.js";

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

/** Expand ~ then canonicalize through symlinks/junctions. For paths that do not
 *  exist yet, resolve the nearest existing ancestor and append the tail, so a
 *  junction/symlink parent cannot make a lexical "inside workspace" path point
 *  outside. */
export function canonicalPath(p: string): string {
  let expanded = p.trim();
  if (expanded === "~") expanded = homedir();
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = join(homedir(), expanded.slice(2));
  }
  let current = resolve(expanded);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(expanded);
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** Normalize for comparison: canonical absolute, forward slashes, case-folded (Windows-safe). */
export function normalizeCanonicalPath(p: string): string {
  return canonicalPath(p).replace(/[\\/]+/g, "/").toLowerCase();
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

// System paths that are never writable by the agent regardless of workspace config.
const SYSTEM_WRITE_BLOCKS: Array<{ prefix: string; reason: string }> = [
  { prefix: "/windows/system32", reason: "system directory" },
  { prefix: "/windows/system", reason: "system directory" },
  { prefix: "/program files", reason: "program files" },
  { prefix: "/program files (x86)", reason: "program files" },
  { prefix: "/etc", reason: "system config" },
  { prefix: "/usr", reason: "system directory" },
  { prefix: "/bin", reason: "system directory" },
  { prefix: "/sbin", reason: "system directory" },
  { prefix: "/boot", reason: "system directory" },
  { prefix: "/dev", reason: "system device" },
  { prefix: "/proc", reason: "system device" },
  { prefix: "/sys", reason: "system device" },
  { prefix: "/var", reason: "system directory" },
];

/** Hot-path variant: `target` must already be canonical, lowercased, with `/`. */
export function isSystemWriteBlockedNormalized(target: string): string | null {
  // Windows: "c:/windows/system32/..." → "/windows/system32/..." so the
  // drive-agnostic prefixes below match. No false positives: only paths at the
  // drive root (real system dirs) drop their drive letter this way.
  const targetNoDrive = target.replace(/^[a-z]:/, "");
  for (const { prefix, reason } of SYSTEM_WRITE_BLOCKS) {
    if (target === prefix || target.startsWith(prefix + "/")) {
      return reason;
    }
    if (targetNoDrive === prefix || targetNoDrive.startsWith(prefix + "/")) {
      return reason;
    }
  }
  return null;
}

/** Hard system-path block: returns a reason string, or null if the path is not system-protected. */
export function isSystemWriteBlocked(path: string): string | null {
  return isSystemWriteBlockedNormalized(norm(path));
}

/**
 * Validate a directory the user picked as the new workspace (desktop switch, and
 * `workspace_set`). A filesystem root, the home directory itself and the system
 * dirs guardWrite already hard-blocks are mistakes, not workspaces — catching
 * them HERE keeps one rule set instead of a second copy in the desktop shell.
 */
export function checkWorkspaceChoice(dir: string): { ok: true; root: string } | { ok: false; error: string } {
  const raw = String(dir ?? "").trim();
  if (!raw) return { ok: false, error: "empty path" };
  const abs = resolve(raw);
  try {
    if (!existsSync(abs)) return { ok: false, error: `workspace does not exist: ${abs}` };
    if (!statSync(abs).isDirectory()) return { ok: false, error: `workspace is not a directory: ${abs}` };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `workspace is not readable: ${abs} (${msg})` };
  }
  const canonical = canonicalPath(abs);
  if (dirname(canonical) === canonical) {
    return { ok: false, error: `refusing to use a filesystem root as the workspace: ${abs}` };
  }
  if (norm(abs) === norm(homedir())) {
    return { ok: false, error: `refusing to use the home directory itself as the workspace: ${abs}` };
  }
  const sys = isSystemWriteBlocked(abs);
  if (sys) return { ok: false, error: `refusing to use a ${sys} as the workspace: ${abs}` };
  return { ok: true, root: abs };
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
