// =============================================================================
// P1 transcript boundary adversarial tests.
//
// Contract: docs/transcript-gc-contract.md.
//   - a tail window that starts exactly after a newline keeps the complete first line;
//   - mid-line cuts skip the partial line; UTF-8/CRLF survive;
//   - resume returns self-consistent history at TOOL_CALL/TOOL_RESULT boundaries
//     (no orphan tool messages / unresolved tool_calls), with the truncation marker;
//   - exact threshold = full read; append after a read is picked up next time.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptReader } from "../src/session/transcript-reader.js";
import { resumeSession } from "../src/session/resume.js";
import { TRANSCRIPT_TAIL_ENV } from "../src/session/transcript-io.js";

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, eol = "\n"): string {
  seq++;
  return JSON.stringify({
    eventId: `e-${seq}`,
    type,
    timestamp: Date.now(),
    sessionId: "sess-p1",
    causalChainId: "c",
    payload,
  }) + eol;
}

function offsetsOf(lines: string[]): { offsets: number[]; total: number } {
  const offsets: number[] = [];
  let pos = 0;
  for (const l of lines) { offsets.push(pos); pos += Buffer.byteLength(l, "utf-8"); }
  return { offsets, total: pos };
}

async function withTailEnv<T>(bytes: number, fn: () => T | Promise<T>): Promise<T> {
  const old = process.env[TRANSCRIPT_TAIL_ENV];
  process.env[TRANSCRIPT_TAIL_ENV] = String(bytes);
  try { return await fn(); } finally {
    if (old === undefined) delete process.env[TRANSCRIPT_TAIL_ENV];
    else process.env[TRANSCRIPT_TAIL_ENV] = old;
  }
}

function writeSession(home: string, sid: string): string {
  const dir = join(home, "sessions", sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId: sid, createdAt: new Date().toISOString() }), "utf-8");
  return dir;
}

test("exact line-boundary tail keeps the first complete line (omittedBytes exact)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-p1-boundary-"));
  const file = join(dir, "transcript.jsonl");
  const lines = Array.from({ length: 40 }, (_, i) => ev("USER_INPUT", { text: `line-${String(i).padStart(2, "0")}-` + "x".repeat(80) }));
  const { offsets, total } = offsetsOf(lines);
  writeFileSync(file, lines.join(""), "utf-8");
  const k = 20;
  const tailBytes = total - offsets[k];
  assert.ok(tailBytes >= 256, "fixture tail window must respect the min window");

  await withTailEnv(tailBytes, () => {
    const r = new TranscriptReader(file).readBounded();
    assert.equal(r.truncated, true);
    assert.equal(r.omittedBytes, offsets[k], "omitted bytes must end exactly at the first kept line");
    assert.equal(r.events.length, 40 - k);
    assert.ok(String((r.events[0] as any).payload.text).startsWith("line-20-"), "line at the window start must not be dropped");
    assert.ok(String((r.events.at(-1) as any).payload.text).startsWith("line-39-"));
  });
});

test("mid-line cut + Chinese UTF-8 + CRLF: skip the partial line, keep exact text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-p1-utf8-"));
  const file = join(dir, "transcript.jsonl");
  const lines = Array.from({ length: 30 }, (_, i) => ev("USER_INPUT", { text: `中文内容-${i}-` + "汉".repeat(25) }, "\r\n"));
  const { offsets, total } = offsetsOf(lines);
  writeFileSync(file, lines.join(""), "utf-8");
  const k = 12;
  const startOffset = offsets[k] - 4; // inside the previous line
  const tailBytes = total - startOffset;

  await withTailEnv(tailBytes, () => {
    const r = new TranscriptReader(file).readBounded();
    assert.equal(r.truncated, true);
    assert.equal(r.events.length, 30 - k);
    assert.equal(r.omittedBytes, offsets[k], "partial first line + earlier bytes are omitted");
    const first = String((r.events[0] as any).payload.text);
    assert.ok(first.startsWith("中文内容-12-"));
    assert.ok(!first.includes("\uFFFD"), "no replacement characters from a broken UTF-8 boundary");
    assert.ok(!JSON.stringify(r.events).includes("\uFFFD"));
  });
});

test("file exactly at the window threshold reads in full; appends are seen on the next read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-p1-threshold-"));
  const file = join(dir, "transcript.jsonl");
  const lines = Array.from({ length: 10 }, (_, i) => ev("USER_INPUT", { text: `threshold-${i}-` + "t".repeat(20) }));
  const { total } = offsetsOf(lines);
  writeFileSync(file, lines.join(""), "utf-8");

  await withTailEnv(total, () => {
    const r = new TranscriptReader(file).readBounded();
    assert.equal(r.truncated, false, "size == maxBytes is not truncated");
    assert.equal(r.readBytes, total);
    assert.equal(r.events.length, 10);
  });

  await withTailEnv(total - 100, () => {
    const reader = new TranscriptReader(file);
    const r1 = reader.readBounded();
    assert.equal(r1.truncated, true);
    const before = r1.events.length;
    appendFileSync(file, ev("USER_INPUT", { text: "appended-later" }), "utf-8");
    const r2 = reader.readBounded();
    assert.equal(r2.truncated, true);
    assert.ok(r2.events.length >= before, "appending grows the visible tail, never corrupts it");
    assert.ok(String((r2.events.at(-1) as any).payload.text).includes("appended-later"));
    assert.ok(r2.events.every((e) => e && typeof (e as any).type === "string"));
  });
});

test("resume at a TOOL_RESULT boundary drops the orphan tool message and keeps the truncation marker", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-orphan-"));
  const sid = "sess-orphan";
  const dir = writeSession(home, sid);
  const lines = [
    ev("USER_INPUT", { text: "early question" }),
    ev("TOOL_CALL", { id: "tc1", name: "ouroboros:read", args: { path: "x" } }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "calling tool" }),
    ev("TOOL_RESULT", { toolCallId: "tc1", name: "read", success: true, output: "tool output" }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "final answer" }),
  ];
  const { offsets, total } = offsetsOf(lines);
  writeFileSync(join(dir, "transcript.jsonl"), lines.join(""), "utf-8");
  const tailBytes = total - offsets[3]; // starts at TOOL_RESULT

  await withTailEnv(tailBytes, () => {
    const rr = resumeSession(sid, join(home, "sessions"), home);
    assert.equal(rr.success, true);
    assert.ok(rr.warnings.some((w) => /Transcript truncated/.test(w)));
    assert.equal(rr.messages[0].role, "system");
    assert.match(String(rr.messages[0].content), /Transcript truncated/);
    assert.equal(rr.messages.some((m) => m.role === "tool"), false, "orphan TOOL_RESULT must not be returned");
    assert.equal(rr.messages.some((m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0), false, "no unresolved tool_calls");
    assert.ok(rr.messages.some((m) => m.role === "assistant" && String(m.content).includes("final answer")));
  });
});

test("resume keeps a complete TOOL_CALL + TOOL_RESULT pair when the window starts at the call", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-pair-"));
  const sid = "sess-pair";
  const dir = writeSession(home, sid);
  const lines = [
    ev("USER_INPUT", { text: "early" }),
    ev("TOOL_CALL", { id: "tc1", name: "ouroboros:read", args: { path: "x" } }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "calling tool" }),
    ev("TOOL_RESULT", { toolCallId: "tc1", name: "read", success: true, output: "tool output" }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "final answer" }),
  ];
  const { offsets, total } = offsetsOf(lines);
  writeFileSync(join(dir, "transcript.jsonl"), lines.join(""), "utf-8");
  const tailBytes = total - offsets[1]; // starts at TOOL_CALL

  await withTailEnv(tailBytes, () => {
    const rr = resumeSession(sid, join(home, "sessions"), home);
    const assistant = rr.messages.find((m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0);
    assert.ok(assistant, "complete call keeps the assistant tool_calls");
    assert.equal(assistant!.toolCalls![0].id, "tc1");
    assert.ok(rr.messages.some((m) => m.role === "tool" && m.toolCallId === "tc1"));
  });
});

test("resume strips unresolved tool_calls from an interrupted turn even without truncation", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-p1-unresolved-"));
  const sid = "sess-unresolved";
  const dir = writeSession(home, sid);
  const lines = [
    ev("USER_INPUT", { text: "interrupted" }),
    ev("TOOL_CALL", { id: "tc1", name: "ouroboros:read", args: { path: "x" } }),
    ev("LLM_RESPONSE_COMPLETE", { fullText: "about to call a tool" }),
    // intentionally no TOOL_RESULT
  ];
  writeFileSync(join(dir, "transcript.jsonl"), lines.join(""), "utf-8");
  const rr = resumeSession(sid, join(home, "sessions"), home);
  const asst = rr.messages.find((m) => m.role === "assistant" && String(m.content).includes("about to call a tool"));
  assert.ok(asst);
  assert.equal(asst!.toolCalls, undefined, "unresolved tool_calls are stripped by resume");
  assert.equal(rr.messages.some((m) => m.role === "tool"), false);
});
