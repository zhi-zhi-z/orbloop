// =============================================================================
// Progress line — one repainted line on a screen, nothing at all in a log.
//
// Regression: the batch spinner in repl.ts wrote "\n\x1b[K  ⠋ Working..." on
// every 80ms tick, so one websearch batch printed 217 identical lines (481 in
// the session's ui log from the 2026-12-30 feedback pack). These tests pin both
// halves of the fix: in place on a terminal, silent when stdout is not one.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createProgressLine,
  progressLineEnabled,
  reclaimProgressLine,
  releaseProgressLine,
} from "../src/tui/progress-line.js";

/** A hand-driven interval registry: tests decide when a tick happens. */
function manualSchedule() {
  const callbacks: Array<() => void> = [];
  let cancelled = 0;
  return {
    schedule: (_ms: number, fn: () => void) => {
      callbacks.push(fn);
      return () => {
        cancelled++;
        callbacks.length = 0;
      };
    },
    tick: () => {
      for (const fn of [...callbacks]) fn();
    },
    get scheduled() {
      return callbacks.length;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

/**
 * Apply the bytes a writer produced to a 1-line-at-a-time "screen": honours \r,
 * \n and the erase-to-end-of-line escape, so the assertion is about what a
 * terminal would show, not about the byte soup we sent it.
 */
function screenFromWrites(writes: readonly string[]): string[] {
  const rows: string[] = [""];
  let col = 0;
  for (const write of writes) {
    const s = write.replace(/\x1b\[[0-9;]*m/g, ""); // colour never moves the cursor
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\r") {
        col = 0;
      } else if (ch === "\n") {
        rows.push("");
        col = 0;
      } else if (ch === "\x1b" && s[i + 1] === "[" && s[i + 2] === "K") {
        rows[rows.length - 1] = rows[rows.length - 1].slice(0, col);
        i += 2;
      } else {
        const row = rows[rows.length - 1];
        rows[rows.length - 1] = row.slice(0, col) + ch + row.slice(col + 1);
        col++;
      }
    }
  }
  return rows;
}

test("progressLineEnabled: only a real screen animates", () => {
  assert.equal(progressLineEnabled({ isTTY: true }, { TERM: "xterm-256color" }), true);
  // Windows terminals routinely leave TERM unset; that is not "dumb".
  assert.equal(progressLineEnabled({ isTTY: true }, {}), true);
  assert.equal(progressLineEnabled({ isTTY: false }, { TERM: "xterm-256color" }), false);
  assert.equal(progressLineEnabled({ isTTY: true }, { TERM: "dumb" }), false);
  assert.equal(progressLineEnabled({ isTTY: true }, { TERM: "DUMB" }), false);
  // Engine mode: stdout carries the JSONL protocol, never decoration.
  assert.equal(progressLineEnabled({ isTTY: true }, { ORBLOOP_ENGINE: "1", TERM: "xterm" }), false);
});

test("non-interactive: 35 ticks of a long batch write nothing at all", () => {
  for (const [out, env] of [
    [{ isTTY: false }, { TERM: "xterm-256color" }],
    [{ isTTY: true }, { TERM: "dumb" }],
    [{ isTTY: true }, { ORBLOOP_ENGINE: "1" }],
  ] as const) {
    const writes: string[] = [];
    const clock = manualSchedule();
    const line = createProgressLine({
      write: (s) => writes.push(s),
      enabled: progressLineEnabled(out, env),
      schedule: clock.schedule,
      now: () => 0,
    });
    line.start();
    for (let i = 0; i < 35; i++) clock.tick();
    line.stop();
    assert.deepEqual(writes, [], `no screen → no output (${JSON.stringify(env)})`);
    assert.equal(clock.scheduled, 0, "not even an interval is scheduled");
  }
});

test("interactive: 35 ticks repaint one line instead of stacking 35", () => {
  const writes: string[] = [];
  const clock = manualSchedule();
  let now = 0;
  const line = createProgressLine({
    write: (s) => writes.push(s),
    enabled: true,
    schedule: clock.schedule,
    now: () => now,
  });
  line.start();
  for (let i = 0; i < 35; i++) {
    now += 1000;
    clock.tick();
  }

  // The frame renders on one line, with the elapsed time appended.
  assert.equal(writes.length, 35);
  assert.equal(writes.filter((w) => w.includes("\n")).length, 0, "a frame never opens a new line");
  assert.equal(writes.filter((w) => w.startsWith("\r\x1b[K")).length, 35, "every frame repaints in place");
  const running = screenFromWrites(writes);
  assert.equal(running.length, 1);
  assert.match(running[0], /Working\.\.\. 35s/);

  // stop() erases it: the next writer starts on an empty line, not on a frame.
  line.stop();
  assert.equal(writes[writes.length - 1], "\r\x1b[K");
  assert.deepEqual(screenFromWrites(writes), [""]);
  clock.tick();
  assert.equal(writes.length, 36, "no frame after stop");
});

test("release gives the line to tool output; reclaim takes it back", () => {
  const writes: string[] = [];
  const clock = manualSchedule();
  let now = 0;
  const line = createProgressLine({ write: (s) => writes.push(s), enabled: true, schedule: clock.schedule, now: () => now });
  line.start();
  now += 1000;
  clock.tick();
  assert.match(screenFromWrites(writes)[0], /Working\.\.\./);

  // A tool result box arrives mid-batch (printOutBox runs while tools run).
  line.release();
  writes.push("  ✓ OUT orbloop:websearch\n");
  now += 1000;
  clock.tick();
  const withOutput = screenFromWrites(writes);
  assert.equal(withOutput[0], "  ✓ OUT orbloop:websearch", "the frame was erased, not left above the box");
  assert.equal(withOutput.filter((l) => l.includes("Working")).length, 0, "no repaint over foreign output");

  // The box ended on a line boundary, so the indicator may draw again — below it.
  line.reclaim();
  now += 1000;
  clock.tick();
  const after = screenFromWrites(writes);
  assert.equal(after.length, 2);
  assert.match(after[1], /Working\.\.\./);
  line.stop();
});

test("module bridge: releaseProgressLine() reaches the running line", () => {
  const writes: string[] = [];
  const clock = manualSchedule();
  const line = createProgressLine({ write: (s) => writes.push(s), enabled: true, schedule: clock.schedule, now: () => 0 });
  line.start();
  clock.tick();
  const before = writes.length;
  releaseProgressLine(); // what a tool that writes to the terminal itself calls
  assert.equal(writes.length, before + 1);
  assert.equal(writes[writes.length - 1], "\r\x1b[K");
  clock.tick();
  assert.equal(writes.length, before + 1, "a released line stays quiet");
  reclaimProgressLine();
  clock.tick();
  assert.equal(writes.length, before + 2);
  line.stop();
  // A stopped line is no longer the one foreign writers talk to.
  releaseProgressLine();
  reclaimProgressLine();
  assert.equal(writes.length, before + 3);
});

test("release before the first frame still protects a half-written line", () => {
  // start() only schedules the 80ms tick, so there is a window where a writer
  // grabs the line while ownsLine is still false. That writer's partial line
  // must not be erased by the next tick's "\r\x1b[K".
  const writes: string[] = [];
  const clock = manualSchedule();
  let now = 0;
  const line = createProgressLine({ write: (s) => writes.push(s), enabled: true, schedule: clock.schedule, now: () => now });
  line.start();

  line.release(); // e.g. streamed reply text starts
  writes.push("半行");
  now += 1000;
  clock.tick();
  assert.deepEqual(screenFromWrites(writes), ["半行"], "the partial line must survive");

  // Once that writer ends the line, the indicator may draw again — below it.
  writes.push("\n");
  line.reclaim();
  now += 1000;
  clock.tick();
  const rows = screenFromWrites(writes);
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.equal(rows[0], "半行");
  assert.match(rows[1], /Working\.\.\./);
  line.stop();
});

test("回归：进度行不与后续输出粘连（真实日志里的 \"Working...✓ OUT\"）", () => {
  // In the 2026-12-30 ui log, 51 of 76 tool-result boxes were printed on the
  // SAME row as a spinner frame ("⠋ Working...✓ OUT orbloop:curl"), because the
  // old tick never erased the line it drew. Replay that exact sequence.
  const writes: string[] = [];
  const clock = manualSchedule();
  let now = 0;
  const line = createProgressLine({ write: (s) => writes.push(s), enabled: true, schedule: clock.schedule, now: () => now });
  line.start();
  now += 1000;
  clock.tick();
  line.release(); // what ln()/p() do before every write
  writes.push("  \x1b[32m✓ OUT\x1b[0m orbloop:curl\n"); // the OUT box
  // release() must erase first, so the box starts at column 0.
  const rows = screenFromWrites(writes);
  rows.forEach((row) => assert.ok(!/Working\.\.\./.test(row), `no frame may share a row with the box: ${JSON.stringify(rows)}`));
  assert.equal(rows[0], "  ✓ OUT orbloop:curl");
  line.stop();
});

test("非交互（无屏幕）：start/stop/中途 release 全程 0 字节", () => {
  const writes: string[] = [];
  const clock = manualSchedule();
  const line = createProgressLine({
    write: (s) => writes.push(s),
    enabled: progressLineEnabled({ isTTY: false }, { TERM: "xterm" }),
    schedule: clock.schedule,
  });
  line.start();
  clock.tick();
  releaseProgressLine();
  reclaimProgressLine();
  line.stop();
  assert.deepEqual(writes, [], "a log file must receive no spinner bytes at all");
});
