// Shared workspace-choice rules (plain ESM: imported by desktop/bridge.mjs
// under bare node, and by src/security/paths.ts under tsx).
//
// This is the ONE definition of canonical path comparison and the
// root/home/system workspace refusals, so the desktop bridge (startup and
// child-less switch) and the engine's `workspace_check` cannot drift apart.
import { resolve, join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { realpathSync, existsSync, statSync } from "node:fs";

/** Expand ~ then canonicalize through symlinks/junctions. For paths that do not
 *  exist yet, resolve the nearest existing ancestor and append the tail, so a
 *  junction/symlink parent cannot make a lexical "inside workspace" path point
 *  outside. */
export function canonicalPath(p) {
  let expanded = p.trim();
  if (expanded === "~") expanded = homedir();
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = join(homedir(), expanded.slice(2));
  }
  let current = resolve(expanded);
  const tail = [];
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
export function normalizeCanonicalPath(p) {
  return canonicalPath(p).replace(/[\\/]+/g, "/").toLowerCase();
}

/** Comparison key: canonical path, case-folded only where the filesystem is
 *  case-insensitive by default (Windows). POSIX directories differing only in
 *  case are different workspaces. */
function workspaceKey(p) {
  const c = canonicalPath(p).replace(/[\\/]+/g, "/");
  return process.platform === "win32" ? c.toLowerCase() : c;
}

/** True when two paths name the same directory after resolving aliases/case. */
export function sameWorkspacePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = a.trim();
  const y = b.trim();
  if (!x || !y) return false;
  return workspaceKey(x) === workspaceKey(y);
}

// System paths that are never writable by the agent regardless of workspace config.
const SYSTEM_WRITE_BLOCKS = [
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
export function isSystemWriteBlockedNormalized(target) {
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

/**
 * Validate a directory the user picked as the new workspace (desktop switch,
 * startup `--workspace`, and the engine's `workspace_check`). A filesystem root,
 * the home directory itself and the system dirs guardWrite already hard-blocks
 * are mistakes, not workspaces — catching them HERE keeps one rule set instead
 * of a second copy in the desktop shell.
 */
export function checkWorkspaceChoice(dir) {
  const raw = String(dir ?? "").trim();
  if (!raw) return { ok: false, error: "empty path" };
  const abs = resolve(raw);
  try {
    if (!existsSync(abs)) return { ok: false, error: `workspace does not exist: ${abs}` };
    if (!statSync(abs).isDirectory()) return { ok: false, error: `workspace is not a directory: ${abs}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `workspace is not readable: ${abs} (${msg})` };
  }
  const canonical = canonicalPath(abs);
  if (dirname(canonical) === canonical) {
    return { ok: false, error: `refusing to use a filesystem root as the workspace: ${abs}` };
  }
  if (sameWorkspacePath(abs, homedir())) {
    return { ok: false, error: `refusing to use the home directory itself as the workspace: ${abs}` };
  }
  const target = normalizeCanonicalPath(abs);
  const sys = isSystemWriteBlockedNormalized(target);
  if (sys) return { ok: false, error: `refusing to use a ${sys} as the workspace: ${abs}` };
  // guardWrite only blocks System32/System under Windows, but the Windows
  // directory itself (or a subdir like Temp) is still not a project workspace.
  const noDrive = target.replace(/^[a-z]:/, "");
  if (noDrive === "/windows" || noDrive.startsWith("/windows/")) {
    return { ok: false, error: `refusing to use a system directory (Windows) as the workspace: ${abs}` };
  }
  return { ok: true, root: abs };
}
