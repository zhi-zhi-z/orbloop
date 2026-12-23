// =============================================================================
// File diff — bounded, memory-only pre-image baselines + unified diffs.
//
// Lets the desktop review write/edit/rm changes in non-git folders:
//   1. captureFileBefore(sessionId, path, opts?) — snapshot the bounded text
//      pre-image (or the fact that the path was absent) before a tool mutates it.
//   2. fileDiffSince(sessionId, path, opts?) — compare that baseline with the
//      file on disk now and return a unified diff.
//
// Contract notes:
//  - Pure Node/TS, synchronous, no dependencies, no disk persistence.
//  - Session-scoped. The FIRST capture for a (session, absolute path) wins until
//    clearFileBaselines(); later captures are no-ops and return true. The
//    baseline therefore stays "before this session first touched the file".
//  - Memory is bounded: per-file read cap (256 KiB default), per-session entry
//    cap (256), and a global accounted-byte cap (8 MiB). Oldest captures are
//    evicted FIFO when a cap is hit; a capture that cannot fit is refused
//    (captureFileBefore returns false). `maxFiles` is per session, while
//    `maxTotalBytes` is shared by all sessions and includes key overhead.
//  - Text is normalized to LF (CRLF and lone CR become LF) before snapshotting
//    and diffing. A file containing a NUL byte, a file over maxBytes, or an
//    unreadable/non-regular path is recorded as an *unavailable* baseline:
//    existence is known but no text diff is produced (ok:false + error;
//    truncated:true when content was capped). A capture that cannot be stored
//    because of quota returns false and records nothing.
//  - Nothing here throws for missing/unreadable/binary/large files or bad
//    arguments. fileDiffSince(): ok:true means a usable answer was produced
//    (changed, unchanged, header-only existence change, or no baseline);
//    ok:false means the text diff is unavailable (binary/large/unreadable
//    baseline or current file).
// =============================================================================
import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export interface CaptureOptions {
  /** Max bytes read from one file. Default 256 KiB; larger files are unavailable. */
  maxBytes?: number;
  /** Max baseline entries kept per session. Default 256; 0 refuses all captures. */
  maxFiles?: number;
  /** Max accounted bytes kept across all sessions. Default 8 MiB. */
  maxTotalBytes?: number;
  /** Max bytes for a generated unified diff. Default 200 KiB. */
  maxDiffBytes?: number;
}

export interface FileDiffResult {
  ok: boolean;
  /** Absolute resolved path. */
  path: string;
  /** true iff a baseline snapshot exists for this session/path. */
  baseline: boolean;
  /** Whether the path existed when the baseline was captured. */
  existed: boolean;
  /** LF-normalized baseline text; undefined when absent or unavailable. */
  before?: string;
  /** LF-normalized current text; undefined when missing/unreadable. */
  after?: string;
  /** Unified diff; "" when no baseline, unchanged, or unavailable. */
  diff: string;
  /** Diff or content was capped. */
  truncated?: boolean;
  error?: string;
  /** Raw byte size at capture time (0 when absent). */
  beforeBytes?: number;
  /** Raw byte size of the current file (0 when missing). */
  afterBytes?: number;
  unchanged?: boolean;
}

export interface UnifiedDiffOptions {
  /** Output cap in UTF-8 bytes. Default 200 KiB. */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_FILES = 256;
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 200 * 1024;

const CONTEXT_LINES = 3;
const ENTRY_OVERHEAD_BYTES = 64;
const MAX_LCS_CELLS = 1_000_000;

// ---- in-memory baseline store (module-level, bounded) ----------------------

type UnavailableReason = "binary" | "too-large" | "unreadable";

interface Baseline {
  sessionId: string;
  path: string;
  existed: boolean;
  kind: "absent" | "text" | "unavailable";
  text?: string;
  reason?: UnavailableReason;
  detail?: string;
  limit?: number;
  bytes?: number;
  cost: number;
  fifoKey: number;
}

const sessions = new Map<string, Map<string, Baseline>>();
const fifo = new Map<number, Baseline>();
let totalCost = 0;
let nextFifoKey = 0;

function removeBaseline(b: Baseline): void {
  const map = sessions.get(b.sessionId);
  if (map && map.get(b.path) === b) {
    map.delete(b.path);
    if (map.size === 0) sessions.delete(b.sessionId);
  }
  if (fifo.get(b.fifoKey) === b) {
    fifo.delete(b.fifoKey);
    totalCost -= b.cost;
  }
}

/** Clear baselines for one session, or every session when called without an id. */
export function clearFileBaselines(sessionId?: string): void {
  if (typeof sessionId === "string") {
    const map = sessions.get(sessionId);
    if (!map) return;
    for (const b of [...map.values()]) removeBaseline(b);
    sessions.delete(sessionId);
    return;
  }
  if (sessionId !== undefined) return;
  sessions.clear();
  fifo.clear();
  totalCost = 0;
}

// ---- bounded file reads ----------------------------------------------------

type FileRead =
  | { kind: "missing" }
  | { kind: "text"; text: string; bytes: number }
  | { kind: "binary"; bytes: number }
  | { kind: "too-large"; bytes: number }
  | { kind: "unreadable"; error: string; bytes?: number };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Read at most `maxBytes + 1` bytes from a regular file. Oversized files are
 * rejected from stat before any content is read, and the bounded read catches
 * files that grow after the stat. Never throws.
 */
function readTextBounded(absPath: string, maxBytes: number): FileRead {
  let st: Stats;
  try {
    st = statSync(absPath);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EISDIR") return { kind: "unreadable", error: "not a regular file" };
    return { kind: "unreadable", error: errorText(err) };
  }
  if (!st.isFile()) return { kind: "unreadable", error: "not a regular file", bytes: st.size };
  if (st.size > maxBytes) return { kind: "too-large", bytes: st.size };

  let fd: number | undefined;
  try {
    fd = openSync(absPath, "r");
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(64 * 1024, maxBytes + 1)));
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const want = Math.min(chunk.length, maxBytes + 1 - total);
      if (want <= 0) break;
      const n = readSync(fd, chunk, 0, want, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) return { kind: "too-large", bytes: Math.max(total, st.size) };
    const raw = Buffer.concat(chunks, total);
    if (raw.includes(0)) return { kind: "binary", bytes: raw.length };
    return { kind: "text", text: normalizeText(raw.toString("utf8")), bytes: raw.length };
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EISDIR") return { kind: "unreadable", error: "not a regular file", bytes: st.size };
    return { kind: "unreadable", error: errorText(err), bytes: st.size };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        void closeErr; // best-effort close; the read result is already decided
      }
    }
  }
}

// ---- options / path helpers ------------------------------------------------

function limit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

function resolveOpts(opts?: CaptureOptions): Required<CaptureOptions> {
  return {
    maxBytes: limit(opts?.maxBytes, DEFAULT_MAX_BYTES),
    maxFiles: limit(opts?.maxFiles, DEFAULT_MAX_FILES),
    maxTotalBytes: limit(opts?.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES),
    maxDiffBytes: limit(opts?.maxDiffBytes, DEFAULT_MAX_DIFF_BYTES),
  };
}

function resolveInputPath(inputPath: unknown): string | null {
  if (typeof inputPath !== "string" || inputPath.length === 0) return null;
  try {
    return resolve(inputPath);
  } catch {
    return null;
  }
}

/** Diff header label: cwd-relative when inside cwd, else basename (never the full home path). */
function displayLabel(inputPath: string, absPath: string): string {
  const rel = relative(process.cwd(), absPath);
  if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return rel.split(sep).join("/");
  }
  if (!isAbsolute(inputPath)) {
    const normalized = inputPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (normalized) return normalized;
  }
  return basename(absPath);
}

// ---- unified diff ----------------------------------------------------------

type OpType = "=" | "-" | "+";

interface DiffOp {
  type: OpType;
  line: string;
}

/** Split LF-normalized text into line tokens that keep their trailing newline. */
function lineTokens(text: string): string[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const trailingNewline = text.endsWith("\n");
  if (trailingNewline) parts.pop();
  return parts.map((line, i) => (i < parts.length - 1 || trailingNewline ? `${line}\n` : line));
}

function lcsDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: "+" as const, line }));
  if (m === 0) return a.map((line) => ({ type: "-" as const, line }));
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i * width + j] = dp[(i - 1) * width + (j - 1)] + 1;
      } else {
        const up = dp[(i - 1) * width + j];
        const left = dp[i * width + (j - 1)];
        dp[i * width + j] = up >= left ? up : left;
      }
    }
  }
  const rev: DiffOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      rev.push({ type: "=", line: a[i - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * width + (j - 1)] >= dp[(i - 1) * width + j])) {
      rev.push({ type: "+", line: b[j - 1] });
      j--;
    } else {
      rev.push({ type: "-", line: a[i - 1] });
      i--;
    }
  }
  rev.reverse();
  return rev;
}

/**
 * Line-level diff. Common prefix/suffix are trimmed; the differing middle uses
 * an LCS DP when small enough, otherwise a deterministic delete-all/add-all
 * block (valid unified diff, not necessarily minimal). Memory stays bounded.
 */
function diffTokens(oldLines: string[], newLines: string[]): DiffOp[] {
  let start = 0;
  const shared = Math.min(oldLines.length, newLines.length);
  while (start < shared && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: "=", line: oldLines[i] });
  const oldMid = oldLines.slice(start, oldEnd);
  const newMid = newLines.slice(start, newEnd);
  if (oldMid.length === 0 || newMid.length === 0) {
    for (const line of oldMid) ops.push({ type: "-", line });
    for (const line of newMid) ops.push({ type: "+", line });
  } else if (oldMid.length * newMid.length <= MAX_LCS_CELLS) {
    for (const op of lcsDiff(oldMid, newMid)) ops.push(op);
  } else {
    for (const line of oldMid) ops.push({ type: "-", line });
    for (const line of newMid) ops.push({ type: "+", line });
  }
  for (let i = oldEnd; i < oldLines.length; i++) ops.push({ type: "=", line: oldLines[i] });
  return ops;
}

/** Group ops into hunks with 3 context lines; changes <= 6 equal lines apart merge. */
function renderHunks(ops: DiffOp[]): string[] {
  const changes: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "=") changes.push(i);
  }
  if (changes.length === 0) return [];

  const hunks: Array<[number, number]> = [];
  let hStart = Math.max(0, changes[0] - CONTEXT_LINES);
  let hEnd = Math.min(ops.length, changes[0] + CONTEXT_LINES + 1);
  for (let k = 1; k < changes.length; k++) {
    const c = changes[k];
    const nextStart = Math.max(0, c - CONTEXT_LINES);
    const nextEnd = Math.min(ops.length, c + CONTEXT_LINES + 1);
    if (nextStart <= hEnd) {
      if (nextEnd > hEnd) hEnd = nextEnd;
    } else {
      hunks.push([hStart, hEnd]);
      hStart = nextStart;
      hEnd = nextEnd;
    }
  }
  hunks.push([hStart, hEnd]);

  const out: string[] = [];
  for (const [start, end] of hunks) {
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < start; i++) {
      if (ops[i].type !== "+") oldLine++;
      if (ops[i].type !== "-") newLine++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = start; i < end; i++) {
      const op = ops[i];
      if (op.type !== "+") oldCount++;
      if (op.type !== "-") newCount++;
      const prefix = op.type === "=" ? " " : op.type;
      if (op.line.endsWith("\n")) {
        body.push(prefix + op.line.slice(0, -1));
      } else {
        body.push(prefix + op.line);
        body.push("\\ No newline at end of file");
      }
    }
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine;
    const newStart = newCount === 0 ? newLine - 1 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out;
}

function headerLabel(label: string | undefined): string {
  const raw = typeof label === "string" ? label : "";
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .replace(/^\.?\/+/, "");
  return cleaned || "file";
}

function sliceUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, Math.min(maxBytes, buf.length));
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function capDiff(full: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const marker = "... [diff truncated]\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes < markerBytes) return sliceUtf8(full, maxBytes);
  let prefix = sliceUtf8(full, maxBytes - markerBytes);
  if (prefix.length > 0 && !prefix.endsWith("\n")) {
    const lastNl = prefix.lastIndexOf("\n");
    if (lastNl >= 0) prefix = prefix.slice(0, lastNl + 1);
  }
  return prefix + marker;
}

/**
 * Pure line-based unified diff with 3 context lines. null/undefined = absent
 * (creation/deletion diffs use /dev/null). Output is capped (default 200 KiB)
 * and marked truncated; CRLF/lone CR are normalized to LF first.
 */
export function unifiedDiff(
  before: string | null | undefined,
  after: string | null | undefined,
  label?: string,
  options?: UnifiedDiffOptions,
): { diff: string; truncated: boolean } {
  const beforePresent = typeof before === "string";
  const afterPresent = typeof after === "string";
  if (!beforePresent && !afterPresent) return { diff: "", truncated: false };
  const oldText = beforePresent ? normalizeText(before) : "";
  const newText = afterPresent ? normalizeText(after) : "";
  if (beforePresent && afterPresent && oldText === newText) return { diff: "", truncated: false };

  const oldLines = beforePresent ? lineTokens(oldText) : [];
  const newLines = afterPresent ? lineTokens(newText) : [];
  const ops: DiffOp[] = !beforePresent
    ? newLines.map((line) => ({ type: "+" as const, line }))
    : !afterPresent
      ? oldLines.map((line) => ({ type: "-" as const, line }))
      : diffTokens(oldLines, newLines);

  const name = headerLabel(label);
  const lines: string[] = [
    `--- ${beforePresent ? `a/${name}` : "/dev/null"}`,
    `+++ ${afterPresent ? `b/${name}` : "/dev/null"}`,
    ...renderHunks(ops),
  ];
  const full = lines.join("\n") + "\n";
  const maxBytes = limit(options?.maxBytes, DEFAULT_MAX_DIFF_BYTES);
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return { diff: full, truncated: false };
  return { diff: capDiff(full, maxBytes), truncated: true };
}

// ---- capture / diff against the store --------------------------------------

/**
 * Record the pre-image of `path` for `sessionId`. First capture wins until
 * clearFileBaselines(); a later call returns true and leaves the baseline as-is.
 * Returns false only for invalid arguments or when the entry cannot fit the
 * memory caps. Never throws.
 */
export function captureFileBefore(sessionId: string, path: string, opts?: CaptureOptions): boolean {
  try {
    const abs = resolveInputPath(path);
    if (typeof sessionId !== "string" || sessionId.length === 0 || abs === null) return false;
    if (sessions.get(sessionId)?.has(abs)) return true;

    const lim = resolveOpts(opts);
    if (lim.maxFiles < 1) return false;
    const read = readTextBounded(abs, lim.maxBytes);

    let entry: Omit<Baseline, "cost" | "fifoKey">;
    switch (read.kind) {
      case "missing":
        entry = { sessionId, path: abs, existed: false, kind: "absent", bytes: 0 };
        break;
      case "text":
        entry = { sessionId, path: abs, existed: true, kind: "text", text: read.text, bytes: read.bytes };
        break;
      case "binary":
        entry = { sessionId, path: abs, existed: true, kind: "unavailable", reason: "binary", bytes: read.bytes };
        break;
      case "too-large":
        entry = { sessionId, path: abs, existed: true, kind: "unavailable", reason: "too-large", bytes: read.bytes, limit: lim.maxBytes };
        break;
      case "unreadable":
        entry = { sessionId, path: abs, existed: true, kind: "unavailable", reason: "unreadable", detail: read.error, bytes: read.bytes };
        break;
    }

    const cost = Buffer.byteLength(entry.text ?? "", "utf8") + Buffer.byteLength(abs, "utf8") + Buffer.byteLength(sessionId, "utf8") + ENTRY_OVERHEAD_BYTES;
    if (cost > lim.maxTotalBytes) return false;

    // Per-session FIFO: drop this session's oldest entries until the new one fits.
    for (;;) {
      const map = sessions.get(sessionId);
      if (!map || map.size < lim.maxFiles) break;
      const oldest = map.values().next().value;
      if (!oldest) break;
      removeBaseline(oldest);
    }
    // Global FIFO: make room in the shared byte budget by evicting oldest captures.
    while (totalCost + cost > lim.maxTotalBytes) {
      const oldest = fifo.values().next().value;
      if (!oldest) break;
      removeBaseline(oldest);
    }
    if (totalCost + cost > lim.maxTotalBytes) return false;

    const stored: Baseline = { ...entry, cost, fifoKey: nextFifoKey++ };
    let map = sessions.get(sessionId);
    if (!map) {
      map = new Map<string, Baseline>();
      sessions.set(sessionId, map);
    }
    map.set(abs, stored);
    fifo.set(stored.fifoKey, stored);
    totalCost += cost;
    return true;
  } catch {
    return false; // capture must never throw
  }
}

function currentReadError(read: FileRead, maxBytes: number): { error: string; truncated: boolean } | null {
  switch (read.kind) {
    case "binary":
      return { error: `current file is binary (contains NUL); text diff unavailable (${read.bytes} bytes)`, truncated: true };
    case "too-large":
      return { error: `current file is too large for text diff (${read.bytes} bytes > ${maxBytes} byte limit)`, truncated: true };
    case "unreadable":
      return { error: `current file is unreadable: ${read.error}`, truncated: false };
    default:
      return null;
  }
}

function baselineReadError(b: Baseline): { error: string; truncated: boolean } {
  if (b.reason === "binary") {
    return { error: `baseline unavailable: file was binary when captured (${b.bytes ?? 0} bytes)`, truncated: true };
  }
  if (b.reason === "too-large") {
    return {
      error: `baseline unavailable: file was too large when captured (${b.bytes ?? 0} bytes > ${b.limit ?? DEFAULT_MAX_BYTES} byte limit)`,
      truncated: true,
    };
  }
  return {
    error: `baseline unavailable: file could not be read when captured${b.detail ? ` (${b.detail})` : ""}`,
    truncated: false,
  };
}

/**
 * Compare the captured baseline for (sessionId, absolute path) with the file on
 * disk now. Never throws. No baseline -> ok:true, baseline:false, error:"no
 * baseline", diff:"". Missing current file after an existing baseline produces
 * a deletion diff; a baseline on an absent path produces a creation diff.
 */
export function fileDiffSince(sessionId: string, path: string, opts?: CaptureOptions): FileDiffResult {
  let abs = "";
  let baseline: Baseline | undefined;
  try {
    const resolved = resolveInputPath(path);
    if (resolved !== null) abs = resolved;
    else if (typeof path === "string") abs = path;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      return { ok: false, path: abs, baseline: false, existed: false, diff: "", error: "invalid session id" };
    }
    if (resolved === null) {
      return { ok: false, path: "", baseline: false, existed: false, diff: "", error: "invalid file path" };
    }
    baseline = sessions.get(sessionId)?.get(resolved);
    if (!baseline) {
      return { ok: true, path: resolved, baseline: false, existed: false, diff: "", error: "no baseline" };
    }

    const lim = resolveOpts(opts);
    const label = displayLabel(path, resolved);
    const read = readTextBounded(resolved, lim.maxBytes);
    const result: FileDiffResult = {
      ok: true,
      path: resolved,
      baseline: true,
      existed: baseline.existed,
      diff: "",
    };
    if (baseline.bytes !== undefined) result.beforeBytes = baseline.bytes;
    if (read.kind === "missing") result.afterBytes = 0;
    else if (read.bytes !== undefined) result.afterBytes = read.bytes;
    if (read.kind === "text") result.after = read.text;

    const curErr = currentReadError(read, lim.maxBytes);

    if (baseline.kind === "unavailable") {
      const baseErr = baselineReadError(baseline);
      result.ok = false;
      result.error = curErr ? `${baseErr.error}; ${curErr.error}` : baseErr.error;
      if (baseErr.truncated || curErr?.truncated) result.truncated = true;
      return result;
    }

    if (baseline.kind === "absent") {
      if (read.kind === "missing") {
        result.unchanged = true;
        return result;
      }
      if (read.kind === "text") {
        const d = unifiedDiff(null, read.text, label, { maxBytes: lim.maxDiffBytes });
        result.diff = d.diff;
        result.unchanged = false;
        if (d.truncated) result.truncated = true;
        return result;
      }
      result.ok = false;
      result.error = curErr?.error ?? "current file is unavailable";
      if (curErr?.truncated) result.truncated = true;
      return result;
    }

    // baseline.kind === "text"
    result.before = baseline.text;
    if (read.kind === "missing") {
      const d = unifiedDiff(baseline.text, null, label, { maxBytes: lim.maxDiffBytes });
      result.diff = d.diff;
      result.unchanged = false;
      if (d.truncated) result.truncated = true;
      return result;
    }
    if (read.kind === "text") {
      if (baseline.text === read.text) {
        result.unchanged = true;
        return result;
      }
      const d = unifiedDiff(baseline.text, read.text, label, { maxBytes: lim.maxDiffBytes });
      result.diff = d.diff;
      result.unchanged = false;
      if (d.truncated) result.truncated = true;
      return result;
    }
    result.ok = false;
    result.error = curErr?.error ?? "current file is unavailable";
    if (curErr?.truncated) result.truncated = true;
    return result;
  } catch (err) {
    return {
      ok: false,
      path: abs,
      baseline: baseline !== undefined,
      existed: baseline?.existed ?? false,
      diff: "",
      error: `file diff failed: ${errorText(err)}`,
    };
  }
}
