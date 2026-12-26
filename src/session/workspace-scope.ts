// Sessions belong to the workspace directory recorded in meta.workDir. A
// session from another workspace must not be listed or `continue`d here: its
// transcript, relative tool paths and file baselines refer to the old cwd.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sameWorkspacePath } from "../security/paths.js";

/**
 * True when the session directory may be shown/resumed in `workspace`
 * (default: current cwd). Sessions without a workDir are legacy/unscoped and
 * stay visible everywhere; unreadable meta keeps the caller's existing
 * fallback behaviour instead of hiding a session because of an IO error.
 */
export function sessionBelongsToWorkspace(sessionDir: string, workspace: string = process.cwd()): boolean {
  let workDir = "";
  try {
    const meta = JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf-8")) as { workDir?: unknown };
    if (typeof meta?.workDir === "string") workDir = meta.workDir.trim();
  } catch {
    return true; // unreadable/missing meta: keep the caller's existing listing behaviour
  }
  if (!workDir) return true; // legacy/unscoped session
  return sameWorkspacePath(workDir, workspace);
}
