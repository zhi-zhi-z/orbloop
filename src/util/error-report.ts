// Lightweight error surfacing for non-fatal / best-effort code paths.
// A truly empty catch hides failures; this records the error and writes a
// concise stderr line (suppressed for expected ENOENT, for reports explicitly
// marked `expected: true`, and via ORBLOOP_QUIET_ERRORS=1). Persistence-critical
// paths should THROW instead (see memory/storage.ts, coordination/file-lock.ts).
//
// Repeating the same (scope, code, message, context) every turn is noise, not
// observability: identical reports are coalesced into one recent record with an
// `occurrences` counter and their stderr line is rate-limited (default 5 min;
// ORBLOOP_ERROR_DEDUPE_MS=0 disables, other values set milliseconds).
//
// The line is a system line (tui/system-line.ts), so it reads
//
//     "  ✕ [orbloop:error] scope: message {context}"
//
// i.e. two spaces, the severity glyph, then the tag. The tag is kept verbatim
// for feedback bundles and greps, but it no longer starts the line: a match
// anchored with `^\[orbloop:error\]` (the old format) finds nothing. Match the
// tag anywhere (`\[orbloop:error\]`), as the feedback collector does.

import { systemLine } from "../tui/system-line.js";
import { reclaimProgressLine, releaseProgressLine } from "../tui/progress-line.js";
export interface ErrorReport {
  scope: string;
  message: string;
  code?: string;
  at: number;
  /** Number of identical reports coalesced into this record (>=1). */
  occurrences?: number;
  /** Timestamp of the most recent identical report. */
  lastAt?: number;
  /** Reported with `expected: true` — recorded for diagnostics, never printed. */
  expected?: boolean;
}

/**
 * Third argument of reportError(). `expected` is a reserved flag; every other
 * key is ordinary structured context printed with the report.
 *
 * Use `expected: true` when a failure is a normal part of probing the machine
 * (e.g. a registry key that only exists when a program is installed) instead of
 * writing an empty catch: the intent stays visible at the call site, and the
 * implicit ENOENT rule below cannot classify every expected failure — a
 * non-zero child exit from execFileSync carries `status`, not `code`.
 */
export interface ErrorReportOptions {
  expected?: boolean;
  [context: string]: unknown;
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
  const raw = process.env.ORBLOOP_ERROR_DEDUPE_MS;
  if (raw === undefined || raw === "") return DEFAULT_DEDUPE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DEDUPE_MS;
}

/**
 * Diagnostic code for a report. execFileSync never sets `code` when the child
 * exits non-zero (only `status` / `signal`), so a code-only filter such as the
 * ENOENT rule above cannot see those failures; synthesise `EXIT_<status>` so
 * grouping, dedupe and recent-report diagnostics keep a stable key.
 */
function errorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; status?: unknown } | null;
  if (typeof e?.code === "string") return e.code;
  if (typeof e?.status === "number") return `EXIT_${e.status}`;
  return undefined;
}

export function reportError(scope: string, err: unknown, options?: ErrorReportOptions): void {
  // Missing optional files are normal; don't treat them as failures.
  if (isExpectedMissing(err)) return;
  const { expected, ...context } = options ?? {};
  const e = err as any;
  const message = String(e?.message ?? e);
  const code = errorCode(e);
  let ctx = "";
  try {
    ctx = Object.keys(context).length ? ` ${JSON.stringify(context)}` : "";
  } catch {
    ctx = " [unserializable context]";
  }
  const now = Date.now();
  const key = `${scope}\u0000${expected === true ? "expected\u0000" : ""}${code ?? ""}\u0000${message}\u0000${ctx}`;
  let rec = byKey.get(key);
  if (rec) {
    rec.occurrences = (rec.occurrences ?? 1) + 1;
    rec.lastAt = now;
  } else {
    rec = { scope, message, ...(code ? { code } : {}), at: now, occurrences: 1, lastAt: now, ...(expected === true ? { expected: true } : {}) };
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
  // Expected failures stay in the in-memory report (diagnostics) but never
  // reach stderr: that is the whole point of marking them.
  if (expected === true) return;
  if (process.env.ORBLOOP_QUIET_ERRORS === "1") return;
  const windowMs = dedupeWindowMs();
  const last = lastPrintedAt.get(key);
  if (windowMs > 0 && last !== undefined && now - last < windowMs) return;
  lastPrintedAt.set(key, now);
  try {
    const suffix = (rec.occurrences ?? 1) > 1 ? ` (x${rec.occurrences})` : "";
    // Third visual layer (src/tui/system-line.ts): the error gets the severity
    // glyph + red of a system line, one blank line in front of it (unless system
    // output is already running) and one behind it — an error must never sit
    // inside the user's line or the model's reply. The `[orbloop:error]` tag
    // stays first inside the text: it is what feedback bundles and greps match.
    const line = systemLine(`[orbloop:error] ${scope}: ${message}${ctx}${suffix}`, "error");
    // A tool batch may be animating the progress line while this fires
    // (src/tui/progress-line.ts). stderr is not one of that line's writers, so
    // without this handshake the report is painted over by the next frame — or
    // the report lands on top of a half-drawn frame. Take the line, write, and
    // give it back: the report ends on a line boundary.
    releaseProgressLine();
    try { process.stderr.write(`${line}\n\n`); } finally { reclaimProgressLine(); }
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
