// =============================================================================
// File Lock — cross-process mutual exclusion via O_EXCL lock files.
// Strict by default: if the lock cannot be acquired, the caller's write does
// NOT run unlocked. Callers that are genuinely best-effort must opt in with
// { bestEffort: true } explicitly.
// =============================================================================

import { openSync, closeSync, unlinkSync, statSync, writeSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { reportError } from "../util/error-report.js";

/** Synchronous sleep (Node has no sync sleep — Atomics.wait blocks the thread). */
function syncSleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch  (e){  /* Atomics unavailable — fall through */  reportError("coordination.file-lock", e); }
}

export interface FileLockOptions {
  /** A lock file older than this (ms) is treated as stale if its owner is dead/unknown. */
  ttlMs?: number;
  /** Max acquisition attempts before failing (strict) or running unlocked (bestEffort). */
  retries?: number;
  /** Delay between attempts (ms). */
  retryDelayMs?: number;
  /** Explicit opt-in to legacy fail-open behavior. Default false (throw). */
  bestEffort?: boolean;
}

class FileLockError extends Error {
  code = "EFILELOCK";
  path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "FileLockError";
    this.path = path;
  }
}

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  acquiredAt: number;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) {
    return e?.code === "EPERM"; // exists but owned by another user
  }
}

function readOwner(lockPath: string): LockOwner | null {
  try {
    const o = JSON.parse(readFileSync(lockPath, "utf-8"));
    if (o && typeof o === "object" && typeof o.token === "string" && typeof o.pid === "number") return o as LockOwner;
  } catch  (e){  /* legacy plain-text/unreadable lock */  reportError("coordination.file-lock", e); }
  return null;
}

/**
 * Run `fn` while holding an exclusive lock on `<path>.lock`.
 * - Strict (default): failure throws FileLockError; fn is NOT executed.
 * - bestEffort: legacy behavior (run fn unlocked after giving up), only when
 *   the caller explicitly opts in.
 * Ownership is recorded (pid/host/token); stale locks are broken only when the
 * owner is provably dead (same host) or the TTL passed for unknown/remote owners.
 */
export function withFileLock<T>(path: string, fn: () => T, opts: FileLockOptions = {}): T {
  const ttlMs = opts.ttlMs ?? 10_000;
  const retries = opts.retries ?? 20;
  const retryDelayMs = opts.retryDelayMs ?? 25;
  const lockPath = `${path}.lock`;
  const owner: LockOwner = { pid: process.pid, host: hostname(), token: randomUUID(), acquiredAt: Date.now() };
  let acquired = false;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try { writeSync(fd, JSON.stringify(owner)); } finally { try { closeSync(fd); } catch  (e){  /* closed */  reportError("coordination.file-lock", e); } }
      acquired = true;
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST") {
        // Permission/disk error — retrying usually doesn't help.
        if (opts.bestEffort) return fn();
        throw new FileLockError(path, `cannot create lock ${lockPath}: ${err?.code || err?.message || err}`);
      }
      let stale = false;
      try {
        const st = statSync(lockPath);
        const age = Date.now() - st.mtimeMs;
        const existing = readOwner(lockPath);
        if (existing) {
          if (existing.host === owner.host) {
            // Same host: trust pid liveness; a live owner is never stolen by TTL.
            stale = !pidAlive(existing.pid);
          } else {
            stale = age > ttlMs; // remote owner: TTL heuristic only
          }
        } else {
          stale = age > ttlMs; // legacy/unknown owner: TTL heuristic
        }
        if (stale) {
          // Only remove if the owner token is still the one we judged stale
          // (best-effort re-check to avoid deleting a freshly acquired lock).
          const again = readOwner(lockPath);
          const sameLock = existing ? (!again || again.token === existing.token) : !again;
          if (sameLock) {
            try { unlinkSync(lockPath); } catch  (e){  /* vanished */  reportError("coordination.file-lock", e); }
            continue;
          }
        }
      } catch { continue; /* vanished between attempts — retry immediately */ }
      if (attempt >= retries) break;
      syncSleep(retryDelayMs);
    }
  }

  if (!acquired) {
    if (opts.bestEffort) return fn();
    throw new FileLockError(path, `lock busy after ${retries + 1} attempts: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    // Release only our own lock (token check): never delete a lock another
    // process acquired after ours was broken/expired.
    try {
      const cur = readOwner(lockPath);
      if (cur?.token === owner.token) unlinkSync(lockPath);
    } catch  (e){  /* lock already gone or unreadable */  reportError("coordination.file-lock", e); }
  }
}
