import { reportError } from "../util/error-report.js";

// =============================================================================
// Orbloop Session Lifecycle — Session ID generation, directory creation
// =============================================================================

import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SessionMeta, SessionPaths, SessionState } from "../types/session.js";
import type { OrbloopConfig } from "../types/config.js";
import type { TerminalCapabilities } from "../terminal/detector.js";
import { isValidSessionId } from "../../bin/session-id.js";
import { sameWorkspacePath } from "../security/paths.js";

/**
 * Generate a human-readable, lexicographically sortable session ID.
 * Format: YYYYMMDD-HHmmss-{4 hex chars}
 */
export function generateSessionId(): string {
  const now = new Date();
  const datePart = [
    now.getFullYear().toString(),
    (now.getMonth() + 1).toString().padStart(2, "0"),
    now.getDate().toString().padStart(2, "0"),
  ].join("");

  const timePart = [
    now.getHours().toString().padStart(2, "0"),
    now.getMinutes().toString().padStart(2, "0"),
    now.getSeconds().toString().padStart(2, "0"),
  ].join("");

  const entropy = randomBytes(2).toString("hex"); // 4 hex chars

  return `${datePart}-${timePart}-${entropy}`;
}

/**
 * Get the short display form of a session ID (first 8 chars).
 */
export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, 8);
}

/**
 * Initialize a new session: create directories, write metadata.
 */
export function initSession(
  config: OrbloopConfig,
  caps: TerminalCapabilities,
  workDir: string,
  options: { forceNewSession?: boolean } = {},
): SessionState {
  const sessionsDir = config.storage.sessionsDir.replace(/^~/, () => homedir());

  // Pinned identity: the desktop sets ORBLOOP_SESSION_ID when relaunching an
  // EXISTING agent (role / name / config restarts, ghost restart). Reusing the id
  // keeps group rosters (keyed by sessionId) valid across restarts — otherwise
  // every restart rotates the key and the member silently drifts out of its
  // group. A plain `resume <id>` (session-list) does NOT set this env, so it
  // keeps its documented semantic: load the history into a fresh session.
  // fork must ALWAYS allocate a fresh session even inside a pinned engine
  // (desktop relaunch sets ORBLOOP_SESSION_ID); otherwise it would write
  // fork_messages.json back into the parent's directory.
  const pinned = options.forceNewSession ? "" : process.env.ORBLOOP_SESSION_ID?.trim() || "";
  if (pinned && !isValidSessionId(pinned)) {
    throw new Error(`invalid session id: ${pinned}`);
  }
  let sessionId: string;
  if (pinned) {
    sessionId = pinned;
  } else {
    // Two instances starting in the same second must not share a session dir
    // (that would interleave transcripts and corrupt both sessions).
    sessionId = generateSessionId();
    while (existsSync(join(sessionsDir, sessionId))) sessionId = generateSessionId();
  }

  const sessionDir = join(sessionsDir, sessionId);
  const sidechainsDir = join(sessionDir, "sidechains");

  // Create directories
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(sidechainsDir, { recursive: true });

  const paths: SessionPaths = {
    sessionDir,
    transcriptPath: join(sessionDir, "transcript.jsonl"),
    metaPath: join(sessionDir, "meta.json"),
    sidechainsDir,
  };

  // When re-pinning an existing session, keep its original createdAt instead of
  // clobbering it — this is the SAME session being relaunched, not a new one.
  let createdAt = new Date().toISOString();
  let existingWorkDir = "";
  if (pinned) {
    try {
      const existing = JSON.parse(readFileSync(paths.metaPath, "utf-8")) as SessionMeta;
      if (existing && typeof existing.createdAt === "string") createdAt = existing.createdAt;
      if (existing && typeof existing.workDir === "string") existingWorkDir = existing.workDir;
    } catch  (__orbloopErr) { reportError("session.lifecycle", __orbloopErr);  /* no prior meta — fresh pin */ }
  }
  // A session's transcript/tool results belong to the workspace it was created
  // in. Continuing it from another cwd would silently rewrite meta.workDir and
  // replay old-workspace context here; refuse before touching the meta file.
  if (pinned && existingWorkDir.trim() && !sameWorkspacePath(existingWorkDir, workDir)) {
    throw new Error(`session ${sessionId} belongs to another workspace (${existingWorkDir}); refusing to continue it in ${workDir}`);
  }

  const meta: SessionMeta = {
    sessionId,
    createdAt,
    workDir,
    configSnapshot: JSON.parse(JSON.stringify(config)),
    terminalWidth: caps.width,
    terminalHeight: caps.height,
    isTTY: caps.isTTY,
    colorLevel: caps.colorLevel === "truecolor" ? 24 : caps.colorLevel,
  };

  // Re-pinning an existing session: preserve the durable fields that later boot
  // steps write (desktop owner identity, persisted token spend, conversation
  // title). Without this, a relaunch would wipe them — exactly the kind of
  // "agent-carried info silently lost on restart" the three-tier model forbids.
  if (pinned) {
    try {
      const existing = JSON.parse(readFileSync(paths.metaPath, "utf-8")) as Partial<SessionMeta>;
      if (existing && typeof existing === "object") {
        if (existing.owner !== undefined) meta.owner = existing.owner;
        if (existing.usage !== undefined) meta.usage = existing.usage;
        if (existing.title !== undefined) meta.title = existing.title;
        // The durable role copy — re-pinning (restart) must not wipe it.
        if (existing.role !== undefined) meta.role = existing.role;
      }
    } catch  (__orbloopErr) { reportError("session.lifecycle", __orbloopErr);  /* no prior meta — fresh pin */ }
  }

  // Write metadata
  writeFileSync(paths.metaPath, JSON.stringify(meta, null, 2), "utf-8");

  return {
    meta,
    paths,
    transcriptLineCount: 0,
    startedAt: performance.now(),
    endedAt: null,
  };
}

/**
 * Finalize session: write end metadata, return summary.
 */
export function finalizeSession(state: SessionState): SessionState {
  state.endedAt = performance.now();
  const meta = { ...state.meta, endedAt: new Date().toISOString() };
  writeFileSync(state.paths.metaPath, JSON.stringify(meta, null, 2), "utf-8");
  return { ...state, meta };
}
