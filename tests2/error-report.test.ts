// reportError: records/surfaces unexpected non-fatal errors; ignores ENOENT;
// quiet env suppresses only stderr, never the in-memory report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportError, recentErrorReports, clearErrorReports } from "../src/util/error-report.js";
import { resumeSession } from "../src/session/resume.js";

test("reportError records unexpected errors and skips expected ENOENT", () => {
  clearErrorReports();
  const old = process.env.OUROBOROS_QUIET_ERRORS;
  process.env.OUROBOROS_QUIET_ERRORS = "1";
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
    if (old === undefined) delete process.env.OUROBOROS_QUIET_ERRORS; else process.env.OUROBOROS_QUIET_ERRORS = old;
  }
});

test("reportError coalesces identical reports and rate-limits their stderr line", () => {
  clearErrorReports();
  const oldQuiet = process.env.OUROBOROS_QUIET_ERRORS;
  const oldDedupe = process.env.OUROBOROS_ERROR_DEDUPE_MS;
  delete process.env.OUROBOROS_QUIET_ERRORS;
  process.env.OUROBOROS_ERROR_DEDUPE_MS = "300000";
  const origWrite = process.stderr.write;
  const lines: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  try {
    const err = Object.assign(new Error("not a git repository"), { code: "ERR_GIT" });
    reportError("session.resume", err);
    reportError("session.resume", err);
    reportError("session.resume", err);
    assert.equal(lines.filter((l) => l.includes("[ouroboros:error] session.resume:")).length, 1, "identical report prints once in the window");
    const rec = recentErrorReports(20).find((r) => r.scope === "session.resume")!;
    assert.equal(rec.occurrences, 3, "in-memory report records the repeat count");
    assert.ok(rec.lastAt !== undefined);
    reportError("other.scope", err);
    assert.equal(lines.filter((l) => l.includes("other.scope")).length, 1, "a different scope is not deduped");
    process.env.OUROBOROS_ERROR_DEDUPE_MS = "0"; // disable window: next identical report prints again
    reportError("session.resume", err);
    const printed = lines.filter((l) => l.includes("[ouroboros:error] session.resume:"));
    assert.equal(printed.length, 2);
    assert.match(printed[printed.length - 1], /\(x4\)/);
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    if (oldQuiet === undefined) delete process.env.OUROBOROS_QUIET_ERRORS; else process.env.OUROBOROS_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.OUROBOROS_ERROR_DEDUPE_MS; else process.env.OUROBOROS_ERROR_DEDUPE_MS = oldDedupe;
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
  const oldQuiet = process.env.OUROBOROS_QUIET_ERRORS;
  const oldDedupe = process.env.OUROBOROS_ERROR_DEDUPE_MS;
  delete process.env.OUROBOROS_QUIET_ERRORS;
  process.env.OUROBOROS_ERROR_DEDUPE_MS = "not-a-number";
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
    if (oldQuiet === undefined) delete process.env.OUROBOROS_QUIET_ERRORS; else process.env.OUROBOROS_QUIET_ERRORS = oldQuiet;
    if (oldDedupe === undefined) delete process.env.OUROBOROS_ERROR_DEDUPE_MS; else process.env.OUROBOROS_ERROR_DEDUPE_MS = oldDedupe;
    clearErrorReports();
  }
});

test("reportError evicts old records beyond MAX_RECENT while counting repeats", () => {
  clearErrorReports();
  const oldQuiet = process.env.OUROBOROS_QUIET_ERRORS;
  process.env.OUROBOROS_QUIET_ERRORS = "1";
  try {
    for (let i = 0; i < 205; i++) reportError("t.many", new Error(`err-${i}`), { i });
    const recent = recentErrorReports(500);
    assert.equal(recent.length, 200, "oldest distinct records are evicted");
    assert.equal(recent[0].message, "err-5");
    assert.equal(recent[recent.length - 1].message, "err-204");
    reportError("t.many", new Error("err-204"), { i: 204 });
    assert.equal(recentErrorReports(500).find((r) => r.message === "err-204")?.occurrences, 2);
  } finally {
    if (oldQuiet === undefined) delete process.env.OUROBOROS_QUIET_ERRORS; else process.env.OUROBOROS_QUIET_ERRORS = oldQuiet;
    clearErrorReports();
  }
});
