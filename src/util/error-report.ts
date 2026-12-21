// Lightweight error surfacing for non-fatal / best-effort code paths.
// A truly empty catch hides failures; this records the error and writes a
// concise stderr line (suppressed for expected ENOENT and via
// OUROBOROS_QUIET_ERRORS=1). Persistence-critical paths should THROW instead
// (see memory/storage.ts, coordination/file-lock.ts).
export interface ErrorReport {
  scope: string;
  message: string;
  code?: string;
  at: number;
}

const MAX_RECENT = 200;
const recent: ErrorReport[] = [];

function isExpectedMissing(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as any).code === "ENOENT";
}

export function reportError(scope: string, err: unknown, context?: Record<string, unknown>): void {
  // Missing optional files are normal; don't treat them as failures.
  if (isExpectedMissing(err)) return;
  const e = err as any;
  const message = String(e?.message ?? e);
  const code = typeof e?.code === "string" ? e.code : undefined;
  const rec: ErrorReport = { scope, message, ...(code ? { code } : {}), at: Date.now() };
  recent.push(rec);
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
  if (process.env.OUROBOROS_QUIET_ERRORS === "1") return;
  try {
    const ctx = context && Object.keys(context).length ? ` ${JSON.stringify(context)}` : "";
    process.stderr.write(`[ouroboros:error] ${scope}: ${message}${ctx}\n`);
  } catch { /* reporting must never throw */ }
}

/** Recent non-fatal error reports (for diagnostics/tests). */
export function recentErrorReports(limit = 20): ErrorReport[] {
  return recent.slice(-Math.max(0, limit));
}

export function clearErrorReports(): void {
  recent.length = 0;
}
