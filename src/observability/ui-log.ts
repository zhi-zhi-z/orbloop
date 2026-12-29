// =============================================================================
// src/observability/ui-log.ts — record what the terminal actually showed.
//
// A trial feedback pack copies the data dir (collect-feedback.ps1 grabs *.log
// recursively), so the reviewer gets the transcript — which does not say what
// the user saw. This module tees the screen itself into
// <data home>/logs/ui-<sessionId>.log, one file per session.
//
// Why the streams and not ln(): ln() only covers the ~230 call sites that draw
// boxes, the status bar, the banner and slash output. Everything else goes
// straight to the stream — the streamed model text (repl.ts p()), the readline
// prompt and its echo, live bash output and the ⏱ line, the authorization rows,
// [orbloop:error] lines. So the tee sits on process.stdout.write /
// process.stderr.write, installed before runRepl() calls
// readline.createInterface() (repl.ts) — after that point the prompt is out.
//
// OFF by default: only ORBLOOP_UI_LOG=1 turns it on. Off means install()
// returns after one env lookup — nothing patched, nothing allocated, no file.
//
// Safety, in order of importance:
//   - the wrapper never throws: a broken disk must not break the terminal, and
//     a failed write disables the log silently (reportError() would recurse
//     into the stderr tee, so it is not used here);
//   - it never writes back through process.stdout/stderr, so no recursion —
//     the file is written with fs directly;
//   - bytes are recorded verbatim: ANSI escapes are the evidence of what the
//     screen looked like, and newlines are never rewritten;
//   - engine mode (ORBLOOP_ENGINE=1) keeps stdout pure JSONL, so the caller
//     passes stdout:false and only stderr is recorded.
//
// Size: one file per session, capped at MAX_BYTES. On overflow the oldest bytes
// are dropped and a one-line marker says so. collect-feedback.ps1 keeps only
// the last 200 lines of any *.log above 300 KB, so the whole screen has to stay
// below that; MAX_BYTES (256 KiB) + the marker does.
// =============================================================================

import { closeSync, mkdirSync, openSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dataPath } from "../data-home.js";

/** Opt-in switch. Anything but "1" (including absent) means off. */
const ENV_FLAG = "ORBLOOP_UI_LOG";
/** Upper bound for one ui-*.log; see the header for why 256 KiB. */
const MAX_BYTES = 256 * 1024;
/** Flush once this much is pending, so a hard kill loses at most ~16 KiB. */
const FLUSH_BYTES = 16 * 1024;
/** Flush cadence while output trickles (prompt echo, single status lines). */
const FLUSH_INTERVAL_MS = 1000;

/**
 * `process.stdout.write` as one flat signature. The tee has to forward the
 * original arguments untouched: both write(chunk, cb) and
 * write(chunk, encoding, cb) are used across the codebase.
 */
type WriteFn = (
  chunk: string | Uint8Array,
  encoding?: BufferEncoding | ((err?: Error | null) => void),
  callback?: (err?: Error | null) => void,
) => boolean;

/** The only shape we touch on a stream: its write method. */
type WriteTarget = { write: WriteFn };

/** Session ids become file names; keep them to a safe alphabet. */
function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Exact bytes handed to the stream: the encoding the caller asked for, or the
 * raw bytes of a Buffer. Returns null for anything else (the terminal would
 * reject it anyway — we just don't log it).
 */
function toBytes(chunk: unknown, encoding: unknown): Buffer | null {
  try {
    if (typeof chunk === "string") {
      const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8";
      return Buffer.from(chunk, enc);
    }
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  } catch {
    // Nothing to record beats disturbing the terminal.
    return null;
  }
  return null;
}

class UiLog {
  private session = "";
  private filePath: string | null = null;
  private fd: number | null = null;
  private fileBytes = 0;
  /** Bytes observed but not yet handed to the file (bounded by MAX_BYTES). */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Last MAX_BYTES observed — enough to rewrite the file on overflow. */
  private tail: Buffer = Buffer.alloc(0);
  /** Set when the newest window no longer starts at a clean file boundary. */
  private truncated = false;
  /** A failed write disables the log for the rest of the process. */
  private failed = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  /**
   * Point the log at this session's file. Output produced before the session
   * exists (banner, first screen) is still pending and keeps its order; a
   * different session id starts a new file.
   */
  useSession(sessionId: string): void {
    const id = safeSessionId(sessionId);
    if (!id || id === this.session) return;
    this.flush();
    this.closeFd();
    this.session = id;
    this.filePath = dataPath("logs", `ui-${id}.log`);
    this.fileBytes = 0;
    this.tail = Buffer.alloc(0);
    this.truncated = false;
    this.failed = false;
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  /** Record bytes exactly as the terminal stream received them. Never throws. */
  observe(chunk: Buffer): void {
    if (this.failed) return;
    try {
      this.pending.push(chunk);
      this.pendingBytes += chunk.length;
      if (this.pendingBytes > MAX_BYTES) this.trimPending();
      if (this.pendingBytes >= FLUSH_BYTES) this.flush();
    } catch {
      this.fail();
    }
  }

  /**
   * Hand everything pending to the file. Never throws — including from the
   * `process.on("exit")` hook, where a throw would surface after the event loop
   * is gone. Every step (concat included) stays inside the guard.
   */
  flush(): void {
    if (this.failed) {
      this.pending.length = 0;
      this.pendingBytes = 0;
      return;
    }
    if (this.pendingBytes === 0 || !this.filePath) return;
    try {
      const chunk = Buffer.concat(this.pending, this.pendingBytes);
      this.pending.length = 0;
      this.pendingBytes = 0;
      this.tail = this.tail.length > 0 ? Buffer.concat([this.tail, chunk]) : chunk;
      if (this.tail.length > MAX_BYTES) {
        this.tail = this.tail.subarray(this.tail.length - MAX_BYTES);
        this.truncated = true;
      }
      if (this.fd === null) this.open();
      if (this.truncated || this.fileBytes + chunk.length > MAX_BYTES) this.rewrite();
      else {
        writeSync(this.fd as number, chunk);
        this.fileBytes += chunk.length;
      }
    } catch {
      this.fail();
    }
  }

  private open(): void {
    const path = this.filePath as string;
    mkdirSync(dataPath("logs"), { recursive: true });
    this.fd = openSync(path, "a");
    try {
      this.fileBytes = statSync(path).size;
    } catch {
      this.fileBytes = 0;
    }
    // A file left by an earlier run of the same session already at the cap:
    // rotate it on the first flush instead of growing past the bound.
    if (this.fileBytes >= MAX_BYTES) this.truncated = true;
  }

  /** Replace the file with a marker + the newest window (bounded rewrite). */
  private rewrite(): void {
    const marker = Buffer.from(
      `\n[orbloop] ui log capped at ${MAX_BYTES} bytes — oldest output dropped\n`,
      "utf8",
    );
    const body = Buffer.concat([marker, this.tail]);
    writeFileSync(this.filePath as string, body);
    this.fileBytes = body.length;
    this.truncated = false;
  }

  /** Drop the oldest pending bytes: one huge turn must not grow memory. */
  private trimPending(): void {
    let drop = this.pendingBytes - MAX_BYTES;
    while (drop > 0 && this.pending.length > 0) {
      const head = this.pending[0];
      if (head.length <= drop) {
        this.pending.shift();
        this.pendingBytes -= head.length;
        drop -= head.length;
      } else {
        this.pending[0] = head.subarray(drop);
        this.pendingBytes -= drop;
        drop = 0;
      }
    }
    this.truncated = true;
  }

  private fail(): void {
    this.failed = true;
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.closeFd();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private closeFd(): void {
    const fd = this.fd;
    this.fd = null;
    if (fd === null) return;
    try {
      closeSync(fd);
    } catch {
      // The process drops it on exit; nothing left to do with the handle.
      return;
    }
  }
}

function makeTee(original: WriteFn, log: UiLog): WriteFn {
  return function tee(chunk, encoding, callback) {
    // Terminal first: if the stream rejects these bytes (EPIPE, bad encoding)
    // they never reached the screen, so they must not show up in the log either.
    const ok = original(chunk, encoding, callback);
    const bytes = toBytes(chunk, encoding);
    if (bytes) log.observe(bytes);
    return ok;
  };
}

let active: UiLog | null = null;

/**
 * Install the tee. Call as the first statement of main()/bootstrap(), before
 * anything prints and before readline captures the stream.
 *
 * @param opts.stdout false in engine mode, where stdout is the JSONL protocol.
 * @returns true when logging is active (env flag on), false otherwise.
 */
export function installUiLog(opts: { stdout?: boolean } = {}): boolean {
  if (process.env[ENV_FLAG] !== "1") return false;
  if (active) return true;
  const log = new UiLog();
  const out = process.stdout as unknown as WriteTarget;
  const err = process.stderr as unknown as WriteTarget;
  if (opts.stdout !== false) out.write = makeTee(out.write.bind(process.stdout) as unknown as WriteFn, log);
  err.write = makeTee(err.write.bind(process.stderr) as unknown as WriteFn, log);
  // Last chance for the tail of the screen: the exit hook runs after the event
  // loop is drained, and flush() is synchronous, so no half-written line stays.
  process.on("exit", () => log.flush());
  active = log;
  return true;
}

/** Name the file after the session (no-op until install() turned the tee on). */
export function setUiLogSession(sessionId: string): void {
  active?.useSession(sessionId);
}

/** Write pending output now; called from the CLI shutdown path. */
export function flushUiLog(): void {
  active?.flush();
}
