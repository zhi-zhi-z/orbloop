import { reportError } from "../util/error-report.js";

// =============================================================================
// Group budget ledger — a tiny append-only JSONL under groups/<id>/ so every
// member instance shares the same rolling-hour turn/token budget. Per-process
// counters are not enough: four members each staying under their own cap can
// still burn 4× the group budget.
// =============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { groupsDir } from "./groups.js";
import { GROUP_ID_RE } from "./groups.js";
import { withFileLock } from "./file-lock.js";

interface GroupSpendRecord { at: number; sessionId: string; tokens: number }

const HOUR_MS = 60 * 60 * 1000;
/** Compact once the append-only ledger exceeds this size. */
const COMPACT_THRESHOLD_BYTES = 32 * 1024;

function ledgerPath(groupId: string): string | null {
  if (!GROUP_ID_RE.test(groupId)) return null;
  return join(groupsDir(), groupId, "autonomy-spend.jsonl");
}

/** Append one autonomous turn's spend. Best-effort; budget must never block a turn. */
export function recordGroupSpend(groupId: string, sessionId: string, tokens: number, now: number = Date.now()): void {
  const path = ledgerPath(groupId);
  if (!path) return;
  try {
    mkdirSync(join(groupsDir(), groupId), { recursive: true });
    withFileLock(path, () => {
      appendFileSync(path, JSON.stringify({ at: now, sessionId, tokens: Math.max(0, Math.floor(tokens)) }) + "\n", "utf-8");
    });
    if (statSync(path).size > COMPACT_THRESHOLD_BYTES) compactGroupLedger(groupId, now);
  } catch  (__ouroborosErr) { reportError("coordination.group-budget", __ouroborosErr);  /* best-effort */ }
}

/**
 * Drop records older than the rolling hour (and malformed lines) by rewriting
 * the ledger atomically. Called hourly and when the file grows past 32KB;
 * without this the append-only file grows forever.
 */
export function compactGroupLedger(groupId: string, now: number = Date.now()): { removed: number; kept: number } {
  const path = ledgerPath(groupId);
  if (!path || !existsSync(path)) return { removed: 0, kept: 0 };
  return withFileLock(path, () => {
    let lines: string[] = [];
    try { lines = readFileSync(path, "utf-8").split("\n").filter((l) => l.trim()); } catch { return { removed: 0, kept: 0 }; }
    const cutoff = now - HOUR_MS;
    const keep: GroupSpendRecord[] = [];
    for (const line of lines) {
      try {
        const r = JSON.parse(line) as GroupSpendRecord;
        if (Number.isFinite(r?.at) && r.at > cutoff) keep.push({ at: r.at, sessionId: String(r.sessionId ?? ""), tokens: Math.max(0, Number(r.tokens) || 0) });
      } catch  (__ouroborosErr) { reportError("coordination.group-budget", __ouroborosErr);  /* drop malformed */ }
    }
    const removed = lines.length - keep.length;
    if (removed > 0) {
      const body = keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : "");
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, body, "utf-8");
      renameSync(tmp, path);
    }
    return { removed, kept: keep.length };
  });
}

/** Rolling-hour group usage across all member instances. Malformed lines are skipped. */
export function groupSpendLastHour(groupId: string, now: number = Date.now()): { turns: number; tokens: number } {
  const path = ledgerPath(groupId);
  if (!path || !existsSync(path)) return { turns: 0, tokens: 0 };
  const cutoff = now - HOUR_MS;
  let turns = 0;
  let tokens = 0;
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as GroupSpendRecord;
        if (!Number.isFinite(r?.at) || r.at <= cutoff) continue;
        turns++;
        tokens += Math.max(0, Number(r.tokens) || 0);
      } catch  (__ouroborosErr) { reportError("coordination.group-budget", __ouroborosErr);  /* skip malformed line */ }
    }
  } catch  (__ouroborosErr) { reportError("coordination.group-budget", __ouroborosErr);  /* unreadable ledger = zero spend */ }
  return { turns, tokens };
}
