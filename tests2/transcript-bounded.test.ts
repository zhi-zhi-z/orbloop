// =============================================================================
// Bounded transcript replay (item 2): tail-only degradation, line-aligned cuts,
// explicit metadata/warnings, and summary threshold alignment.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptReader } from "../src/session/transcript-reader.js";
import { readTranscriptSummary } from "../src/session/transcript-summary.js";
import { resumeSession } from "../src/session/resume.js";
import { rebuildTaskTreeFromTranscript } from "../src/orchestration/task-tree.js";
import {
  TRANSCRIPT_LARGE_BYTES,
  TRANSCRIPT_REPLAY_TAIL_BYTES,
  TRANSCRIPT_SUMMARY_EDGE_BYTES,
  TRANSCRIPT_TAIL_ENV,
} from "../src/session/transcript-io.js";

function event(type: string, payload: Record<string, unknown>, i = 0) {
  return JSON.stringify({
    eventId: `e-${i}`,
    type,
    timestamp: Date.now(),
    sessionId: "sess-bound",
    causalChainId: "c",
    payload,
  }) + "\n";
}

async function withTailEnv<T>(bytes: number, fn: () => T | Promise<T>): Promise<T> {
  const old = process.env[TRANSCRIPT_TAIL_ENV];
  process.env[TRANSCRIPT_TAIL_ENV] = String(bytes);
  try { return await fn(); } finally {
    if (old === undefined) delete process.env[TRANSCRIPT_TAIL_ENV];
    else process.env[TRANSCRIPT_TAIL_ENV] = old;
  }
}

test("small transcript: full read unchanged, metadata exact, count works", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-tx-small-"));
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, event("USER_INPUT", { text: "hi" }, 1) + event("LLM_RESPONSE_COMPLETE", { fullText: "hello" }, 2), "utf-8");
  const r = new TranscriptReader(file);
  const read = r.readBounded();
  assert.equal(read.truncated, false);
  assert.equal(read.readBytes, read.totalBytes);
  assert.equal(read.omittedBytes, 0);
  assert.equal(read.events.length, 2);
  assert.equal(r.readAll().length, 2);
  assert.equal(r.count(), 2);
  assert.equal(r.getLastRead()?.truncated, false);
  assert.deepEqual(r.readAll(), read.events);
  assert.equal(readTranscriptSummary(file).msgCount, 1);
});

test("large transcript: readAll degrades to a line-aligned tail, no partial JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-tx-tail-"));
  const file = join(dir, "transcript.jsonl");
  const totalEvents = 60;
  let body = "";
  for (let i = 1; i <= totalEvents; i++) {
    // ~180 bytes per line so a 900-byte window cuts mid-line.
    body += event("USER_INPUT", { text: `message-${String(i).padStart(3, "0")}-` + "x".repeat(120), i }, i);
  }
  writeFileSync(file, body, "utf-8");
  const totalBytes = Buffer.byteLength(body, "utf-8");

  await withTailEnv(900, () => {
    const r = new TranscriptReader(file);
    const read = r.readBounded();
    assert.equal(read.truncated, true);
    assert.ok(read.totalBytes === totalBytes);
    assert.ok(read.readBytes <= 900, `tail read must stay within window, got ${read.readBytes}`);
    assert.equal(read.omittedBytes, totalBytes - read.readBytes);
    assert.ok(read.omittedBytes > 0);
    assert.ok(read.events.length > 0 && read.events.length < totalEvents);
    // Every returned event must be a complete, parseable line (the partial first
    // line is skipped rather than corrupted).
    for (const e of read.events) assert.ok(String((e as any).payload?.text ?? "").startsWith("message-"));
    assert.ok(String((read.events[0] as any).payload.text).startsWith("message-0"), "first event starts at a line boundary");
    assert.ok(String((read.events.at(-1) as any).payload.text).includes("message-060"), "tail keeps the newest event");
    // readAll uses the same bounded read (default API); metadata is available.
    assert.deepEqual(r.readAll(), read.events);
    assert.equal(r.readBounded().truncated, true);
    assert.ok(r.count() >= totalEvents);
  });

  // Default window is 4MB; summary thresholds stay separate display bounds.
  assert.equal(TRANSCRIPT_LARGE_BYTES, 2 * 1024 * 1024);
  assert.equal(TRANSCRIPT_SUMMARY_EDGE_BYTES, 128 * 1024);
  assert.ok(TRANSCRIPT_REPLAY_TAIL_BYTES >= TRANSCRIPT_SUMMARY_EDGE_BYTES);
});

test("tail window inside one gigantic line yields zero events, never half a JSON line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-tx-giant-"));
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, event("USER_INPUT", { text: "G".repeat(5000) }, 1), "utf-8");
  await withTailEnv(512, () => {
    const read = new TranscriptReader(file).readBounded();
    assert.equal(read.truncated, true);
    assert.equal(read.events.length, 0);
    assert.ok(read.omittedBytes > 0);
  });
});

test("resume surfaces truncation as a warning and a system marker", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-tx-resume-"));
  const sessionsDir = join(home, "sessions");
  const sid = "sess-bound";
  const dir = join(sessionsDir, sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId: sid, createdAt: new Date().toISOString() }), "utf-8");
  let body = event("USER_INPUT", { text: "EARLY-QUESTION" }, 1) + event("LLM_RESPONSE_COMPLETE", { fullText: "early answer" }, 2);
  for (let i = 3; i <= 40; i++) {
    body += event(i % 2 === 1 ? "USER_INPUT" : "LLM_RESPONSE_COMPLETE", i % 2 === 1 ? { text: `later-${i}-` + "z".repeat(100) } : { fullText: `a-${i}-` + "y".repeat(100) }, i);
  }
  writeFileSync(join(dir, "transcript.jsonl"), body, "utf-8");

  await withTailEnv(900, () => {
    const rr = resumeSession(sid, sessionsDir, home);
    assert.equal(rr.success, true);
    assert.ok(rr.warnings.some((w) => /Transcript truncated: replayed/.test(w)), "warning must be surfaced");
    assert.equal(rr.messages[0].role, "system");
    assert.match(String(rr.messages[0].content), /Transcript truncated/);
    assert.ok(!rr.messages.some((m) => m.role === "user" && String(m.content).includes("EARLY-QUESTION")), "omitted head must not appear");
    assert.ok(rr.messages.some((m) => m.role === "user" && String(m.content).includes("later-39")), "tail user turn must replay");
  });
});

test("task-tree rebuild uses the bounded read and flags truncation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-tx-tree-"));
  const file = join(dir, "transcript.jsonl");
  let body = "";
  body += event("TOOL_CALL", { id: "old-plan", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["OLD"]) } }, 1);
  body += event("TOOL_RESULT", { toolCallId: "old-plan", success: true, output: "ok" }, 2);
  for (let i = 3; i <= 50; i++) {
    body += event("USER_INPUT", { text: `filler-${i}-` + "f".repeat(110) }, i);
  }
  body += event("TOOL_CALL", { id: "new-plan", name: "ouroboros:plan_tasks", args: { tasks: JSON.stringify(["NEW1", "NEW2"]) } }, 51);
  body += event("TOOL_RESULT", { toolCallId: "new-plan", success: true, output: "ok" }, 52);
  writeFileSync(file, body, "utf-8");

  await withTailEnv(900, () => {
    const tree = rebuildTaskTreeFromTranscript(file, "sess-bound");
    assert.equal(tree.transcriptTruncated, true);
    assert.ok((tree.transcriptOmittedBytes ?? 0) > 0);
    assert.deepEqual(tree.plan.map((p) => p.content), ["NEW1", "NEW2"]);
  });
  assert.deepEqual(rebuildTaskTreeFromTranscript(join(dir, "nope.jsonl"), "sess-x"), { plan: [], subtasks: [] });
});
