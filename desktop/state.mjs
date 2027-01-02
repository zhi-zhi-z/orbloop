// Desktop state (Electron only): remember the last workspace and a bounded
// recent-workspaces list in <data home>/desktop-state.json.
//
// Node built-ins only. Nothing here touches config.yaml / security.workspaceRoot,
// and nothing is written outside the data home (ORBLOOP_DATA_HOME or ~/.orbloop).
// Handoff for feedback collection (#82 / #89 D5): desktop-state.json contains
// absolute workspace paths and must be excluded from any feedback pack.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkWorkspaceChoice, sameWorkspacePath } from "../bin/workspace-choice.js";

export const STATE_VERSION = 1;
export const MAX_RECENT_WORKSPACES = 8;
export const STATE_FILE_NAME = "desktop-state.json";

export function defaultDataHome() {
  const env = String(process.env.ORBLOOP_DATA_HOME ?? "").trim();
  return env ? resolve(env) : join(homedir(), ".orbloop");
}

export function stateFilePath(dataHome) {
  const dir = dataHome ? resolve(String(dataHome)) : defaultDataHome();
  return join(dir, STATE_FILE_NAME);
}

export function emptyDesktopState() {
  return { version: STATE_VERSION, lastWorkspace: "", recentWorkspaces: [] };
}

/** Coerce arbitrary parsed JSON into the canonical shape (dedupe aliases, cap). */
export function normalizeDesktopState(raw, maxRecent = MAX_RECENT_WORKSPACES) {
  const out = emptyDesktopState();
  const cap = Number.isFinite(Number(maxRecent)) && Number(maxRecent) > 0 ? Math.floor(Number(maxRecent)) : MAX_RECENT_WORKSPACES;
  const add = (value) => {
    if (typeof value !== "string") return;
    const p = value.trim();
    if (!p) return;
    if (out.recentWorkspaces.some((x) => sameWorkspacePath(x, p))) return;
    if (out.recentWorkspaces.length >= cap) return;
    out.recentWorkspaces.push(p);
  };
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const recent = Array.isArray(src.recentWorkspaces) ? src.recentWorkspaces : [];
  for (const p of recent) add(p);
  let last = typeof src.lastWorkspace === "string" ? src.lastWorkspace.trim() : "";
  if (last) {
    if (!out.recentWorkspaces.some((x) => sameWorkspacePath(x, last))) {
      out.recentWorkspaces.unshift(last);
      if (out.recentWorkspaces.length > cap) out.recentWorkspaces.length = cap;
    }
  } else if (out.recentWorkspaces.length > 0) {
    last = out.recentWorkspaces[0];
  }
  out.lastWorkspace = last;
  return out;
}

/** Load state; missing/corrupt files degrade to an empty state (never throw). */
export function loadDesktopState({ dataHome } = {}) {
  const file = stateFilePath(dataHome);
  try {
    if (!existsSync(file)) return emptyDesktopState();
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return normalizeDesktopState(parsed);
  } catch {
    return emptyDesktopState();
  }
}

/** Atomically write state (0600). Returns the normalized state written. */
export function saveDesktopState(state, { dataHome } = {}) {
  const normalized = normalizeDesktopState(state);
  const file = stateFilePath(dataHome);
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, file);
  return normalized;
}

/** Record a workspace as current + most-recent (alias/case dedupe, capped). */
export function recordWorkspace(state, workspace, { maxRecent = MAX_RECENT_WORKSPACES } = {}) {
  const base = normalizeDesktopState(state, maxRecent);
  const p = typeof workspace === "string" ? workspace.trim() : "";
  if (!p) return base;
  const recent = [p, ...base.recentWorkspaces.filter((x) => !sameWorkspacePath(x, p))].slice(0, maxRecent);
  return { version: STATE_VERSION, lastWorkspace: p, recentWorkspaces: recent };
}

/**
 * Startup resolution order (desktop/Electron):
 *   explicit (--workspace / ORBLOOP_DESKTOP_WORKSPACE)  -> error if invalid/empty
 *   persisted lastWorkspace (must still be a valid choice; ignored if not)
 *   cwd (only when it passes the same workspace-choice rules)
 *   none -> { workspace: null, source: "none" } (window opens with the chooser)
 */
export function resolveStartupWorkspace({ cliWorkspace, envWorkspace, cwd, state, validate = checkWorkspaceChoice } = {}) {
  const explicitProvided = cliWorkspace !== undefined && cliWorkspace !== null
    ? true
    : (typeof envWorkspace === "string" && envWorkspace.trim() !== "");
  if (explicitProvided) {
    const raw = cliWorkspace !== undefined && cliWorkspace !== null ? String(cliWorkspace) : String(envWorkspace);
    const check = validate(raw);
    if (!check || !check.ok) throw new Error((check && check.error) || "invalid workspace");
    return { workspace: check.root, source: "explicit" };
  }
  const persisted = state && typeof state === "object" ? String(state.lastWorkspace || "").trim() : "";
  if (persisted) {
    const check = validate(persisted);
    if (check && check.ok) return { workspace: check.root, source: "persisted" };
  }
  const cwdRaw = typeof cwd === "string" ? cwd.trim() : "";
  if (cwdRaw) {
    const check = validate(cwdRaw);
    if (check && check.ok) return { workspace: check.root, source: "cwd" };
  }
  return { workspace: null, source: "none" };
}

/** Recent list for the UI: valid choices excluding the current workspace. */
export function recentWorkspacesForUi(state, current, { validate = checkWorkspaceChoice } = {}) {
  const valid = validRecentWorkspaces(state, { validate });
  return current ? valid.filter((x) => !sameWorkspacePath(x, current)) : valid;
}

/** Recent list for the UI: valid choices only (deleted/invalid entries are skipped). */
export function validRecentWorkspaces(state, { validate = checkWorkspaceChoice } = {}) {
  const base = normalizeDesktopState(state);
  const out = [];
  for (const p of base.recentWorkspaces) {
    const check = validate(p);
    if (check && check.ok && !out.some((x) => sameWorkspacePath(x, check.root))) out.push(check.root);
  }
  return out;
}
