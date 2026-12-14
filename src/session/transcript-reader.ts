// =============================================================================
// Transcript Reader — JSONL replay reader for session resume (Phase 4)
// =============================================================================

import { existsSync } from "node:fs";
import type { OuroborosEvent } from "../types/events.js";
import {
  countTranscriptLines,
  readTranscriptBounded,
  type TranscriptReadResult,
} from "./transcript-io.js";

export class TranscriptReader {
  private path: string;
  private lastRead: TranscriptReadResult | null = null;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Read all events from the transcript.
   *
   * Kept as the convenient array API, but bounded: a transcript larger than the
   * replay tail window (default 4MB, `OUROBOROS_TRANSCRIPT_TAIL_BYTES`) is read
   * from its tail only, line-aligned. Callers that need to warn the user must
   * use `readBounded()` (resume/task-tree do) instead of silently trusting this.
   */
  readAll(maxBytes?: number): OuroborosEvent[] {
    return this.readBounded(maxBytes === undefined ? undefined : { maxBytes }).events;
  }

  /** Bounded replay read with explicit truncation metadata. */
  readBounded(opts?: { maxBytes?: number }): TranscriptReadResult {
    const result = readTranscriptBounded(this.path, opts);
    this.lastRead = result;
    return result;
  }

  /** Metadata from the most recent read (null before any read). */
  getLastRead(): TranscriptReadResult | null {
    return this.lastRead;
  }

  /** Replay events through a callback (for state rebuilding) */
  replay(callback: (event: OuroborosEvent, lineNumber: number) => void, maxBytes?: number): number {
    const events = this.readAll(maxBytes);
    for (let i = 0; i < events.length; i++) {
      callback(events[i], i + 1);
    }
    return events.length;
  }

  /** Count events without loading all (chunked for large files). */
  count(): number {
    if (!existsSync(this.path)) return 0;
    return countTranscriptLines(this.path);
  }
}
