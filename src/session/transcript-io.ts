import { reportError } from "../util/error-report.js";

// =============================================================================
// Transcript I/O helpers — shared size thresholds and bounded replay reads.
//
// `transcript-summary.ts` only needs display metadata: head 128KB (title) + tail
// 128KB (preview). Replay (`TranscriptReader`, resume, task-tree) needs ordered
// events, so a head+tail gap would corrupt tool-call pairing. Replay therefore
// degrades to a line-aligned TAIL window and reports exactly how much was
// omitted; callers can surface that warning instead of pretending the history
// is complete.
// =============================================================================

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { OuroborosEvent } from "../types/events.js";

/** Files larger than this use bounded head/tail (summary) or tail (replay) reads. */
export const TRANSCRIPT_LARGE_BYTES = 2 * 1024 * 1024;
/** Head/tail window for bounded display metadata (`readTranscriptSummary`). */
export const TRANSCRIPT_SUMMARY_EDGE_BYTES = 128 * 1024;
/** Default tail window for replay when a transcript is huge. */
export const TRANSCRIPT_REPLAY_TAIL_BYTES = 4 * 1024 * 1024;
/** Test/tuning override for the replay tail window (bytes). */
export const TRANSCRIPT_TAIL_ENV = "OUROBOROS_TRANSCRIPT_TAIL_BYTES";

const MIN_TAIL_BYTES = 256;
const COUNT_CHUNK_BYTES = 1024 * 1024;

export interface TranscriptReadResult {
  events: OuroborosEvent[];
  truncated: boolean;
  totalBytes: number;
  readBytes: number;
  omittedBytes: number;
}

/** Effective replay tail window: env override (>=256 bytes) or the default. */
function getReplayTailBytes(): number {
  const raw = process.env[TRANSCRIPT_TAIL_ENV];
  if (!raw) return TRANSCRIPT_REPLAY_TAIL_BYTES;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= MIN_TAIL_BYTES ? n : TRANSCRIPT_REPLAY_TAIL_BYTES;
}

function parseJsonl(raw: string): OuroborosEvent[] {
  const events: OuroborosEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line) as OuroborosEvent); } catch  (__ouroborosErr) { reportError("session.transcript-io", __ouroborosErr);  /* skip malformed line */ }
  }
  return events;
}

/**
 * Read JSONL events, degrading to the last `maxBytes` (default 4MB) when the
 * file is larger. The tail is cut on a newline boundary, so returned events are
 * complete lines (a single line bigger than the window yields zero events and
 * is reported as fully omitted rather than parsed half-way).
 */
export function readTranscriptBounded(
  path: string,
  opts: { maxBytes?: number } = {},
): TranscriptReadResult {
  const empty: TranscriptReadResult = { events: [], truncated: false, totalBytes: 0, readBytes: 0, omittedBytes: 0 };
  if (!existsSync(path)) return empty;
  let total = 0;
  try { total = statSync(path).size; } catch { return empty; }
  const maxBytes = Math.max(MIN_TAIL_BYTES, Math.floor(opts.maxBytes ?? getReplayTailBytes()));

  if (total <= maxBytes) {
    try {
      const events = parseJsonl(readFileSync(path, "utf-8"));
      return { events, truncated: false, totalBytes: total, readBytes: total, omittedBytes: 0 };
    } catch {
      return { ...empty, totalBytes: total };
    }
  }

  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const len = Math.min(maxBytes, total);
    const buf = Buffer.allocUnsafe(len);
    let filled = 0;
    const startOffset = total - len;
    while (filled < len) {
      const n = readSync(fd, buf, filled, len - filled, startOffset + filled);
      if (n <= 0) break;
      filled += n;
    }
    const chunk = buf.subarray(0, filled);
    // If the window starts exactly after a newline, the first line is complete
    // and must be kept. Otherwise skip the partial first line; if there is no
    // newline in the whole window we cannot safely decode any complete event.
    let startsAtLineBoundary = false;
    if (startOffset > 0) {
      try {
        const prev = Buffer.allocUnsafe(1);
        const pn = readSync(fd, prev, 0, 1, startOffset - 1);
        startsAtLineBoundary = pn === 1 && prev[0] === 0x0a;
      } catch  (__ouroborosErr) { reportError("session.transcript-io", __ouroborosErr);  /* fall back to skipping the first newline */ }
    }
    const nl = chunk.indexOf(0x0a);
    const start = startsAtLineBoundary ? 0 : (nl >= 0 ? nl + 1 : chunk.length);
    const readBytes = chunk.length - start;
    const text = chunk.subarray(start).toString("utf-8");
    return {
      events: text ? parseJsonl(text) : [],
      truncated: true,
      totalBytes: total,
      readBytes,
      omittedBytes: Math.max(0, total - readBytes),
    };
  } catch {
    return { ...empty, totalBytes: total };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch  (__ouroborosErr) { reportError("session.transcript-io", __ouroborosErr);  /* ignore */ } }
  }
}

/**
 * Count lines without loading a huge file. Small files keep the exact non-empty
 * line count; large files count newline bytes in 1MB chunks (approximate only
 * for blank lines, which valid transcripts do not contain).
 */
export function countTranscriptLines(path: string): number {
  try {
    if (!existsSync(path)) return 0;
    const total = statSync(path).size;
    if (total <= TRANSCRIPT_LARGE_BYTES) {
      return readFileSync(path, "utf-8").split("\n").filter((l) => l.trim()).length;
    }
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.allocUnsafe(COUNT_CHUNK_BYTES);
      let pos = 0;
      let count = 0;
      let lastByte = -1;
      while (pos < total) {
        const n = readSync(fd, buf, 0, Math.min(COUNT_CHUNK_BYTES, total - pos), pos);
        if (n <= 0) break;
        for (let i = 0; i < n; i++) {
          if (buf[i] === 0x0a) count++;
          lastByte = buf[i];
        }
        pos += n;
      }
      if (lastByte !== -1 && lastByte !== 0x0a) count++;
      return count;
    } finally {
      try { closeSync(fd); } catch  (__ouroborosErr) { reportError("session.transcript-io", __ouroborosErr);  /* ignore */ }
    }
  } catch {
    return 0;
  }
}
