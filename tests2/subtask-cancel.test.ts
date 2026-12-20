// =============================================================================
// subtask-cancel tests —— 「后台子任务也要停得下来」的回归网。
//
// 🐛 用户实测：委托出去的一条长命令（跑测试跑了半个多小时），点停止之后
// **照样在跑** —— 因为后台 worker 是「发完就返回」的，它跑的东西不挂在任何一次
// 工具调用上，`abort()` 够不着。三条修法各自钉一条：
//   ① `cancelAll()` 要能掐掉所有在跑的 ticket（控制器以前是 runWorker 的局部变量，
//      外面根本拿不到）；
//   ② worker 里的工具也要能**真被杀**（以前 executeTool 不传 onAbort，bash 的
//      杀手注册不进来）；
//   ③ 工具杀不掉时，worker 那一条也必须**立刻收口**（race），否则主回合会被
//      一个卡死的工具一直吊着；
//   ④ 被停止掐掉的，失败原因要说"cancelled"，不能说成"超时"（那是两件事，用户
//      看到"超时"会以为是自己录太久/网慢）。
//
// 为什么是单测而不是喂进真引擎：worker 用的是 **Worker 槽的 provider**，
// `OUROBOROS_TEST_PROVIDER_MODULE` 只替换协调者那一个 —— 引擎级的委托用例会打到
// 真实模型上去。这里直接把依赖注进来，确定、快、且钉的就是我改的那段代码。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
// ⚠️ desktop/package.json 没有 type:module —— 不过这个文件是根 src/ 下的，
// 用 ESM 静态 import 没问题（根 package.json 有 type:module）。
import { SubtaskRegistry } from "../src/orchestration/subtasks.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, ms: number, what: string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${what}`);
};

/**
 * 假 provider：第一轮吐一个工具调用，工具结果回来之后再吐文本收尾。
 * 它**尊重 signal**（真实 provider 就是这么干的）—— 不然 cancelAll 的效果
 * 永远观察不到，测试就成了摆设。
 */
function fakeProvider(onCall: () => void) {
  return {
    call: async function* (opts: any): AsyncIterable<any> {
      onCall();
      const msgs = opts.messages ?? [];
      const lastUserIdx = msgs.map((m: any) => m.role).lastIndexOf("user");
      const hasTool = msgs.some((m: any, i: number) => m.role === "tool" && i > lastUserIdx);
      if (!hasTool) {
        yield { type: "tool_use_start", id: "wtc-0", name: "ouroboros_bash", index: 0 };
        yield { type: "tool_use_stop", id: "wtc-0", name: "ouroboros_bash", parsedArgs: { command: "long" }, rawArgs: "{}" };
        return;
      }
      yield { type: "text_delta", delta: "完成了", index: 0 };
    },
  };
}

function makeRegistry(opts: {
  onCall: () => void;
  executeTool: (fqn: string, args: any, kind: any, onAbort?: (cb: () => void) => void) => Promise<{ success: boolean; output: string; error?: string }>;
  timeoutMs?: number;
}): InstanceType<typeof SubtaskRegistry> {
  return new SubtaskRegistry({
    provider: () => fakeProvider(opts.onCall) as any,
    buildWorkerTools: () => [{ name: "ouroboros_bash", description: "bash", parameters: {} }],
    executeTool: opts.executeTool as any,
    systemPromptFor: () => "You are an independent sub-agent of Ouroboros.",
    timeoutMs: opts.timeoutMs ?? 60_000,
    maxTurns: 3,
  });
}

test("cancelAll: 卡死的工具也必须让 worker 立刻收口，并且真去杀它", async () => {
  let calls = 0;
  let toolStarted = false;
  let killCalled = false;
  /** 永远不返回的工具 —— 模拟"跑测试跑了半小时"那种。 */
  const registry = makeRegistry({
    onCall: () => { calls += 1; },
    executeTool: (_fqn, _args, _kind, onAbort) => {
      toolStarted = true;
      onAbort?.(() => { killCalled = true; });
      return new Promise(() => { /* 永不 settle */ });
    },
  });

  const ticket = registry.spawn("跑一个很长的命令")!;
  assert.ok(ticket, "应该派得出去");
  await until(() => toolStarted, 5000, "worker 里的工具开始执行");

  const t0 = Date.now();
  const n = registry.cancelAll();
  assert.equal(n, 1, "应该掐掉 1 个在跑的 ticket");

  // ② 真杀：注册进来的杀手必须被叫到（bash → taskkill 整棵进程树）。
  await until(() => killCalled, 5000, "工具的杀手被调用");
  // ③ 收口：不能等那个永不返回的工具 —— 秒级内就要把 worker 结算掉。
  await until(() => registry.poll(ticket)!.status !== "running", 5000, "worker 收口");
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `收口用了 ${ms}ms —— 说明还在等那个卡死的工具（race 没生效）`);

  const st = registry.poll(ticket)!;
  assert.equal(st.status, "failed");
  // ④ 原因是"被停止"，不是"超时"。
  assert.equal(st.error, "cancelled", `失败原因要说清是被停止，实得 ${JSON.stringify(st.error)}`);
  assert.ok(calls >= 1, "worker 确实跑过（否则这条测试是假绿）");
});

test("cancelAll: 停止之后新派的任务照常能跑（不是把整条通道关了）", async () => {
  let toolStarted = false;
  const registry = makeRegistry({
    onCall: () => { /* 无所谓 */ },
    executeTool: () => {
      toolStarted = true;
      return Promise.resolve({ success: true, output: "ok" });
    },
  });

  // 先派一个、停掉
  const first = registry.spawn("第一个")!;
  await until(() => toolStarted, 5000, "第一个任务跑起来");
  registry.cancelAll();
  await until(() => registry.poll(first)!.status !== "running", 5000, "第一个收口");

  // 再派一个：必须仍然能完成（cancelAll 只掐在跑的，不是把注册表废掉）
  toolStarted = false;
  const second = registry.spawn("第二个")!;
  assert.ok(second, "停止之后仍然派得出去");
  await until(() => registry.poll(second)!.status === "completed", 5000, "第二个任务正常完成");
  assert.equal(registry.poll(second)!.result, "完成了");
});

test("worker 超时仍然是超时（别把超时说成 cancelled）", async () => {
  // 极小超时 + 一个永不返回的工具 → 走超时分支，原因必须是 timed out
  const registry = makeRegistry({
    onCall: () => { /* 无所谓 */ },
    executeTool: () => new Promise(() => { /* 永不 settle */ }),
    timeoutMs: 300,
  });
  const ticket = registry.spawn("会超时的任务")!;
  await until(() => registry.poll(ticket)!.status !== "running", 8000, "超时收口");
  assert.match(String(registry.poll(ticket)!.error), /timed out/, "超时就要说超时");
});
