// Lightweight error surfacing for non-fatal / best-effort code paths.
// A truly empty catch hides failures; this records the error and writes a
// concise stderr line (suppressed for expected ENOENT and via
// OUROBOROS_QUIET_ERRORS=1). Persistence-critical paths should THROW instead
// (see memory/storage.ts, coordination/file-lock.ts).
//
// Repeating the same (scope, code, message, context) every turn is noise, not
// observability: identical reports are coalesced into one recent record with an
// `occurrences` counter and their stderr line is rate-limited (default 5 min;
// OUROBOROS_ERROR_DEDUPE_MS=0 disables, other values set milliseconds).
export interface ErrorReport {
  scope: string;
  message: string;
  code?: string;
  at: number;
  /** Number of identical reports coalesced into this record (>=1). */
  occurrences?: number;
  /** Timestamp of the most recent identical report. */
  lastAt?: number;
}

const MAX_RECENT = 200;
const DEFAULT_DEDUPE_MS = 5 * 60_000;
const recent: ErrorReport[] = [];
const byKey = new Map<string, ErrorReport>();
const reportKeys = new WeakMap<ErrorReport, string>();
const lastPrintedAt = new Map<string, number>();

function isExpectedMissing(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as any).code === "ENOENT";
}

function dedupeWindowMs(): number {
  const raw = process.env.OUROBOROS_ERROR_DEDUPE_MS;
  if (raw === undefined || raw === "") return DEFAULT_DEDUPE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DEDUPE_MS;
}

export function reportError(scope: string, err: unknown, context?: Record<string, unknown>): void {
  // Missing optional files are normal; don't treat them as failures.
  if (isExpectedMissing(err)) return;
  const e = err as any;
  const message = String(e?.message ?? e);
  const code = typeof e?.code === "string" ? e.code : undefined;
  let ctx = "";
  try {
    ctx = context && Object.keys(context).length ? ` ${JSON.stringify(context)}` : "";
  } catch {
    ctx = " [unserializable context]";
  }
  const now = Date.now();
  const key = `${scope}\u0000${code ?? ""}\u0000${message}\u0000${ctx}`;
  let rec = byKey.get(key);
  if (rec) {
    rec.occurrences = (rec.occurrences ?? 1) + 1;
    rec.lastAt = now;
  } else {
    rec = { scope, message, ...(code ? { code } : {}), at: now, occurrences: 1, lastAt: now };
    recent.push(rec);
    byKey.set(key, rec);
    reportKeys.set(rec, key);
    if (recent.length > MAX_RECENT) {
      const old = recent.shift();
      if (old) {
        const oldKey = reportKeys.get(old);
        if (oldKey) {
          byKey.delete(oldKey);
          lastPrintedAt.delete(oldKey);
          reportKeys.delete(old);
        }
      }
    }
  }
  if (process.env.OUROBOROS_QUIET_ERRORS === "1") return;
  const windowMs = dedupeWindowMs();
  const last = lastPrintedAt.get(key);
  if (windowMs > 0 && last !== undefined && now - last < windowMs) return;
  lastPrintedAt.set(key, now);
  try {
    const suffix = (rec.occurrences ?? 1) > 1 ? ` (x${rec.occurrences})` : "";
    process.stderr.write(`[ouroboros:error] ${scope}: ${message}${ctx}${suffix}\n`);
  } catch { /* reporting must never throw */ }
}

/** Recent non-fatal error reports (deduped; see occurrences/lastAt for repeats). */
export function recentErrorReports(limit = 20): ErrorReport[] {
  return recent.slice(-Math.max(0, limit));
}

export function clearErrorReports(): void {
  recent.length = 0;
  byKey.clear();
  lastPrintedAt.clear();
}
