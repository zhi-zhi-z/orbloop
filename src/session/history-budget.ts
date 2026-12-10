// =============================================================================
// Cross-turn history budget — keeps the compressed summary alive.
//
// The old behaviour was a hard 40-row FIFO (`shift()`). A summary row is inserted
// at the FRONT of the history, so FIFO dropped it first — "compressed, then
// forgot". This module plans which rows to keep: pinned rows (summary / display /
// explicit pin) and a contiguous tail window are never dropped; remaining room is
// spent on conversation before tool noise.
// =============================================================================

/** Marker embedded in a compressed-summary system row. Shared with compressor. */
export const SUMMARY_TAG = "[CTX-SUM]";

/** Contiguous rows at the tail that are always kept (a tool result never gets
 *  separated from its call, and the currently-speaking turn is never cut). */
export const MIN_TAIL_ROWS = 12;

/** A row as the loop stores it (string content, tool-call-only assistant turns,
 *  and UI-only `display` rows all occur in the same array). */
export interface HistoryRow {
  role?: string;
  content?: unknown;
  toolCalls?: unknown[];
  /** UI-only row (e.g. a peer message): never sent to the model, but the panel
   *  still needs it. */
  display?: boolean;
  /** Explicit "never drop" pin. */
  pin?: boolean;
}

export interface HistoryPlan {
  /** Indexes into the original array to keep, ascending. */
  keep: number[];
  droppedTools: number;
  droppedOther: number;
  /** true when there was no summary row, or every summary row survived. */
  summaryPinned: boolean;
}

function isSummaryShape(row: HistoryRow | null | undefined): boolean {
  return !!row && row.role === "system" && typeof row.content === "string" && row.content.includes(SUMMARY_TAG);
}

/** A row the model must never lose: summary, UI-only display row, or explicit pin. */
export function isPinnedRow(row: HistoryRow | null | undefined): boolean {
  if (!row) return false;
  if (row.display === true || row.pin === true) return true;
  return isSummaryShape(row);
}

/** Tool noise = a tool result or an assistant turn that only carries tool calls. */
function isToolish(row: HistoryRow | undefined): boolean {
  if (!row) return false;
  if (row.role === "tool") return true;
  return row.role === "assistant" && Array.isArray(row.toolCalls) && row.toolCalls.length > 0;
}

/** Conversation rows take priority over tool noise when the budget is tight. */
function priority(row: HistoryRow | undefined): number {
  if (!row) return 1;
  if (isToolish(row)) return 1;
  if (row.role === "user") return 0;
  if (row.role === "assistant" && typeof row.content === "string" && row.content.trim()) return 0;
  return 1;
}

/**
 * Decide which rows survive a `budget`-row window.
 * The tail floor and pinned rows win over the budget (cutting the live turn is
 * worse than briefly exceeding it); everything else is filled newest-first,
 * conversation before tool noise.
 */
export function planHistoryKeep(rows: HistoryRow[], budget: number): HistoryPlan {
  const n = rows.length;
  const keep = new Set<number>();
  if (n === 0) {
    return { keep: [], droppedTools: 0, droppedOther: 0, summaryPinned: true };
  }

  if (n <= budget) {
    for (let i = 0; i < n; i++) keep.add(i);
    return { keep: [...keep], droppedTools: 0, droppedOther: 0, summaryPinned: true };
  }

  // Contiguous tail floor.
  const tail = Math.min(n, MIN_TAIL_ROWS);
  for (let i = n - tail; i < n; i++) keep.add(i);

  // Pinned rows (summary / display / explicit pin) are unconditional.
  for (let i = 0; i < n; i++) {
    if (isPinnedRow(rows[i])) keep.add(i);
  }

  // Fill the rest newest-first, conversation before tool noise.
  const candidates: number[] = [];
  for (let i = 0; i < n; i++) if (!keep.has(i)) candidates.push(i);
  candidates.sort((a, b) => {
    const pa = priority(rows[a]);
    const pb = priority(rows[b]);
    if (pa !== pb) return pa - pb;
    return b - a;
  });
  for (const i of candidates) {
    if (keep.size >= budget) break;
    keep.add(i);
  }

  let droppedTools = 0;
  let droppedOther = 0;
  for (let i = 0; i < n; i++) {
    if (keep.has(i)) continue;
    if (isToolish(rows[i])) droppedTools++;
    else droppedOther++;
  }

  const summaryIndexes: number[] = [];
  for (let i = 0; i < n; i++) if (isSummaryShape(rows[i])) summaryIndexes.push(i);
  const summaryPinned = summaryIndexes.length === 0 || summaryIndexes.every((i) => keep.has(i));

  return { keep: [...keep].sort((a, b) => a - b), droppedTools, droppedOther, summaryPinned };
}

/** Apply {@link planHistoryKeep}; returns the kept rows in their original order. */
export function trimHistory<T extends HistoryRow>(
  rows: T[],
  budget: number,
): { rows: T[]; plan: HistoryPlan } {
  const plan = planHistoryKeep(rows, budget);
  return { rows: plan.keep.map((i) => rows[i]), plan };
}

/**
 * Token-aware variant of {@link planHistoryKeep}. Rows are kept in the same
 * priority order (pinned → contiguous tail → newest conversation → oldest), but
 * the constraint is the estimated token cost instead of a row count. Pinned
 * rows and the tail floor are unconditional, so a single huge tail can exceed
 * the budget rather than cut the live turn.
 */
export function planHistoryKeepByTokens(
  rows: HistoryRow[],
  budgetTokens: number,
  cost: (row: HistoryRow) => number,
): HistoryPlan {
  const n = rows.length;
  if (n === 0) {
    return { keep: [], droppedTools: 0, droppedOther: 0, summaryPinned: true };
  }

  const totalTokens = rows.reduce((sum, row) => sum + Math.max(0, cost(row)), 0);
  if (totalTokens <= budgetTokens) {
    return { keep: rows.map((_, i) => i), droppedTools: 0, droppedOther: 0, summaryPinned: true };
  }

  const keep = new Set<number>();

  // Contiguous tail floor.
  const tail = Math.min(n, MIN_TAIL_ROWS);
  for (let i = n - tail; i < n; i++) keep.add(i);

  // Pinned rows (summary / display / explicit pin) are unconditional.
  for (let i = 0; i < n; i++) {
    if (isPinnedRow(rows[i])) keep.add(i);
  }

  let used = 0;
  for (const i of keep) used += Math.max(0, cost(rows[i]));

  // Fill the rest newest-first, conversation before tool noise.
  const candidates: number[] = [];
  for (let i = 0; i < n; i++) if (!keep.has(i)) candidates.push(i);
  candidates.sort((a, b) => {
    const pa = priority(rows[a]);
    const pb = priority(rows[b]);
    if (pa !== pb) return pa - pb;
    return b - a;
  });
  for (const i of candidates) {
    const c = Math.max(0, cost(rows[i]));
    if (used + c > budgetTokens) continue;
    keep.add(i);
    used += c;
  }

  let droppedTools = 0;
  let droppedOther = 0;
  for (let i = 0; i < n; i++) {
    if (keep.has(i)) continue;
    if (isToolish(rows[i])) droppedTools++;
    else droppedOther++;
  }

  const summaryIndexes: number[] = [];
  for (let i = 0; i < n; i++) if (isSummaryShape(rows[i])) summaryIndexes.push(i);
  const summaryPinned = summaryIndexes.length === 0 || summaryIndexes.every((i) => keep.has(i));

  return { keep: [...keep].sort((a, b) => a - b), droppedTools, droppedOther, summaryPinned };
}

/** Apply {@link planHistoryKeepByTokens}; returns kept rows in original order. */
export function trimHistoryByTokens<T extends HistoryRow>(
  rows: T[],
  budgetTokens: number,
  cost: (row: HistoryRow) => number,
): { rows: T[]; plan: HistoryPlan } {
  const plan = planHistoryKeepByTokens(rows, budgetTokens, cost);
  return { rows: plan.keep.map((i) => rows[i]), plan };
}

/**
 * Restore-time discipline: when several summary rows exist (a replayed
 * transcript is a ledger and is not rewritten), keep only the newest one so the
 * context cannot grow a "summary of summaries" chain.
 */
export function keepLatestSummaryRow<T extends HistoryRow>(rows: T[]): T[] {
  const summaryIndexes: number[] = [];
  for (let i = 0; i < rows.length; i++) if (isSummaryShape(rows[i])) summaryIndexes.push(i);
  if (summaryIndexes.length <= 1) return rows;
  const latest = summaryIndexes[summaryIndexes.length - 1];
  return rows.filter((r, i) => !summaryIndexes.includes(i) || i === latest);
}
