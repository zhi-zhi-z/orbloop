// reportError: records/surfaces unexpected non-fatal errors; ignores ENOENT;
// quiet env suppresses only stderr, never the in-memory report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportError, recentErrorReports, clearErrorReports } from "../src/util/error-report.js";
import { createProgressLine } from "../src/tui/progress-line.js";
import { noteScreenBlock } from "../src/tui/system-line.js";
import { resumeSession } from "../src/session/resume.js";

test("reportError records unexpected errors and skips expected ENOENT", () => {
  clearErrorReports();
  const old = process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_QUIET_ERRORS = "1";
  try {
    reportError("t.missing", Object.assign(new Error("no such file"), { code: "ENOENT" }));
    assert.equal(recentErrorReports().length, 0, "ENOENT is expected for optional files");
    reportError("t.write", Object.assign(new Error("permission denied"), { code: "EACCES" }), { path: "x" });
    const r = recentErrorReports(5);
    assert.equal(r.length, 1);
    assert.equal(r[0].scope, "t.write");
    assert.equal(r[0].code, "EACCES");
    assert.match(r[0].message, /permission denied/);
    clearErrorReports();
    assert.equal(recentErrorReports().length, 0);
  } finally {
    if (old === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = old;
  }
});

test("reportError coalesces identical reports and rate-limits their stderr line", () => {
  clearErrorReports();
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  const oldDedupe = process.env.ORBLOOP_ERROR_DEDUPE_MS;
  delete process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_ERROR_DEDUPE_MS = "300000";
  const origWrite = process.stderr.write;
  const lines: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  try {
    const err = Object.assign(new Error("not a git repository"), { code: "ERR_GIT" });
    reportError("session.resume", err);
    reportError("session.resume", err);
    reportError("session.resume", err);
    assert.equal(lines.filter((l) => l.includes("[orbloop:error] session.resume:")).length, 1, "identical report prints once in the window");
    const rec = recentErrorReports(20).find((r) => r.scope === "session.resume")!;
    assert.equal(rec.occurrences, 3, "in-memory report records the repeat count");
    assert.ok(rec.lastAt !== undefined);
    reportError("other.scope", err);
    assert.equal(lines.filter((l) => l.includes("other.scope")).length, 1, "a different scope is not deduped");
    process.env.ORBLOOP_ERROR_DEDUPE_MS = "0"; // disable window: next identical report prints again
    reportError("session.resume", err);
    const printed = lines.filter((l) => l.includes("[orbloop:error] session.resume:"));
    assert.equal(printed.length, 2);
    assert.match(printed[printed.length - 1], /\(x4\)/);
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.ORBLOOP_ERROR_DEDUPE_MS; else process.env.ORBLOOP_ERROR_DEDUPE_MS = oldDedupe;
    clearErrorReports();
  }
});

test("session.resume: git diff in a plain non-git folder is expected, not reported", () => {
  clearErrorReports();
  const root = mkdtempSync(join(tmpdir(), "ouro-resume-nongit-"));
  const sessionsDir = join(root, "sessions");
  const sid = "s-nongit";
  mkdirSync(join(sessionsDir, sid), { recursive: true });
  writeFileSync(join(sessionsDir, sid, "transcript.jsonl"), "", "utf-8");
  try {
    const r = resumeSession(sid, sessionsDir, root);
    assert.equal(r.success, true);
    assert.equal(recentErrorReports(50).some((x) => x.scope === "session.resume"), false, "non-git workDir must not spam session.resume errors");
  } finally {
    clearErrorReports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reportError handles primitive errors, unserializable context, invalid dedupe config and broken stderr", () => {
  clearErrorReports();
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  const oldDedupe = process.env.ORBLOOP_ERROR_DEDUPE_MS;
  delete process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_ERROR_DEDUPE_MS = "not-a-number";
  const origWrite = process.stderr.write;
  const lines: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  try {
    reportError("t.primitive", "boom");
    assert.equal(recentErrorReports(5).find((r) => r.scope === "t.primitive")?.message, "boom");
    const circ: { self?: unknown } = {};
    circ.self = circ;
    reportError("t.circular", new Error("circular context"), { circ });
    assert.ok(lines.some((l) => l.includes("unserializable context")));
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = () => { throw new Error("stderr broken"); };
    assert.doesNotThrow(() => reportError("t.stderr-broken", new Error("must not escape")));
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.ORBLOOP_ERROR_DEDUPE_MS; else process.env.ORBLOOP_ERROR_DEDUPE_MS = oldDedupe;
    clearErrorReports();
  }
});

test("reportError evicts old records beyond MAX_RECENT while counting repeats", () => {
  clearErrorReports();
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  process.env.ORBLOOP_QUIET_ERRORS = "1";
  try {
    for (let i = 0; i < 205; i++) reportError("t.many", new Error(`err-${i}`), { i });
    const recent = recentErrorReports(500);
    assert.equal(recent.length, 200, "oldest distinct records are evicted");
    assert.equal(recent[0].message, "err-5");
    assert.equal(recent[recent.length - 1].message, "err-204");
    reportError("t.many", new Error("err-204"), { i: 204 });
    assert.equal(recentErrorReports(500).find((r) => r.message === "err-204")?.occurrences, 2);
  } finally {
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    clearErrorReports();
  }
});

test("spinner 活跃时 reportError：先让出进度行，报错独占一行，之后进度行在下一行重绘", () => {
  // #98 的进度行原地重绘（src/tui/progress-line.ts）。reportError 直接写 stderr
  // 不是它的登记写入口，不打招呼就会出现「报错盖在半个 spinner 帧上」或
  // 「下一帧把报错擦掉」。所以写前 release、写后 reclaim。
  clearErrorReports();
  const oldQuiet = process.env.ORBLOOP_QUIET_ERRORS;
  delete process.env.ORBLOOP_QUIET_ERRORS;
  const origWrite = process.stderr.write;
  const writes: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { writes.push(String(chunk)); return true; };

  // 手工时钟：这里只关心「谁拥有这一行」，不关心 80ms 的节奏。
  const callbacks: Array<() => void> = [];
  let now = 0;
  const line = createProgressLine({
    write: (s) => writes.push(s),
    enabled: true,
    schedule: (_ms, fn) => { callbacks.push(fn); return () => { callbacks.length = 0; }; },
    now: () => now,
  });
  const tick = () => { for (const fn of [...callbacks]) fn(); };
  try {
    line.start();
    now += 1000;
    tick();
    assert.match(writes.join(""), /Working\.\.\./, "进度行已经在画");

    noteScreenBlock("model"); // 错误发生在模型回复之后：系统行要自己起一屏
    reportError("t.spinner", new Error("boom during a tool batch"));
    const idx = writes.findIndex((w) => w.includes("[orbloop:error] t.spinner:"));
    assert.ok(idx > 0, "报错确实写进了 stderr");
    assert.equal(writes[idx - 1], "\r\x1b[K", "写 stderr 前先擦掉进度帧（让出这一行），不留下半帧");
    const plain = writes[idx].replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(plain, /^\n {2}\S \[orbloop:error\] t\.spinner: boom during a tool batch\n\n$/, "报错自成一屏：前面一个空行（系统行分隔），后面以换行结束");

    const before = writes.length;
    now += 1000;
    tick();
    assert.equal(writes.length, before + 1, "写完 reclaim：进度行继续，不会静默到批次结束");
    assert.ok(writes[before].startsWith("\r\x1b[K"), "继续画也是原地重绘，不开新行");

    // 坏掉的 stderr 也不能把进度行永久让出去：reclaim 在 finally 里。
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = () => { throw new Error("stderr broken"); };
    assert.doesNotThrow(() => reportError("t.spinner-broken", new Error("must not escape")));
    const afterBroken = writes.length;
    now += 1000;
    tick();
    assert.equal(writes.length, afterBroken + 1, "stderr 抛错后进度行仍然 reclaim");
  } finally {
    line.stop();
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    if (oldQuiet === undefined) delete process.env.ORBLOOP_QUIET_ERRORS; else process.env.ORBLOOP_QUIET_ERRORS = oldQuiet;
    clearErrorReports();
  }
});
