import { reportError } from "../util/error-report.js";

// =============================================================================
// Session GC — bounded disk growth for sessions and checkpoints.
//
// Policy:
//  - Live/current/recently-exited sessions and the newest `keepRecentSessions`
//    are never trashed by GC.
//  - Inactive sessions beyond that floor are moved to `sessions/.trash` when
//    older than `sessionRetentionDays` or when the sessions dir exceeds
//    `maxTotalSessionBytes` (oldest first). Trash is deleted after
//    `trashRetentionHours`.
//  - Checkpoints are pruned to the newest `pruneCheckpointsKeep` for inactive
//    sessions and oversized ones. `maxSessionSizeBytes` is a warning/safety
//    threshold: it triggers checkpoint pruning and `SESSION_OVERSIZED` warnings,
//    never silent truncation/deletion of an active transcript.
// =============================================================================

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  isInstanceRecordLive,
  isInstanceRecordProtected,
  readInstanceRecords,
} from "../observability/metrics-registry.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface SessionGcOptions {
  sessionsDir: string;
  instancesDir?: string;
  /** Current session (and any extra pins) are never trashed. */
  protectedSessionIds?: string[];
  now?: number;
  dryRun?: boolean;
  maxSessionSizeBytes: number;
  sessionRetentionDays: number;
  keepRecentSessions: number;
  maxTotalSessionBytes: number;
  pruneCheckpointsKeep: number;
  trashRetentionHours: number;
}

type SessionGcAction = "trash-session" | "delete-trash" | "prune-checkpoints" | "warn-oversized";

interface SessionGcEntry {
  sessionId: string;
  action: SessionGcAction;
  reason: string;
  bytes: number;
  applied: boolean;
  checkpointIds?: string[];
  trashName?: string;
}

export interface SessionGcReport {
  now: number;
  dryRun: boolean;
  scannedSessions: number;
  scannedTrash: number;
  totalBytesBefore: number;
  totalBytesAfter: number;
  trashedSessionIds: string[];
  removedTrash: string[];
  prunedCheckpointIds: string[];
  entries: SessionGcEntry[];
  warnings: string[];
}

interface CheckpointUsage {
  id: string;
  dir: string;
  bytes: number;
  mtimeMs: number;
}

interface SessionUsage {
  sessionId: string;
  dir: string;
  bytes: number;
  lastActivityMs: number;
  checkpoints: CheckpointUsage[];
}

interface WalkStats {
  bytes: number;
  mtimeMs: number;
}

function walk(dir: string): WalkStats {
  let bytes = 0;
  let mtimeMs = 0;
  let entries: import("node:fs").Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return { bytes: 0, mtimeMs: 0 }; }
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        const sub = walk(p);
        bytes += sub.bytes;
        mtimeMs = Math.max(mtimeMs, sub.mtimeMs);
      } else if (e.isFile()) {
        const st = statSync(p);
        bytes += st.size;
        mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      }
    } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* vanished/unreadable — ignore */ }
  }
  if (!mtimeMs) {
    try { mtimeMs = statSync(dir).mtimeMs; } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* ignore */ }
  }
  return { bytes, mtimeMs };
}

function listSessionIds(sessionsDir: string): string[] {
  let entries: import("node:fs").Dirent[] = [];
  try { entries = readdirSync(sessionsDir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .filter((id) => {
      const dir = join(sessionsDir, id);
      return existsSync(join(dir, "meta.json")) || existsSync(join(dir, "transcript.jsonl")) || existsSync(join(dir, "session-state.json"));
    });
}

function usageFor(sessionsDir: string, sessionId: string): SessionUsage {
  const dir = join(sessionsDir, sessionId);
  const total = walk(dir);
  const checkpoints: CheckpointUsage[] = [];
  const cpDir = join(dir, "checkpoints");
  try {
    for (const e of readdirSync(cpDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(cpDir, e.name);
      const st = walk(p);
      checkpoints.push({ id: e.name, dir: p, bytes: st.bytes, mtimeMs: st.mtimeMs });
    }
  } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* no checkpoints */ }
  checkpoints.sort((a, b) => b.mtimeMs - a.mtimeMs || b.id.localeCompare(a.id));
  return { sessionId, dir, bytes: total.bytes, lastActivityMs: total.mtimeMs, checkpoints };
}

function totalSessionBytes(sessionsDir: string): number {
  let total = 0;
  for (const id of listSessionIds(sessionsDir)) total += walk(join(sessionsDir, id)).bytes;
  return total;
}

function uniqueTrashName(trashDir: string, sessionId: string, now: number): string {
  const base = `${sessionId}-${now}`;
  let name = base;
  let n = 1;
  while (existsSync(join(trashDir, name))) name = `${base}-${n++}`;
  return name;
}

function bytesForList(items: SessionUsage[]): number {
  return items.reduce((sum, s) => sum + s.bytes, 0);
}

/**
 * Run one GC pass. Safe defaults: unknown/extra options fall back to the
 * conservative values used by the config defaults. Never throws on corrupt
 * sessions; failures become warnings and leave data in place.
 */
export function runSessionGc(opts: SessionGcOptions): SessionGcReport {
  const now = opts.now ?? Date.now();
  const dryRun = !!opts.dryRun;
  const sessionsDir = opts.sessionsDir;
  const trashDir = join(sessionsDir, ".trash");
  const instancesDir = opts.instancesDir;
  const keepRecent = Math.max(0, Math.floor(opts.keepRecentSessions || 0));
  const keepCheckpoints = Math.floor(opts.pruneCheckpointsKeep ?? 10);
  const retentionMs = (opts.sessionRetentionDays || 0) > 0 ? opts.sessionRetentionDays * DAY_MS : 0;
  const maxTotal = opts.maxTotalSessionBytes > 0 ? opts.maxTotalSessionBytes : 0;
  const maxSessionSize = opts.maxSessionSizeBytes > 0 ? opts.maxSessionSizeBytes : 0;
  const trashRetentionMs = Math.max(0, opts.trashRetentionHours || 0) * HOUR_MS;

  const report: SessionGcReport = {
    now,
    dryRun,
    scannedSessions: 0,
    scannedTrash: 0,
    totalBytesBefore: 0,
    totalBytesAfter: 0,
    trashedSessionIds: [],
    removedTrash: [],
    prunedCheckpointIds: [],
    entries: [],
    warnings: [],
  };

  // ---- 1. Trash retention ---------------------------------------------------
  let trashEntries: import("node:fs").Dirent[] = [];
  try { trashEntries = readdirSync(trashDir, { withFileTypes: true }); } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* no trash */ }
  for (const e of trashEntries) {
    if (!e.isDirectory()) continue;
    report.scannedTrash++;
    const p = join(trashDir, e.name);
    let mtimeMs = 0;
    try { mtimeMs = statSync(p).mtimeMs; } catch { continue; }
    const age = now - mtimeMs;
    if (age <= trashRetentionMs) continue;
    const bytes = walk(p).bytes;
    let applied = false;
    if (!dryRun) {
      try { rmSync(p, { recursive: true, force: true }); applied = true; } catch (err) {
        report.warnings.push(`trash ${e.name}: delete failed: ${String((err as any)?.message ?? err)}`);
      }
    }
    if (applied || dryRun) {
      report.removedTrash.push(e.name);
    }
    report.entries.push({ sessionId: e.name, action: "delete-trash", reason: "trash-retention", bytes, applied });
  }

  // ---- 2. Scan sessions -----------------------------------------------------
  const sessions = listSessionIds(sessionsDir).map((id) => usageFor(sessionsDir, id));
  report.scannedSessions = sessions.length;
  report.totalBytesBefore = bytesForList(sessions);
  report.totalBytesAfter = report.totalBytesBefore;

  const protectedIds = new Set(opts.protectedSessionIds ?? []);
  if (instancesDir) {
    const records = readInstanceRecords(instancesDir);
    for (const [sid, rec] of records) {
      if (isInstanceRecordProtected(rec, now)) protectedIds.add(sid);
      // Live records always protect; recently exited protect too (grace).
      // isInstanceRecordLive is checked separately to keep the intent explicit.
      if (isInstanceRecordLive(rec, now)) protectedIds.add(sid);
    }
    // A present-but-unreadable instance record means we cannot prove the session
    // is dead. Protect it conservatively rather than risk trashing a live session
    // on a corrupt/partial heartbeat file.
    try {
      for (const name of readdirSync(instancesDir)) {
        if (!name.endsWith(".json")) continue;
        const sid = name.slice(0, -5);
        if (!records.has(sid)) protectedIds.add(sid);
      }
    } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* missing/unreadable instances dir: rely on known records */ }
  }
  const newestIds = new Set(
    [...sessions]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs || a.sessionId.localeCompare(b.sessionId))
      .slice(0, keepRecent)
      .map((s) => s.sessionId),
  );
  const eligible = sessions.filter((s) => !protectedIds.has(s.sessionId) && !newestIds.has(s.sessionId));

  const trashPlan = new Map<string, { reason: string; bytes: number }>();
  // ---- 3. Age retention -----------------------------------------------------
  if (retentionMs > 0) {
    for (const s of eligible) {
      if (now - s.lastActivityMs > retentionMs) {
        trashPlan.set(s.sessionId, { reason: "session-retention", bytes: s.bytes });
      }
    }
  }

  // ---- 4. Total-size eviction (oldest eligible first) -----------------------
  let projectedTotal = report.totalBytesBefore;
  for (const s of sessions) {
    if (trashPlan.has(s.sessionId)) projectedTotal -= s.bytes;
  }
  if (maxTotal > 0 && projectedTotal > maxTotal) {
    const candidates = eligible
      .filter((s) => !trashPlan.has(s.sessionId))
      .sort((a, b) => a.lastActivityMs - b.lastActivityMs || a.sessionId.localeCompare(b.sessionId));
    for (const s of candidates) {
      if (projectedTotal <= maxTotal) break;
      trashPlan.set(s.sessionId, { reason: "total-size", bytes: s.bytes });
      projectedTotal -= s.bytes;
    }
    if (projectedTotal > maxTotal) {
      report.warnings.push(
        `total session bytes ${projectedTotal} still exceed maxTotalSessionBytes ${maxTotal} after GC (protected/live/recent sessions kept).`,
      );
    }
  }

  // ---- 5. Trash sessions ----------------------------------------------------
  for (const s of sessions) {
    const plan = trashPlan.get(s.sessionId);
    if (!plan) continue;
    let applied = false;
    let trashName: string | undefined;
    if (!dryRun) {
      try {
        mkdirSync(trashDir, { recursive: true });
        trashName = uniqueTrashName(trashDir, s.sessionId, now);
        renameSync(s.dir, join(trashDir, trashName));
        // Trash TTL counts from the MOVE time, not the session's old mtime;
        // otherwise a 30-day-old session would be eligible for immediate deletion
        // on the next sweep instead of keeping its 24h recovery window.
        try {
          const d = new Date(now);
          utimesSync(join(trashDir, trashName), d, d);
        } catch  (__ouroborosErr) { reportError("session-gc", __ouroborosErr);  /* best-effort: retention falls back to preserved mtime */ }
        applied = true;
        report.trashedSessionIds.push(s.sessionId);
      } catch (err) {
        report.warnings.push(`session ${s.sessionId}: trash failed: ${String((err as any)?.message ?? err)}`);
      }
    } else {
      report.trashedSessionIds.push(s.sessionId);
    }
    if (applied || dryRun) {
      report.totalBytesAfter -= s.bytes;
      report.entries.push({
        sessionId: s.sessionId,
        action: "trash-session",
        reason: plan.reason,
        bytes: s.bytes,
        applied,
        ...(trashName ? { trashName } : {}),
      });
    }
  }

  // ---- 6. Checkpoint retention + oversized warnings -------------------------
  for (const s of sessions) {
    if (trashPlan.has(s.sessionId)) continue;
    let remaining = s.bytes;
    const keep = keepCheckpoints >= 0 ? keepCheckpoints : 0;
    const overCap = maxSessionSize > 0 && s.bytes > maxSessionSize;
    const inactive = !protectedIds.has(s.sessionId);
    if (keepCheckpoints >= 0 && s.checkpoints.length > keep && (inactive || overCap)) {
      const ids = s.checkpoints.slice(keep).map((c) => c.id);
      const stale = s.checkpoints.slice(keep);
      let freed = 0;
      let applied = false;
      if (!dryRun) {
        applied = true;
        for (const c of stale) {
          try {
            rmSync(c.dir, { recursive: true, force: true });
            report.prunedCheckpointIds.push(c.id);
            freed += c.bytes;
          } catch (err) {
            applied = false;
            report.warnings.push(`checkpoint ${s.sessionId}/${c.id}: prune failed: ${String((err as any)?.message ?? err)}`);
          }
        }
      } else {
        report.prunedCheckpointIds.push(...ids);
        freed = stale.reduce((sum, c) => sum + c.bytes, 0);
      }
      remaining -= freed;
      report.totalBytesAfter -= freed;
      report.entries.push({
        sessionId: s.sessionId,
        action: "prune-checkpoints",
        reason: overCap ? "session-size" : "inactive-retention",
        bytes: freed,
        applied,
        checkpointIds: ids,
      });
    }
    if (overCap && remaining > maxSessionSize) {
      report.warnings.push(
        `session ${s.sessionId} is ${remaining} bytes, above maxSessionSizeBytes ${maxSessionSize}; active transcripts are not truncated (bounded replay + checkpoint pruning only).`,
      );
      report.entries.push({
        sessionId: s.sessionId,
        action: "warn-oversized",
        reason: "session-size",
        bytes: remaining,
        applied: false,
      });
    }
  }

  if (!dryRun) {
    report.totalBytesAfter = totalSessionBytes(sessionsDir);
  } else {
    report.totalBytesAfter = Math.max(0, report.totalBytesAfter);
  }
  return report;
}
