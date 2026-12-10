// =============================================================================
// Prefix-stability regression: per-turn runtime data (time, memory, inbox,
// recent note) must live AFTER history, not in the provider prefix. Within one
// task the system prompt must be byte-identical across turns; starting a new
// task may legitimately change the goal block.
// Run: npx tsx --test tests2/prefix-stability.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-prefix-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {} };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

test("prefix: dynamic data stays out of the system prompt; same-task turns hash identically", async () => {
  seam.resetHistory();
  seam.setTodos([]);
  seam.setCtxWin(10_000_000);
  seam.setThinking("disabled");

  const prompts: any[] = [];
  const hashes: string[] = [];
  seam.setDeps({
    provider: {
      call: (params: any) => {
        prompts.push({
          systemPrompt: params.systemPrompt,
          thinking: params.thinking,
          messages: (params.messages ?? []).map((m: any) => ({ ...m })),
        });
        hashes.push(String(seam.lastPrefixHash()));
        return (async function* () {
          yield { type: "text_delta", delta: "ok" };
        })();
      },
    },
    toolRegistry: emptyRegistry,
    toolExecutor: fakeExec,
    memoryStorage: fakeMem,
  });

  await seam.queryLoop("task alpha");
  await seam.queryLoop("继续");
  await seam.queryLoop("task beta"); // new goal: the prefix is allowed to change

  // Same task (turn 1 → continuation turn 2): byte-identical prefix.
  assert.equal(hashes[0], hashes[1], "same task must keep one prefix hash");
  assert.notEqual(hashes[1], hashes[2], "a new task changes the goal block");

  const sp1 = String(prompts[0]?.systemPrompt ?? "");
  assert.equal(prompts[0]?.thinking, "disabled", "queryLoop must pass the configured thinking mode");
  assert.ok(!sp1.includes("Current time:"), "time must not be in the prefix");
  assert.ok(!sp1.includes("DYNAMIC CONTEXT"), "dynamic block must not be in the prefix");
  assert.ok(!sp1.includes("## Relevant Memories"), "memory must not be in the prefix");

  for (const p of prompts) {
    const msgs = p.messages as any[];
    const dynamic = msgs.find((m: any) => String(m.content ?? "").includes("DYNAMIC CONTEXT"));
    assert.ok(dynamic, "a dynamic context block must be present");
    assert.equal(dynamic.role, "user");
    // It must sit immediately before the current input (i.e. after history).
    const idx = msgs.indexOf(dynamic);
    assert.equal(idx, msgs.length - 2, "dynamic block must be the second-to-last message");
  }
});
