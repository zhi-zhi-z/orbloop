// =============================================================================
// src/tui/progress-line.ts — the one terminal line a long-running batch owns.
//
// A tool batch can run for tens of seconds, so the user has to see that work is
// still happening. repl.ts used to do that inline:
//
//     spin = setInterval(() => { p("\n\x1b[K  ⠋ Working..."); }, 80);
//
// The leading `\n` turned the animation into an append-only log — every tick
// pushed a new line instead of repainting one. In the 2026-12-30 trial feedback
// pack a single session's ui log held 481 "Working..." lines (two websearch
// batches of 217 ticks each), which buried the tool output and the reply.
//
// Two rules make this a progress indicator again:
//   - in place: every frame starts with `\r\x1b[K`, so it repaints the line it
//     owns and the cursor never moves down;
//   - nowhere else: when stdout is not a screen (redirected, `TERM=dumb`, or
//     engine mode where stdout is the JSONL protocol) start() schedules nothing
//     and writes nothing — not one line per tick, not even a final one. A log
//     is a record, not a screen; the tool's own OUT box is the record here.
//
// The line is only ours while the cursor sits at the start of an empty line.
// Every other writer (a tool's OUT box, streamed reply text, live bash output)
// calls release() first — an erase, so no half a spinner frame is left sitting
// above the text — and reclaim() once its output ended on a line boundary.
// =============================================================================

import { A } from "./render.js";

/** Braille rotation; same cadence as the line it replaces. */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const INTERVAL_MS = 80;
const LABEL = "Working...";

/** The env keys that decide whether a screen exists at all. */
export interface ProgressEnv {
  ORBLOOP_ENGINE?: string | undefined;
  TERM?: string | undefined;
}

/**
 * Whether this process has a screen to animate on.
 *
 * Engine mode writes JSONL to stdout, so nothing decorative may go there;
 * a redirected stdout is a log file; `TERM=dumb` is a terminal that cannot
 * erase. A missing TERM is *not* dumb — Windows terminals routinely leave it
 * unset while supporting \r and \x1b[K perfectly well.
 */
export function progressLineEnabled(
  out: { isTTY?: boolean | undefined } = process.stdout as unknown as { isTTY?: boolean | undefined },
  env: ProgressEnv = process.env,
): boolean {
  if (env.ORBLOOP_ENGINE === "1") return false;
  if (!out.isTTY) return false;
  return (env.TERM ?? "").toLowerCase() !== "dumb";
}

/** Interval registry, injectable so tests can tick by hand. */
type ProgressSchedule = (ms: number, fn: () => void) => () => void;

export interface ProgressLineOptions {
  /** Where frames go. Must be the raw stream writer — never one that releases the line. */
  write: (s: string) => void;
  /** From progressLineEnabled(); false means this line never writes a byte. */
  enabled: boolean;
  label?: string;
  intervalMs?: number;
  frames?: readonly string[];
  now?: () => number;
  schedule?: ProgressSchedule;
}

export interface ProgressLine {
  /** Begin animating (no-op and silent when disabled). */
  start(): void;
  /** Erase the line if we own it and stop for good. */
  stop(): void;
  /** Someone else is about to write: erase our frame, stop drawing. */
  release(): void;
  /** That output ended at a line start: the next tick may draw again. */
  reclaim(): void;
}

const realSchedule: ProgressSchedule = (ms, fn) => {
  const timer = setInterval(fn, ms);
  // Animation must never be the reason a process stays alive.
  timer.unref?.();
  return () => clearInterval(timer);
};

/** The line currently allowed to animate, if any (one batch at a time). */
let current: ProgressLine | null = null;

/** Erase the active progress line so foreign output starts on a clean line. */
export function releaseProgressLine(): void {
  current?.release();
}

/** Foreign output ended at a line start: the progress line may draw again. */
export function reclaimProgressLine(): void {
  current?.reclaim();
}

export function createProgressLine(opts: ProgressLineOptions): ProgressLine {
  const write = opts.write;
  const now = opts.now ?? (() => Date.now());
  const frames = opts.frames ?? FRAMES;
  const label = opts.label ?? LABEL;
  const intervalMs = opts.intervalMs ?? INTERVAL_MS;
  const schedule = opts.schedule ?? realSchedule;

  let cancel: (() => void) | null = null;
  let startedAt = 0;
  let frame = 0;
  /** Our frame is the content of the current line. */
  let ownsLine = false;
  /** A foreign writer has the line until it ends on a line boundary. */
  let released = false;

  const erase = (): void => {
    if (!ownsLine) return;
    write("\r\x1b[K");
    ownsLine = false;
  };

  const line: ProgressLine = {
    start(): void {
      if (!opts.enabled || cancel !== null) return;
      startedAt = now();
      cancel = schedule(intervalMs, () => {
        if (released) return;
        const secs = Math.floor((now() - startedAt) / 1000);
        const glyph = frames[frame++ % frames.length];
        // \r + erase-to-end: repaint the line we own, never open a new one.
        write(`\r\x1b[K  ${A.y}${glyph}${A.R} ${label} ${secs}s`);
        ownsLine = true;
      });
      current = line;
    },

    stop(): void {
      if (cancel) {
        cancel();
        cancel = null;
      }
      // Leave the screen as if the batch had never animated: the caller's own
      // output (the OUT box, the next reply) starts on this cleared line.
      erase();
      released = false;
      if (current === line) current = null;
    },

    release(): void {
      // Unconditional: a writer can take the line before the first frame is
      // drawn (start() only schedules the 80ms tick), and that partial line is
      // not ours to paint over — the next tick's \r\x1b[K would erase it.
      erase();
      released = true;
    },

    reclaim(): void {
      released = false;
    },
  };

  return line;
}
