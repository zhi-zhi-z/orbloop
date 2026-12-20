// =============================================================================
// SubtaskRegistry extra-tool grant — regression for the "delegate stays running"
// report. A coordinator calling delegate(task, tools="ouroboros:bash,…") must
// actually put bash (a dangerous tool, filtered out of the read-only default
// set) into the worker's schema; otherwise the worker spins calling the LLM and
// can never execute the requested shell work.
//
// Run: npx tsx --test tests/subtasks.test.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SubtaskRegistry } from "../src/orchestration/subtasks.js";

// OpenAI-shaped tool builders that mirror workerToolDefs' read-only filtering:
// the DEFAULT set carries no dangerous tools; explicit extras resolve from the
// full registry and may include dangerous ones.
const READONLY_FQNS = ["ouroboros:view", "ouroboros:ls"];
const FULL = new Map<string, boolean>([
  ["ouroboros:view", false],
  ["ouroboros:ls", false],
  ["ouroboros:bash", true], // dangerous — absent from the read-only default set
  ["ouroboros:write", true],
]);
const shape = (fqn: string) => ({
  name: fqn.replace(/:/g, "_"),
  description: fqn,
  parameters: { type: "object", properties: {}, required: [] as string[] },
});
const defaultWorkerTools = () => READONLY_FQNS.map(shape);
const extraWorkerTools = (fqns: string[]) =>
  fqns.filter((f) => FULL.has(f)).map(shape);

/** Poll until the ticket leaves "running" (bounded — the fake is instant). */
async function waitTerminal(reg: SubtaskRegistry, ticket: string): Promise<any> {
  let s = reg.poll(ticket)!;
  for (let i = 0; i < 100 && s.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 5));
    s = reg.poll(ticket)!;
  }
  return s;
}

test("delegate with tools='ouroboros:bash' puts bash in the worker's schema and executes it", async () => {
  const seenSchemas: any[][] = [];
  const seenExec: Array<[string, any]> = [];
  let calls = 0;

  const registry = new SubtaskRegistry({
    provider: () => ({
      call: async function* (opts: any) {
        seenSchemas.push(opts.tools ?? []);
        calls++;
        if (calls === 1) {
          yield { type: "tool_use_stop", id: "tc-bash", name: "ouroboros_bash", parsedArgs: { command: "ls -l" } };
          yield { type: "usage", totalTokens: 10, promptTokens: 5, completionTokens: 5 };
        } else {
          yield { type: "text_delta", delta: "任务完成：已列出目录。" };
          yield { type: "usage", totalTokens: 20, promptTokens: 10, completionTokens: 10 };
        }
      },
    }),
    buildWorkerTools: () => defaultWorkerTools(),
    buildExtraTools: (fqns) => extraWorkerTools(fqns),
    executeTool: async (fqn, args) => {
      seenExec.push([fqn, args]);
      return { success: true, output: "file list", error: "" };
    },
    systemPromptFor: (task) => `task: ${task}`,
  });

  const ticket = registry.spawn("用 bash 列目录", ["ouroboros:bash"])!;
  const s = await waitTerminal(registry, ticket);

  assert.equal(s.status, "completed", "worker finishes once it can act");
  const names = (seenSchemas[0] ?? []).map((t: any) => t.name);
  assert.ok(names.includes("ouroboros_bash"), `granted bash IS in the schema (got: ${names.join(",")})`);
  assert.equal(seenExec.length, 1, "worker executed the granted tool once");
  assert.equal(seenExec[0][0], "ouroboros:bash", "executed FQN is ouroboros:bash");
  assert.deepEqual(seenExec[0][1], { command: "ls -l" });
});

test("default worker (no tools=) never sees a dangerous tool", async () => {
  const seenSchemas: any[][] = [];
  const registry = new SubtaskRegistry({
    provider: () => ({
      call: async function* (opts: any) {
        seenSchemas.push(opts.tools ?? []);
        yield { type: "text_delta", delta: "纯只读结论。" };
        yield { type: "usage", totalTokens: 5, promptTokens: 3, completionTokens: 2 };
      },
    }),
    buildWorkerTools: () => defaultWorkerTools(),
    buildExtraTools: (fqns) => extraWorkerTools(fqns), // would grant bash if asked
    executeTool: async () => ({ success: true, output: "", error: "" }),
    systemPromptFor: () => "task",
  });

  const ticket = registry.spawn("只读任务")!;
  const s = await waitTerminal(registry, ticket);

  assert.equal(s.status, "completed");
  const names = (seenSchemas[0] ?? []).map((t: any) => t.name);
  assert.ok(!names.includes("ouroboros_bash"), "dangerous tools must stay out of the default schema");
  assert.ok(names.includes("ouroboros_ls"), "read-only tools remain available");
});

// The worker slot's model string must reach the wire: SubtaskRegistry deps now
// carry an optional lazy `model` accessor (repl threads workerModelName) that the
// worker passes as LlmCallParams.model. Regression for "delegated subtasks ran on
// the coordinator's models[0] regardless of a Worker override".
test("worker passes the deps model accessor onto every provider call", async () => {
  const seenModels: Array<string | undefined> = [];
  const registry = new SubtaskRegistry({
    provider: () => ({
      async *call(opts: any) {
        seenModels.push(opts.model);
        yield { type: "text_delta", delta: "done" };
      },
    }),
    model: () => "deepseek-worker-pro",
    buildWorkerTools: () => [],
    executeTool: async () => ({ success: true, output: "" }),
    systemPromptFor: () => "task",
  });

  const ticket = registry.spawn("worker-slot task")!;
  const s = await waitTerminal(registry, ticket);
  assert.equal(s.status, "completed");
  assert.deepEqual(seenModels, ["deepseek-worker-pro"], "resolved worker-slot model sent on the wire");
});

// Per-ticket budget opts: a workflow step worker (spawn 4th arg) may raise the
// turn budget past the registry default — the ouroboros:delegate tool keeps the
// tight default. Regression for "worker reached its turn budget (6 turns)".
test("spawn opts override the default turn budget", async () => {
  const calls: any[] = [];
  const alwaysTools = () => ({
    async *call(opts: any): AsyncGenerator<any> {
      calls.push(opts);
      yield { type: "tool_use_stop", id: "tc-" + calls.length, name: "ouroboros_ls", parsedArgs: {} };
      yield { type: "usage", totalTokens: 5, promptTokens: 3, completionTokens: 2 };
    },
  });
  const reg = new SubtaskRegistry({
    provider: alwaysTools, // never completes — always asks for a tool
    buildWorkerTools: () => [shape("ouroboros:ls")],
    executeTool: async () => ({ success: true, output: "ok" }),
    systemPromptFor: (t) => t,
  });
  // default budget would be 6 turns; per-ticket opts pin it to 2
  const ticket = reg.spawn("list", [], undefined, { maxTurns: 2 })!;
  const s = await waitTerminal(reg, ticket);
  assert.equal(s.status, "failed");
  assert.ok(calls.length === 2, `worker stopped after opts.maxTurns turns (got ${calls.length})`);
  assert.ok((s.error || "").includes("turn budget (2 turns)"), `budget message names the override: ${s.error}`);
});

// ---- 侦察子代理（scout 人格） ------------------------------------------------

const instant = (seen: any[]) => ({
  async *call(opts: any): AsyncGenerator<any> {
    seen.push(opts);
    yield { type: "text_delta", delta: "FINDINGS\n- x — y" };
    yield { type: "usage", totalTokens: 3, promptTokens: 2, completionTokens: 1 };
  },
});

// N/A: scout personas are not implemented in this repo (no ouroboros:scout tool).
test.skip("scout runs on its own persona: provider, model, tools and prompt", async () => {
  const seen: any[] = [];
  const reg = new SubtaskRegistry({
    provider: () => instant(seen),
    model: () => "worker-model",
    buildWorkerTools: () => [shape("ouroboros:bash")], // worker 集（这里故意给个危险的）
    executeTool: async () => ({ success: true, output: "" }),
    systemPromptFor: () => "WORKER PROMPT",
    // @ts-expect-error scout persona is N/A in this repo
    scout: {
      provider: () => instant(seen),
      model: () => "specialist-model",
      buildTools: () => [shape("ouroboros:grep"), shape("ouroboros:websearch")],
      systemPromptFor: () => "SCOUT PROMPT",
    },
  });

  const ticket = reg.spawn("找一下 X", [], undefined, { kind: "scout" })!;
  const s = await waitTerminal(reg, ticket);

  assert.equal(s.status, "completed");
  assert.equal(s.kind, "scout", "kind 记在 state 上");
  const opts = seen[0];
  assert.equal(opts.model, "specialist-model", "scout 用自己的模型槽");
  assert.equal(opts.messages[0].content, "SCOUT PROMPT", "scout 用自己的 system prompt");
  const names = (opts.tools ?? []).map((t: any) => t.name);
  assert.deepEqual(names.sort(), ["ouroboros_grep", "ouroboros_websearch"], "scout 用只读白名单");
  assert.ok(!names.includes("ouroboros_bash"), "scout 看不到 bash");
});

// N/A: scout is absent in this repo.
test.skip("scout ignores coordinator-granted extras (read-only persona is a hard boundary)", async () => {
  const seen: any[] = [];
  const reg = new SubtaskRegistry({
    provider: () => instant(seen),
    buildWorkerTools: () => [],
    buildExtraTools: (fqns) => fqns.map(shape), // 会老老实实把 bash 交出去
    executeTool: async () => ({ success: true, output: "" }),
    systemPromptFor: () => "task",
    // @ts-expect-error scout persona is N/A in this repo
    scout: { buildTools: () => [shape("ouroboros:grep")] },
  });

  const ticket = reg.spawn("只读侦察", ["ouroboros:bash"], undefined, { kind: "scout" })!;
  await waitTerminal(reg, ticket);

  const names = (seen[0].tools ?? []).map((t: any) => t.name);
  assert.deepEqual(names, ["ouroboros_grep"], "extras 不得进入侦察子代理的工具集");
});

test("worker still accepts granted extras (scout's read-only rule must not leak)", async () => {
  const seen: any[] = [];
  const reg = new SubtaskRegistry({
    provider: () => instant(seen),
    buildWorkerTools: () => [shape("ouroboros:ls")],
    buildExtraTools: (fqns) => fqns.map(shape),
    executeTool: async () => ({ success: true, output: "" }),
    systemPromptFor: () => "task",
    // @ts-expect-error scout persona is N/A in this repo
    scout: { buildTools: () => [] },
  });

  const ticket = reg.spawn("要 bash", ["ouroboros:bash"])!;
  await waitTerminal(reg, ticket);

  const names = (seen[0].tools ?? []).map((t: any) => t.name);
  assert.ok(names.includes("ouroboros_bash"), `worker 仍能拿到显式授予的工具（got ${names.join(",")}）`);
});

test("concurrency cap rejects instead of silently queueing", async () => {
  const stuck = () => ({
    async *call(): AsyncGenerator<any> {
      yield { type: "tool_use_stop", id: "tc", name: "ouroboros_ls", parsedArgs: {} };
    },
  });
  const reg = new SubtaskRegistry({
    provider: stuck,
    buildWorkerTools: () => [shape("ouroboros:ls")],
    executeTool: async () => ({ success: true, output: "ok" }),
    systemPromptFor: () => "task",
    maxConcurrent: 2,
  });

  assert.ok(reg.spawn("a"), "第 1 个可以派");
  assert.ok(reg.spawn("b"), "第 2 个可以派");
  assert.equal(reg.spawn("c"), null, "超出上限必须返回 null（显式失败优于静默排队）");
});

// N/A: scout is absent in this repo.
test.skip("scout has its own sub-cap, and it does not block workers", async () => {
  const stuck = () => ({
    async *call(): AsyncGenerator<any> {
      yield { type: "tool_use_stop", id: "tc", name: "ouroboros:grep", parsedArgs: {} };
    },
  });
  const reg = new SubtaskRegistry({
    provider: stuck,
    buildWorkerTools: () => [shape("ouroboros:ls")],
    executeTool: async () => ({ success: true, output: "ok" }),
    systemPromptFor: () => "task",
    maxConcurrent: 10,
    // @ts-expect-error scout persona is N/A in this repo
    scout: { buildTools: () => [shape("ouroboros:grep")], maxConcurrent: 1 },
  });

  assert.ok(reg.spawn("s1", [], undefined, { kind: "scout" }), "第 1 个侦察可以派");
  assert.equal(reg.spawn("s2", [], undefined, { kind: "scout" }), null, "侦察子闸生效");
  assert.ok(reg.spawn("w1"), "侦察满了不影响通用 worker");
});

test("takeCompletedNotices hands each result out exactly once", async () => {
  const seen: any[] = [];
  const reg = new SubtaskRegistry({
    provider: () => instant(seen),
    buildWorkerTools: () => [],
    executeTool: async () => ({ success: true, output: "" }),
    systemPromptFor: () => "task",
  });

  const ticket = reg.spawn("查一下 X")!;
  await waitTerminal(reg, ticket);

  const first = reg.takeCompletedNotices();
  assert.equal(first.length, 1, "第一次取到刚完成的那条");
  assert.equal(first[0].ticketId, ticket);
  assert.equal(first[0].kind, "worker");
  assert.equal(reg.takeCompletedNotices().length, 0, "同一条不能被注入第二次");
  assert.ok(reg.poll(ticket), "取通知不删条目 —— poll 仍然拿得到全文");
});
