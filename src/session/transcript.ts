import { reportError } from "../util/error-report.js";

// =============================================================================
// Ouroboros Transcript Writer — Append-only JSONL with fsync guarantee
// Physical foundation for resume, fork, and compaction.
// =============================================================================

import { appendFileSync, openSync, closeSync, fsyncSync, readFileSync, writeFileSync, renameSync, unlinkSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { OuroborosEvent } from "../types/events.js";

export class TranscriptWriter {
  private path: string;
  private lineCount: number;
  private fd: number;

  constructor(path: string) {
    this.path = path;
    this.lineCount = 0;
    // Open file descriptor for fsync
    this.fd = openSync(path, "a");
  }

  /**
   * Append a single event as a JSON line to the transcript.
   * Calls fsync to guarantee durability.
   */
  append(event: OuroborosEvent): void {
    const line = JSON.stringify(event) + "\n";
    appendFileSync(this.path, line, "utf-8");

    // fsync the underlying fd for crash safety
    try {
      fsyncSync(this.fd);
    } catch  (__ouroborosErr) { reportError("session.transcript", __ouroborosErr); 
      // fsync may fail on some filesystems (e.g., NFS); log and continue
    }

    this.lineCount++;
  }

  /**
   * Append multiple events in batch (single fsync).
   */
  appendBatch(events: OuroborosEvent[]): void {
    if (events.length === 0) return;

    const lines = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    appendFileSync(this.path, lines, "utf-8");

    try {
      fsyncSync(this.fd);
    } catch  (__ouroborosErr) { reportError("session.transcript", __ouroborosErr); 
      // ignore fsync failures
    }

    this.lineCount += events.length;
  }

  /** Number of lines written */
  get count(): number {
    return this.lineCount;
  }

  /** Close the file descriptor */
  close(): void {
    try {
      // Final fsync
      fsyncSync(this.fd);
    } catch  (__ouroborosErr) { reportError("session.transcript", __ouroborosErr); 
      // ignore
    }
  }

  /** Truncate to the first `lineCount` event lines (durable rewind boundary).
   *  Atomic-enough for our single-writer model: keep the prefix in memory, write
   *  it via a temp+rename, reopen the append fd, and reset the live count. */
  truncateTo(lineCount: number, opts: { keepBackups?: number } = {}): { backupPath?: string } {
    if (!Number.isFinite(lineCount) || lineCount < 0) return {};
    const content = readFileSync(this.path, "utf-8");
    // Recovery: keep a bounded full-transcript backup before destructive truncate.
    // If the backup cannot be written, throw BEFORE modifying the transcript.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${this.path}.rewind-${stamp}-${randomUUID().slice(0, 6)}.bak`;
    writeFileSync(backupPath, content, "utf-8");
    try {
      const keep = Math.max(1, opts.keepBackups ?? 5);
      const base = basename(this.path);
      const dir = dirname(this.path);
      const backups = readdirSync(dir).filter((n) => n.startsWith(`${base}.rewind-`) && n.endsWith(".bak")).sort();
      for (const old of backups.slice(0, Math.max(0, backups.length - keep))) {
        try { unlinkSync(join(dir, old)); } catch (e) { reportError("session.transcript", e); }
      }
    } catch (e) { reportError("session.transcript", e); }
    const kept = content.split(/\r?\n/).filter((l) => l.length > 0).slice(0, Math.floor(lineCount));
    const tmp = `${this.path}.rewind.tmp`;
    writeFileSync(tmp, kept.length ? kept.join("\n") + "\n" : "", "utf-8");
    try { closeSync(this.fd); } catch  (__ouroborosErr) { reportError("session.transcript", __ouroborosErr);  /* already closed */ }
    // rename is atomic on POSIX; on Windows replace existing via write fallback.
    try {
      renameSync(tmp, this.path);
    } catch {
      writeFileSync(this.path, kept.length ? kept.join("\n") + "\n" : "", "utf-8");
      try { unlinkSync(tmp); } catch  (__ouroborosErr) { reportError("session.transcript", __ouroborosErr);  /* best effort */ }
    }
    this.fd = openSync(this.path, "a");
    this.lineCount = kept.length;
    return { backupPath };
  }
}
