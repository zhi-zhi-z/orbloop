// =============================================================================
// MemoryExtractor tests — the heuristic extractor that turns a finished task
// into long-term memory entries (corrections / project setup / preferences /
// code style).
//
// The original CLI had no dedicated test file for src/memory/extractor.ts; this
// one fills that gap. It uses a recording fake storage so the assertions are
// about what would be written, not about JSONL layout (that is covered by
// memory-storage.test.ts).
//
// Run: npx tsx --test tests2/memory-extractor.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryExtractor, type ExtractionContext } from "../src/memory/extractor.js";
import type { MemoryStorage } from "../src/memory/storage.js";
import type { MemoryEntity } from "../src/types/memory.js";

type WriteParams = Parameters<MemoryStorage["write"]>[0];

function recordingStorage() {
  const writes: WriteParams[] = [];
  const storage = {
    write(params: WriteParams): MemoryEntity {
      writes.push(params);
      return {
        id: `mem-${writes.length}`,
        fact: params.fact,
        category: params.category,
        scope: params.scope,
        source: params.source,
        confidence: params.confidence,
        timestamp: 1,
        accessCount: 0,
        lastAccessed: 1,
        ttl: params.ttl,
      };
    },
  } as unknown as MemoryStorage;
  return { storage, writes };
}

function context(over: Partial<ExtractionContext> = {}): ExtractionContext {
  return {
    taskDescription: "set up the project",
    userInput: "",
    workerResult: "",
    agentId: "worker-1",
    sessionId: "sess-1",
    ...over,
  };
}

test("extract: user correction becomes a high-confidence session memory", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-1");

  const n = extractor.extract(context({ userInput: "不对，应该用 pnpm" }));

  assert.equal(n, 1);
  const w = writes[0];
  assert.equal(w.category, "correction");
  assert.equal(w.confidence, "auto_high");
  assert.equal(w.scope, "session:sess-1");
  assert.match(w.fact, /^用户纠正: /);
  assert.match(w.fact, /pnpm/);
  assert.deepEqual(w.source, { agentId: "worker-1", sessionId: "sess-1" });
});

test("extract: project setup facts come from user input and worker output", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-2");

  const n = extractor.extract(
    context({
      userInput: "这个项目使用 TypeScript",
      workerResult: "package manager: pnpm",
    }),
  );

  assert.equal(n, 2);
  assert.deepEqual(
    writes.map((w) => w.category),
    ["project_setup", "project_setup"],
  );
  assert.ok(writes.some((w) => /TypeScript/.test(w.fact)));
  assert.ok(writes.some((w) => /pnpm/.test(w.fact)));
  assert.ok(writes.every((w) => w.scope === "project:sess-2"));
  assert.ok(writes.every((w) => w.confidence === "auto_medium"));
});

test("extract: explicit 记住 goes global + user_confirmed", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-3");

  // 用只命中「记住」这一条规则的句子：带「我喜欢」的句子会同时命中
  // `(?:我|I)\s*(?:更|prefer|喜欢|习惯)`，那是另一条（session 级）记忆。
  const n = extractor.extract(context({ userInput: "记住：回复要简洁" }));

  assert.equal(n, 1);
  assert.equal(writes[0].category, "user_preference");
  assert.equal(writes[0].scope, "global");
  assert.equal(writes[0].confidence, "user_confirmed");
  assert.equal(writes[0].fact, "回复要简洁");
});

test("extract: 我喜欢… is a session-level preference (and may overlap 记住)", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-3b");

  extractor.extract(context({ userInput: "我喜欢简洁的回复" }));

  assert.equal(writes.length, 1);
  assert.equal(writes[0].scope, "session:sess-3b");
  assert.equal(writes[0].confidence, "auto_medium");
  assert.equal(writes[0].fact, "简洁的回复");
});

test("extract: code style is read from the worker result only", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-4");

  const n = extractor.extract(
    context({ workerResult: "缩进：2 空格；引号：single；分号：never" }),
  );

  assert.equal(n, 3);
  assert.ok(writes.every((w) => w.category === "coding_style"));
  assert.ok(writes.every((w) => w.scope === "project:sess-4"));
  assert.ok(writes.every((w) => w.confidence === "auto_low"));
  assert.ok(writes.some((w) => w.fact === "缩进: 2空格"));
  assert.ok(writes.some((w) => w.fact === "引号风格: single"));
  assert.ok(writes.some((w) => w.fact === "分号: never"));
});

test("extract: empty context writes nothing", () => {
  const { storage, writes } = recordingStorage();
  const extractor = new MemoryExtractor(storage, "sess-5");

  assert.equal(extractor.extract(context()), 0);
  assert.equal(writes.length, 0);
});
