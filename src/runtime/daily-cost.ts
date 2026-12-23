// Global (cross-session / cross-engine) daily USD bucket.
//
// The session meta.json retains sessionUsd + a mirrored dayUsd for the desktop
// budget dashboard, but enforcement reads/writes THIS file under dataHome so
// "maxDailyUsd" is one shared budget, not N × per-session budgets when the
// desktop runs several engines. Read-modify-write is serialized with the same
// cross-process file lock used by other coordination files.
//
// Corruption policy (v1.24.1):
//   - a bad primary is quarantined (never silently overwritten/deleted);
//   - a valid .bak is preferred, otherwise the caller-provided local seed;
//   - if a daily cap is configured, recovery seeds AT LEAST the cap, so a
//     corrupt/unreadable bucket fails CLOSED for the rest of the day instead
//     of silently resetting to 0 and multiplying the budget by engine count;
//   - the repaired file is written atomically (temp + fsync + rename) and
//     mirrored to .bak for the next recovery;
//   - every add also carries the caller's local prior total as `seedUsd`, so a
//     transient lock/IO failure is reconciled on the next successful add
//     instead of permanently under-counting the global bucket.
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataPath } from "../data-home.js";
import { localDayKey } from "./cost.js";
import { withFileLock } from "../coordination/file-lock.js";
import { reportError } from "../util/error-report.js";

export interface DailyCost {
  dayKey: string;
  dayUsd: number;
  /** Set when a corrupt store was quarantined and rebuilt. */
  recoveredFromCorrupt?: boolean;
  quarantinePath?: string | null;
  recoverySource?: "backup" | "seed";
  degraded?: boolean;
}

export interface DailyCostRecoveryOptions {
  /** Configured daily cap (>0). On corruption recovery seeds at least this value
   *  so the day fails closed; the normal limit check then blocks further spend. */
  maxDailyUsd?: number;
  /** Caller's local prior day total (same-day). Used to reconcile spend whose
   *  earlier global write failed, and to seed recovery when no backup exists. */
  seedUsd?: number;
}

interface StoredDailyCost {
  dayKey: string;
  usd: number;
}

export class DailyCostCorruptionError extends Error {
  readonly code = "DAILY_COST_CORRUPT";
  constructor(readonly path: string, message: string) {
    super(message);
    this.name = "DailyCostCorruptionError";
  }
}

function isCorruption(e: unknown): e is DailyCostCorruptionError {
  return e instanceof DailyCostCorruptionError;
}

export function dailyCostPath(): string {
  return dataPath("cost", "daily-usd.json");
}

function backupPath(path: string): string {
  return `${path}.bak`;
}

function readStored(path: string): StoredDailyCost | null {
  if (!existsSync(path)) return null;
  // Read errors (EACCES/EISDIR/…) are IO failures, not corruption: propagate
  // them without quarantining or treating the day as authoritative. Only the
  // parse/shape validation below maps to DailyCostCorruptionError.
  const text = readFileSync(path, "utf-8");
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e) {
    throw new DailyCostCorruptionError(path, `invalid daily cost JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = raw as Partial<StoredDailyCost> | null;
  if (!r || typeof r !== "object" || typeof r.dayKey !== "string" || typeof r.usd !== "number" || !Number.isFinite(r.usd) || r.usd < 0) {
    throw new DailyCostCorruptionError(path, `invalid daily cost file: ${path}`);
  }
  return { dayKey: r.dayKey, usd: r.usd };
}

function fsyncFile(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r+");
    fsyncSync(fd);
  } catch (e) {
    // Some Windows filesystems / restricted temp dirs reject fsync with EPERM or
    // EINVAL. The atomic rename remains in force; treat durability sync as
    // best-effort on those environments instead of failing every spend.
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EINVAL" && code !== "EACCES") throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeStored(path: string, stored: StoredDailyCost): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload = JSON.stringify(stored);
  const tmp = join(dirname(path), `.daily-usd.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmp, payload, { encoding: "utf-8", mode: 0o600 });
    fsyncFile(tmp);
    renameSync(tmp, path); // atomic replace for readers
  } catch (e) {
    try { unlinkSync(tmp); } catch (cleanupErr) { reportError("runtime.daily-cost", cleanupErr); }
    throw e;
  }
  // Keep the same value in .bak. Best-effort: the primary write already landed,
  // so a backup failure must not fail the spend or lose the primary.
  const btmp = join(dirname(path), `.daily-usd.bak.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(btmp, payload, { encoding: "utf-8", mode: 0o600 });
    fsyncFile(btmp);
    renameSync(btmp, backupPath(path));
  } catch (e) {
    try { unlinkSync(btmp); } catch (cleanupErr) { reportError("runtime.daily-cost", cleanupErr); }
    reportError("runtime.daily-cost", e, { backup: backupPath(path) });
  }
}

/** Preserve a corrupt primary for forensics; returns the quarantine path. */
function quarantine(path: string): string | null {
  if (!existsSync(path)) return null;
  const q = `${path}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(path, q);
    return q;
  } catch (renameErr) {
    try {
      copyFileSync(path, q);
      unlinkSync(path);
      return q;
    } catch (copyErr) {
      reportError("runtime.daily-cost", copyErr, { path, attemptedQuarantine: q });
      throw renameErr;
    }
  }
}

function tryReadBackup(path: string): StoredDailyCost | null {
  const bp = backupPath(path);
  if (!existsSync(bp)) return null;
  try {
    return readStored(bp);
  } catch (e) {
    // A corrupt backup cannot help recovery; leave it for forensics/next write.
    reportError("runtime.daily-cost", e, { backup: bp });
    return null;
  }
}

interface LoadedDaily {
  stored: StoredDailyCost | null;
  recovered?: { quarantinePath: string | null; source: "backup" | "seed" };
}

/** Read under the file lock, quarantining + rebuilding a corrupt primary.
 *  Must be called while holding `withFileLock(path)`. */
function loadLocked(path: string, key: string, now: number, opts: DailyCostRecoveryOptions): LoadedDaily {
  try {
    return { stored: readStored(path) };
  } catch (e) {
    if (!isCorruption(e)) throw e;
  }
  const q = quarantine(path);
  const backup = tryReadBackup(path);
  let base = 0;
  let source: "backup" | "seed" = "seed";
  if (backup) {
    source = "backup";
    base = backup.dayKey === key ? backup.usd : 0;
  }
  const seed = Number.isFinite(opts.seedUsd) && (opts.seedUsd as number) > 0 ? (opts.seedUsd as number) : 0;
  base = Math.max(base, seed);
  const cap = Number.isFinite(opts.maxDailyUsd) && (opts.maxDailyUsd as number) > 0 ? (opts.maxDailyUsd as number) : 0;
  // Without a usable chain of custody for today's spend, a configured cap must
  // fail closed. Treat the bucket as at least the cap; the normal costLimitReason
  // (dayUsd >= maxDailyUsd) then blocks new calls for the rest of the day.
  if (cap > 0) base = Math.max(base, cap);
  const stored: StoredDailyCost = { dayKey: key, usd: base };
  writeStored(path, stored);
  return { stored, recovered: { quarantinePath: q, source } };
}

function toPublic(key: string, value: number, recovered?: LoadedDaily["recovered"]): DailyCost {
  const out: DailyCost = { dayKey: key, dayUsd: value };
  if (recovered) {
    out.recoveredFromCorrupt = true;
    out.quarantinePath = recovered.quarantinePath;
    out.recoverySource = recovered.source;
    out.degraded = true;
  }
  return out;
}

/** Strict read: throws DailyCostCorruptionError on a bad file (diagnostics/tests). */
export function readDailyCost(now: number = Date.now()): DailyCost {
  const key = localDayKey(now);
  const stored = readStored(dailyCostPath());
  if (!stored || stored.dayKey !== key) return { dayKey: key, dayUsd: 0 };
  return { dayKey: key, dayUsd: stored.usd };
}

/** Read for budget enforcement, repairing a corrupt store under the lock. */
export function readDailyCostRecovering(now: number = Date.now(), opts: DailyCostRecoveryOptions = {}): DailyCost {
  const path = dailyCostPath();
  const key = localDayKey(now);
  try {
    const stored = readStored(path);
    if (!stored || stored.dayKey !== key) return { dayKey: key, dayUsd: 0 };
    return { dayKey: key, dayUsd: stored.usd };
  } catch (e) {
    if (!isCorruption(e)) throw e;
  }
  return withFileLock(path, () => {
    // Re-read under the lock: another engine may have repaired it meanwhile.
    try {
      const stored = readStored(path);
      if (!stored) return { dayKey: key, dayUsd: 0 };
      if (stored.dayKey !== key) return { dayKey: key, dayUsd: 0 };
      return { dayKey: key, dayUsd: stored.usd };
    } catch (e) {
      if (!isCorruption(e)) throw e;
    }
    const loaded = loadLocked(path, key, now, opts);
    // loadLocked's recovery branch always returns a same-day stored record.
    return toPublic(key, loaded.stored!.usd, loaded.recovered);
  }, { retries: 30, retryDelayMs: 25 });
}

/** Atomically add a spend delta to the shared local-day bucket (file-locked).
 *  `seedUsd` is the caller's local prior total: taking max(stored, seed) lets a
 *  previously failed global write be reconciled on the next successful add. */
export function addDailyCost(usd: number, now: number = Date.now(), opts: DailyCostRecoveryOptions = {}): DailyCost {
  const delta = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const path = dailyCostPath();
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, () => {
    const key = localDayKey(now);
    const loaded = loadLocked(path, key, now, opts);
    let base = loaded.stored && loaded.stored.dayKey === key ? loaded.stored.usd : 0;
    const seed = Number.isFinite(opts.seedUsd) && (opts.seedUsd as number) > 0 ? (opts.seedUsd as number) : 0;
    if (seed > base) base = seed;
    const next = base + delta;
    writeStored(path, { dayKey: key, usd: next });
    return toPublic(key, next, loaded.recovered);
  }, { retries: 30, retryDelayMs: 25 });
}
