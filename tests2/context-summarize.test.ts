// =============================================================================
// Summary-compact (LLM 摘要压缩) + tool-result offload + session digest tests
//
// Run: npx tsx tests2/context-summarize.test.ts
// =============================================================================
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_HOME = mkdtempSync(join(tmpdir(), "ouroboros-test-"));
const PREV_DATA_HOME = process.env.OUROBOROS_DATA_HOME;
process.env.OUROBOROS_DATA_HOME = TEST_HOME;
after(() => {
  if (PREV_DATA_HOME === undefined) delete process.env.OUROBOROS_DATA_HOME;
  else process.env.OUROBOROS_DATA_HOME = PREV_DATA_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

import {
  checkAndCompress,
  summarizeHistory,
  findSafeBoundary,
} from "../src/context/compressor.js";
import { MemoryStorage } from "../src/memory/storage.js";
import type { FormattedMessage } from "../src/types/messages.js";

// ---- helpers ---------------------------------------------------------------

function toolChain(id: string, output: string): FormattedMessage[] {
  return [
    {
      role: "assistant",
      content: "calling tool",
      toolCalls: [{ id, type: "function", function: { name: "ouroboros_read", arguments: "{}" } }],
    } as any,
    { role: "tool", content: output, toolCallId: id, toolName: "ouroboros:read" } as any,
  ];
}

function buildHistory(turns: number): FormattedMessage[] {
  const msgs: FormattedMessage[] = [{ role: "system", content: "sys" }];
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: "user", content: `任务 ${i}: 请处理第 ${i} 件事` });
    msgs.push(...toolChain(`call-${i}`, `result-${i} `.repeat(10)));
    msgs.push({ role: "assistant", content: `完成第 ${i} 件事` });
  }
  return msgs;
}

// ---- findSafeBoundary ------------------------------------------------------

test("findSafeBoundary: never starts the kept tail on an orphaned tool result", () => {
  const msgs = buildHistory(10).filter((m) => m.role !== "system");
  const start = findSafeBoundary(msgs, 12);
  assert.notEqual(msgs[start].role, "tool", "kept tail must not open with a tool message");
});

test("findSafeBoundary: never starts on a user message right after an unresolved toolCalls assistant", () => {
  // Craft: ...assistant(+toolCalls) → user (chain results missing → unsafe start)
  const msgs: FormattedMessage[] = [
    { role: "user", content: "old" },
    {
      role: "assistant",
      content: "x",
      toolCalls: [{ id: "c1", type: "function", function: { name: "ouroboros_read", arguments: "{}" } }],
    } as any,
    { role: "user", content: "interrupted follow-up" },
    { role: "assistant", content: "answer" },
  ];
  // keepLast=2 would put the boundary on the user message at index 2 — unsafe.
  const start = findSafeBoundary(msgs, 2);
  assert.equal(start, 3, "boundary must slide forward past the unsafe user message");
});

// ---- summarizeHistory --------------------------------------------------------

test("summarizeHistory: no-op when history fits within keepLast", async () => {
  const msgs = buildHistory(2); // 1 system + 8 non-system
  const res = await summarizeHistory(msgs, async () => "摘要", { keepLast: 12 });
  assert.equal(res.summarizedCount, 0);
  assert.equal(res.messages.length, msgs.length);
  assert.equal(res.fallback, false);
});

test("summarizeHistory: old turns condensed into one summary system message, tail kept intact", async () => {
  const msgs = buildHistory(10); // 1 system + 40 non-system
  let promptSeen = "";
  const res = await summarizeHistory(msgs, async (text) => {
    promptSeen = text;
    return "用户目标: 处理十件事。已完成: 0-5。决定: 用 read 工具。";
  }, { keepLast: 12 });

  assert.ok(res.summarizedCount > 0, "some messages must be summarized");
  assert.equal(res.fallback, false);
  // structure: original system + summary system + kept tail
  assert.equal(res.messages[0].content, "sys");
  assert.equal(res.messages[1].role, "system");
  assert.match(res.messages[1].content, /已压缩为以下摘要/);
  assert.match(res.messages[1].content, /用户目标: 处理十件事/);
  // tail preserved verbatim
  const tail = res.messages.slice(2);
  const originalTail = msgs.slice(msgs.length - tail.length);
  assert.deepEqual(tail, originalTail);
  // boundary safety: first kept message is not an orphaned tool result
  assert.notEqual(tail[0].role, "tool");
  // the summarizer received the old turns' content
  assert.match(promptSeen, /任务 0/);
});

test("summarizeHistory: summarizer failure falls back to snip (never worse than before)", async () => {
  const msgs = buildHistory(10);
  const res = await summarizeHistory(msgs, async () => { throw new Error("LLM down"); }, { keepLast: 12 });
  assert.equal(res.fallback, true);
  assert.ok(res.summarizedCount > 0, "snip must still drop old messages");
  assert.ok(res.messages.length < msgs.length, "result must be smaller than input");
  assert.match(String(res.messages[1].content), /Context compressed/);
});

test("summarizeHistory: empty summary string also falls back to snip", async () => {
  const msgs = buildHistory(10);
  const res = await summarizeHistory(msgs, async () => "   ", { keepLast: 12 });
  assert.equal(res.fallback, true);
});

// ---- checkAndCompress: blob offload ------------------------------------------

test("checkAndCompress: truncated tool result is offloaded to blobs/ with a readable pointer", () => {
  const blobs = mkdtempSync(join(tmpdir(), "ouroboros-blobs-"));
  const bigOutput = "X".repeat(20000);
  const msgs: FormattedMessage[] = [
    { role: "system", content: "sys" },
    { role: "tool", content: bigOutput, toolCallId: "call-99", toolName: "ouroboros:bash" } as any,
  ];
  const res = checkAndCompress(msgs, 100, 1_000_000, 0.99, { offloadDir: blobs });
  assert.equal(res.compressed, true);
  const out = res.messages[1].content;
  assert.ok(out.length < bigOutput.length, "content must be truncated");
  assert.match(out, /完整输出已保存至/);
  const files = readdirSync(blobs);
  assert.equal(files.length, 1);
  assert.match(files[0], /blob-call-99\.txt/);
  assert.equal(readFileSync(join(blobs, files[0]), "utf-8"), bigOutput, "blob holds the FULL original");
});

test("checkAndCompress: without offloadDir behaves exactly as before (no pointer)", () => {
  const msgs: FormattedMessage[] = [
    { role: "tool", content: "Y".repeat(20000), toolCallId: "c1", toolName: "ouroboros:bash" } as any,
  ];
  const res = checkAndCompress(msgs, 100, 1_000_000, 0.99);
  assert.equal(res.compressed, true);
  assert.doesNotMatch(res.messages[0].content, /完整输出已保存至/);
});

// ---- MemoryStorage.writeSessionDigest ----------------------------------------

test("writeSessionDigest: archives to digests.jsonl AND lands a queryable 会话摘要 memory entity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = new MemoryStorage(dir);
  storage.writeSessionDigest({
    sessionId: "20260905-120000-abcd",
    summary: "完成了压缩管线改造，接入了摘要压缩。",
    openTasks: ["补压缩测试", "更新 README"],
  });

  // 1. append-only archive
  const digestPath = join(storage.projectDir, "digests.jsonl");
  assert.ok(existsSync(digestPath), "digests.jsonl must exist");
  const lines = readFileSync(digestPath, "utf-8").split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.sessionId, "20260905-120000-abcd");
  assert.deepEqual(record.openTasks, ["补压缩测试", "更新 README"]);

  // 2. retrievable through the EXISTING keyword query (retrieval untouched)
  const hits = storage.query("会话摘要 未完成任务", 5);
  assert.ok(hits.length > 0, "digest must surface via keyword query");
  assert.equal(hits[0].category, "session_digest");
  assert.match(hits[0].fact, /补压缩测试/);

  // 3. bigram match also works with the single keyword an agent would use
  assert.ok(storage.query("会话摘要", 5).length > 0);
});

test("writeSessionDigest: same sessionId dedupes — archive keeps only the latest, memory entity is replaced", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-digest-dedup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = new MemoryStorage(dir);
  storage.writeSessionDigest({ sessionId: "sess-A", summary: "第一版摘要", openTasks: ["旧任务"] });
  storage.writeSessionDigest({ sessionId: "sess-A", summary: "第二版摘要", openTasks: [] });
  storage.writeSessionDigest({ sessionId: "sess-B", summary: "另一个会话", openTasks: [] });

  // Archive: one line per session, sess-A holding the NEWEST digest.
  const lines = readFileSync(join(storage.projectDir, "digests.jsonl"), "utf-8").split("\n").filter(Boolean);
  assert.equal(lines.length, 2, "pinned-session restarts must not accumulate archive lines");
  const recA = lines.map((l) => JSON.parse(l)).find((r) => r.sessionId === "sess-A");
  assert.match(recA.summary, /第二版摘要/);

  // Memory tier: only ONE session_digest entity per session, and it's the new one.
  const digests = storage.query("会话摘要", 20).filter((m) => m.category === "session_digest");
  const forA = digests.filter((m) => m.source.sessionId === "sess-A");
  assert.equal(forA.length, 1, "old digest entity must be tombstoned");
  assert.match(forA[0].fact, /第二版摘要/);
  assert.doesNotMatch(forA[0].fact, /旧任务/);
});

test("writeSessionDigest: retention caps — archive ≤ DIGEST_ARCHIVE_MAX, entities ≤ DIGEST_ENTITY_MAX", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-digest-retention-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = new MemoryStorage(dir);
  const total = MemoryStorage.DIGEST_ARCHIVE_MAX + 5; // exceed both caps
  for (let i = 0; i < total; i++) {
    storage.writeSessionDigest({ sessionId: `sess-${i}`, summary: `摘要${i}`, openTasks: [] });
  }

  // Archive capped at DIGEST_ARCHIVE_MAX, keeping the NEWEST records.
  const lines = readFileSync(join(storage.projectDir, "digests.jsonl"), "utf-8").split("\n").filter(Boolean);
  assert.equal(lines.length, MemoryStorage.DIGEST_ARCHIVE_MAX);
  const keptIds = lines.map((l) => JSON.parse(l).sessionId);
  assert.ok(keptIds.includes(`sess-${total - 1}`), "newest record must survive");
  assert.ok(!keptIds.includes("sess-0"), "oldest record must be evicted");

  // Working memory capped at DIGEST_ENTITY_MAX session_digest entities.
  const digests = storage.query("会话摘要", total + 5).filter((m) => m.category === "session_digest");
  assert.ok(digests.length <= MemoryStorage.DIGEST_ENTITY_MAX, `expected ≤ ${MemoryStorage.DIGEST_ENTITY_MAX}, got ${digests.length}`);
  // The most recent session's entity must be among the survivors.
  assert.ok(digests.some((m) => m.source.sessionId === `sess-${total - 1}`));
});

// ---- summarizeHistory: total payload cap -------------------------------------

test("summarizeHistory: oversized old segment is capped (head + tail kept, middle marked omitted)", async () => {
  const msgs: FormattedMessage[] = [{ role: "system", content: "sys" }];
  // 80 turns × ~3000 chars each ≈ 240k chars of old conversation — way over the cap.
  for (let i = 0; i < 80; i++) {
    msgs.push({ role: "user", content: `第${i}轮 ` + "需".repeat(3000) });
    msgs.push({ role: "assistant", content: `答${i} ` + "复".repeat(3000) });
  }
  let promptSeen = "";
  const res = await summarizeHistory(msgs, async (text) => {
    promptSeen = text;
    return "摘要";
  }, { keepLast: 12, totalCap: 60_000 });

  assert.equal(res.fallback, false);
  assert.ok(promptSeen.length < 62_000, `payload must be capped, got ${promptSeen.length}`);
  assert.match(promptSeen, /中间 \d+ 条已省略/, "omitted middle must be marked");
  assert.match(promptSeen, /第0轮/, "head (early goals) kept");
  assert.match(promptSeen, /第7\d轮/, "tail (recent decisions) kept");
});
