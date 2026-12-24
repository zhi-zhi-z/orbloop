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
  /** Base delay between attempts (ms); grows exponentially with jitter, capped. */
  retryDelayMs?: number;
  /** Wall-clock cap on total waiting (ms). Bounds the worst case regardless of retries. */
  maxWaitMs?: number;
  /** Explicit opt-in to legacy fail-open behavior. Default false (throw). */
  bestEffort?: boolean;
}

/** Per-sleep ceiling: backoff never waits longer than this in one go. */
const MAX_BACKOFF_MS = 500;

/**
 * Windows-only transient create/unlink failures. A lock file that another
 * process is deleting (delete-pending) makes `open(..., "wx")` fail with EPERM/
 * EACCES/EBUSY/ENOENT for a few ms — a retryable condition, not a broken path.
 */
const TRANSIENT_WIN_CREATE_ERRORS = new Set(["EPERM", "EACCES", "EBUSY", "ENOENT"]);

/** Exponential backoff with 50–100% jitter, so N waiters do not poll in lockstep. */
function backoffDelayMs(baseMs: number, attempt: number): number {
  const grown = Math.min(baseMs * 2 ** Math.min(attempt, 8), MAX_BACKOFF_MS);
  return Math.max(1, Math.round(grown * (0.5 + Math.random() * 0.5)));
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
  const maxWaitMs = opts.maxWaitMs ?? 4_000;
  const lockPath = `${path}.lock`;
  const owner: LockOwner = { pid: process.pid, host: hostname(), token: randomUUID(), acquiredAt: Date.now() };
  const startedAt = Date.now();
  const deadline = startedAt + maxWaitMs;
  let acquired = false;
  let attempts = 0;
  let lastCode: string | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    attempts = attempt + 1;
    try {
      const fd = openSync(lockPath, "wx");
      try { writeSync(fd, JSON.stringify(owner)); } finally { try { closeSync(fd); } catch  (e){  /* closed */  reportError("coordination.file-lock", e); } }
      acquired = true;
      break;
    } catch (err: any) {
      lastCode = err?.code || undefined;
      const busy = lastCode === "EEXIST";
      // Keep the historic fail-fast for real errors (permission/disk), but let a
      // Windows delete-pending handle settle instead of aborting on the spot.
      if (!busy && !(process.platform === "win32" && TRANSIENT_WIN_CREATE_ERRORS.has(lastCode ?? ""))) {
        if (opts.bestEffort) return fn();
        throw new FileLockError(path, `cannot create lock ${lockPath}: ${err?.code || err?.message || err}`);
      }
      if (busy) {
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
      }
      if (attempt >= retries) break;
      // Wait with backoff, but never past the wall-clock budget: a held lock is
      // retried until the budget runs out, then the caller still gets an error.
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      syncSleep(Math.min(backoffDelayMs(retryDelayMs, attempt), remaining));
    }
  }

  if (!acquired) {
    if (opts.bestEffort) return fn();
    const waited = Date.now() - startedAt;
    const last = lastCode ? ` (last error: ${lastCode})` : "";
    throw new FileLockError(path, `lock busy after ${attempts} attempts in ${waited}ms${last}: ${lockPath}`);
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
