// Durable rewind: checkpoint records transcript boundary; rewind truncates
// post-checkpoint events so resume/restart no longer replays old turns; files
// are explicitly NOT restored (warning).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CheckpointManager } from "../src/session/checkpoint.js";
import { TranscriptWriter } from "../src/session/transcript.js";
import { rewindTo } from "../src/session/rewind.js";
import { resumeSession } from "../src/session/resume.js";
import { EventBus } from "../src/bus/event-bus.js";

function ev(type: string, payload: any, sessionId: string) {
  return { eventId: randomUUID(), type, timestamp: performance.now(), sessionId, causalChainId: randomUUID(), payload } as any;
}

test("durable rewind truncates transcript to checkpoint boundary; resume no longer replays old turns", () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-rewind-durable-"));
  const sessionsDir = join(base, "sessions");
  const sessionId = "sess-rewind-durable";
  const dir = join(sessionsDir, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId, createdAt: new Date().toISOString() }), "utf-8");
  const writer = new TranscriptWriter(join(dir, "transcript.jsonl"));
  const mgr = new CheckpointManager(dir);
  const bus = new EventBus(sessionId);
  try {
    writer.append(ev("USER_INPUT", { text: "first", raw: "first" }, sessionId));
    writer.append(ev("LLM_RESPONSE_COMPLETE", { fullText: "hi", finishReason: "stop" }, sessionId));
    const checkpoint = mgr.create({
      messages: [{ role: "user", content: "first" }, { role: "assistant", content: "hi" }] as any,
      sharedState: { k: 1 }, budgets: {}, label: "boundary", transcriptLineCount: writer.count,
    });
    assert.equal(checkpoint.transcriptLineCount, 2);

    writer.append(ev("USER_INPUT", { text: "second", raw: "second" }, sessionId));
    writer.append(ev("LLM_RESPONSE_COMPLETE", { fullText: "there", finishReason: "stop" }, sessionId));
    writer.append(ev("USER_INPUT", { text: "third", raw: "third" }, sessionId));
    assert.equal(writer.count, 5);

    const stateRef = { contentLines: [] as string[], sharedState: {} as Record<string, unknown>, messages: [] as any[] };
    const res = rewindTo(checkpoint.checkpointId, mgr, bus, writer, sessionId, stateRef);
    assert.equal(res.success, true);
    assert.equal(res.durable, true, "checkpoint has a boundary → durable");
    assert.equal(res.filesRestored, 0, "files are never restored by rewind");
    assert.ok(res.transcriptBackupPath && existsSync(res.transcriptBackupPath), "pre-rewind transcript backup must exist");
    const backupText = readFileSync(res.transcriptBackupPath!, "utf-8");
    assert.ok(backupText.includes("second") && backupText.includes("third"), "backup keeps discarded post-checkpoint turns for recovery");
    assert.deepEqual(stateRef.messages.map((m) => m.content), ["first", "hi"]);
    assert.equal(stateRef.sharedState.k, 1);

    const lines = readFileSync(join(dir, "transcript.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, 3, "2 boundary events + 1 rewind audit event");
    assert.deepEqual(lines.map((e) => e.type), ["USER_INPUT", "LLM_RESPONSE_COMPLETE", "STATE_CHANGE"]);
    assert.ok(!lines.some((e) => JSON.stringify(e).includes("second")), "post-checkpoint events removed");
    assert.ok(!lines.some((e) => JSON.stringify(e).includes("third")));

    const resumed = resumeSession(sessionId, sessionsDir, base);
    assert.equal(resumed.success, true, resumed.error);
    const contents = resumed.messages.map((m: any) => String(m.content));
    assert.ok(contents.some((c) => c === "first"));
    assert.ok(contents.some((c) => c === "hi"));
    assert.ok(!contents.some((c) => c.includes("second") || c.includes("third")), "restart must not resurrect rewound turns");
    assert.ok(contents.some((c) => c.includes("Session rewound")));
  } finally {
    try { writer.close(); } catch {}
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("legacy checkpoint without boundary is memory-only and warns; files-not-restored warning", () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-rewind-legacy-"));
  const dir = join(base, "sess");
  mkdirSync(dir, { recursive: true });
  const writer = new TranscriptWriter(join(dir, "transcript.jsonl"));
  const mgr = new CheckpointManager(dir);
  const bus = new EventBus("sess-legacy");
  try {
    writer.append(ev("USER_INPUT", { text: "keep", raw: "keep" }, "sess-legacy"));
    const c1 = mgr.create({ messages: [{ role: "user", content: "keep" }] as any, sharedState: {}, budgets: {}, label: "legacy" });
    writer.append(ev("USER_INPUT", { text: "after", raw: "after" }, "sess-legacy"));
    const r1 = rewindTo(c1.checkpointId, mgr, bus, writer, "sess-legacy", { contentLines: [], sharedState: {}, messages: [] });
    assert.equal(r1.success, true);
    assert.equal(r1.durable, false);
    assert.match(r1.warning || "", /legacy checkpoint/);
    const afterLegacy = readFileSync(join(dir, "transcript.jsonl"), "utf-8").split("\n").filter(Boolean);
    assert.ok(afterLegacy.some((l) => l.includes("after")), "legacy checkpoint cannot truncate unknown boundary");

    writer.append(ev("USER_INPUT", { text: "files", raw: "files" }, "sess-legacy"));
    const c2 = mgr.create({ messages: [{ role: "user", content: "keep" }] as any, sharedState: {}, budgets: {}, label: "files", modifiedFiles: ["a.txt", "b.txt"], transcriptLineCount: writer.count });
    writer.append(ev("USER_INPUT", { text: "post", raw: "post" }, "sess-legacy"));
    const r2 = rewindTo(c2.checkpointId, mgr, bus, writer, "sess-legacy", { contentLines: [], sharedState: {}, messages: [] });
    assert.equal(r2.durable, true);
    assert.equal(r2.filesRestored, 0);
    assert.deepEqual(r2.modifiedFiles, ["a.txt", "b.txt"]);
    assert.match(r2.warning || "", /NOT rolled back|NOT restored/);
  } finally {
    try { writer.close(); } catch {}
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("transcript rewind backups are bounded (keep newest 5)", () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-rewind-bak-"));
  const writer = new TranscriptWriter(join(base, "transcript.jsonl"));
  try {
    for (let i = 0; i < 3; i++) writer.append(ev("USER_INPUT", { text: `e${i}`, raw: `e${i}` }, "sess-bak"));
    for (let i = 0; i < 7; i++) writer.truncateTo(1);
    const backups = readdirSync(base).filter((n) => n.startsWith("transcript.jsonl.rewind-") && n.endsWith(".bak"));
    assert.equal(backups.length, 5, `expected 5 retained backups, got ${backups.length}`);
    assert.equal(writer.count, 1);
  } finally {
    try { writer.close(); } catch {}
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});
