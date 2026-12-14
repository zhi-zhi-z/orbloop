// =============================================================================
// Group budget ledger — a tiny append-only JSONL under groups/<id>/ so every
// member instance shares the same rolling-hour turn/token budget. Per-process
// counters are not enough: four members each staying under their own cap can
// still burn 4× the group budget.
// =============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { groupsDir } from "./groups.js";
import { GROUP_ID_RE } from "./groups.js";

export interface GroupSpendRecord { at: number; sessionId: string; tokens: number }

const HOUR_MS = 60 * 60 * 1000;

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
    appendFileSync(path, JSON.stringify({ at: now, sessionId, tokens: Math.max(0, Math.floor(tokens)) }) + "\n", "utf-8");
  } catch { /* best-effort */ }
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
      } catch { /* skip malformed line */ }
    }
  } catch { /* unreadable ledger = zero spend */ }
  return { turns, tokens };
}
