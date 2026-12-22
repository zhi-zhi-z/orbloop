// Global (cross-session / cross-engine) daily USD bucket.
//
// The session meta.json retains sessionUsd + a mirrored dayUsd for the desktop
// budget dashboard, but enforcement reads/writes THIS file under dataHome so
// "maxDailyUsd" is one shared budget, not N × per-session budgets when the
// desktop runs several engines. Read-modify-write is serialized with the same
// cross-process file lock used by other coordination files.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataPath } from "../data-home.js";
import { localDayKey } from "./cost.js";
import { withFileLock } from "../coordination/file-lock.js";
import { reportError } from "../util/error-report.js";

export interface DailyCost {
  dayKey: string;
  dayUsd: number;
}

interface StoredDailyCost {
  dayKey: string;
  usd: number;
}

export function dailyCostPath(): string {
  return dataPath("cost", "daily-usd.json");
}

function readStored(path: string): StoredDailyCost | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<StoredDailyCost>;
  if (!raw || typeof raw.dayKey !== "string" || typeof raw.usd !== "number" || !Number.isFinite(raw.usd) || raw.usd < 0) {
    throw new Error(`invalid daily cost file: ${path}`);
  }
  return { dayKey: raw.dayKey, usd: raw.usd };
}

/** Current local-day total from the shared store (0 when missing or for a new day). */
export function readDailyCost(now: number = Date.now()): DailyCost {
  const key = localDayKey(now);
  const stored = readStored(dailyCostPath());
  if (!stored || stored.dayKey !== key) return { dayKey: key, dayUsd: 0 };
  return { dayKey: key, dayUsd: stored.usd };
}

/** Atomically add a spend delta to the shared local-day bucket (file-locked). */
export function addDailyCost(usd: number, now: number = Date.now()): DailyCost {
  const delta = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const path = dailyCostPath();
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, () => {
    const key = localDayKey(now);
    const stored = readStored(path);
    const base = stored && stored.dayKey === key ? stored.usd : 0;
    const next = base + delta;
    const tmp = join(dirname(path), `.daily-usd.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify({ dayKey: key, usd: next }), "utf-8");
      renameSync(tmp, path); // atomic replace for readers
    } catch (e) {
      try { renameSync(tmp, `${tmp}.failed`); } catch (cleanupErr) { reportError("runtime.daily-cost", cleanupErr); }
      throw e;
    }
    return { dayKey: key, dayUsd: next };
  }, { retries: 30, retryDelayMs: 25 });
}
