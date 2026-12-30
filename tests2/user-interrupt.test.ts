// Issue #3 (a user message typed mid-turn only arrived after the turn ended).
//
// Delivery rules pinned here:
//   * several messages sent during one in-flight window are all kept and
//     delivered in arrival order (never "latest wins");
//   * a message that arrives while the final answer is streaming is too late
//     for that turn, so it is re-enqueued and runs as the next user turn;
//   * enqueueQuery tells its caller when the message was parked instead of
//     returning "" as if the turn had completed.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-interrupt-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const {
  createUserInterruptState,
  parkUserInterrupt,
  drainUserInterrupt,
  hasUserInterrupt,
  userInterruptNotice,
  userInterruptNotices,
  userInterruptPrompt,
  userInterruptPrompts,
} = await import("../src/runtime/user-interrupt.js");

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
const runtimeState = seam.state();

function setEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function setupLoop(provider: any, executed: string[]) {
  seam.resetHistory();
  seam.setSessionId("interrupt-test");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.clearUserInterrupt();
  seam.setDeps({
    provider,
    toolRegistry: {
      listAll: () => [],
      resolve: (fqn: string) => ({ fqn, dangerous: false }),
    },
    toolExecutor: {
      execute: async (fqn: string, args: any) => {
        executed.push(`${fqn}:${JSON.stringify(args)}`);
        return { success: true, output: "ok" };
      },
    },
    memoryStorage: {
      query: () => [],
      write: () => {},
      flushToDisk: () => {},
      counts: () => ({ working: 0, longterm: 0 }),
    },
  });
}

function captureChat() {
  const messages: string[] = [];
  repl.setEngineSink((ev: any) => {
    if (ev?.type === "error") messages.push(String(ev.message ?? ""));
  });
  return { messages, stop() { repl.setEngineSink(null); } };
}

function userMessages(): string[] {
  return runtimeState.conversationHistory
    .filter((m: any) => m.role === "user" && typeof m.content === "string")
    .map((m: any) => m.content);
}

const ENV = {
  ORBLOOP_MAX_STEPS: "50",
  ORBLOOP_TURN_MAX_TOKENS: "0",
  ORBLOOP_TURN_TIMEOUT_MS: "0",
  ORBLOOP_LLM_TIMEOUT_MS: "0",
};
const UNSET_ENV = {
  ORBLOOP_MAX_STEPS: undefined,
  ORBLOOP_TURN_MAX_TOKENS: undefined,
  ORBLOOP_TURN_TIMEOUT_MS: undefined,
  ORBLOOP_LLM_TIMEOUT_MS: undefined,
};

test("#3 several mid-turn messages are drained together, in arrival order", () => {
  const st = createUserInterruptState();
  assert.equal(hasUserInterrupt(st), false);
  assert.equal(parkUserInterrupt(st, "第一条"), true);
  assert.equal(parkUserInterrupt(st, "第二条"), true);
  assert.equal(parkUserInterrupt(st, "第三条"), true);
  assert.equal(hasUserInterrupt(st), true);

  const pend = drainUserInterrupt(st);
  assert.deepEqual(pend.map((p) => p.text), ["第一条", "第二条", "第三条"]);
  assert.equal(hasUserInterrupt(st), false, "draining clears the whole queue");
  assert.deepEqual(drainUserInterrupt(st), []);

  assert.equal(parkUserInterrupt(st, "   "), false, "a blank message is never parked");

  const prompt = userInterruptPrompts(["第一条", "第二条"]);
  assert.match(prompt, /\[USER_INTERRUPT\]/);
  assert.match(prompt, /2 条新消息/);
  assert.ok(prompt.indexOf("第一条") < prompt.indexOf("第二条"), "prompt must keep arrival order");
  assert.match(prompt, /以最后一条为准/);
  assert.match(prompt, /不要再调用任何工具/);

  const notice = userInterruptNotices(["第一条", "第二条"]);
  assert.ok(notice.indexOf("第一条") < notice.indexOf("第二条"), "notice must keep arrival order");
  assert.match(notice, /以最后一条为准/);

  // The single-message API stays byte-compatible with the original wording.
  assert.equal(userInterruptPrompt("只有一条"), userInterruptPrompts(["只有一条"]));
  assert.equal(userInterruptNotice("只有一条"), userInterruptNotices(["只有一条"]));
  assert.match(userInterruptPrompt("x".repeat(2000)), /…|x{400}/, "long text is clipped, not pasted whole");
});

test("#3 two messages parked during a tool step reach the next call together and in order", async () => {
  setEnv(ENV);
  const executed: string[] = [];
  const chat = captureChat();
  const parked: any[] = [];
  let call = 0;
  const provider = {
    call: () => {
      const n = call++;
      return (async function* () {
        if (n === 0) {
          // The real REPL path would call enqueueQuery for each new line while
          // mainQueryActive is true; both must report "parked", not "".
          parked.push(await seam.enqueueQuery("先把思路说清楚"));
          parked.push(await seam.enqueueQuery("然后再继续做"));
          assert.equal(runtimeState.mainQueryActive, true, "parking must not end the active turn");
          yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
          yield { type: "tool_use_stop", id: `t${n}`, name: "orbloop:bash", parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" } };
        } else {
          yield { type: "text_delta", delta: "好的，先回答你的两条消息" };
        }
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
  try {
    setupLoop(provider, executed);
    const outcome = await seam.enqueueQuery("keep printing the same map");
    assert.equal(outcome.status, "completed");
    assert.deepEqual(parked.map((p) => p.status), ["parked", "parked"]);
    assert.equal(executed.length, 1, "the tool ran once, then the turn stopped to answer the user");

    const interrupts = userMessages().filter((c) => c.startsWith("[USER_INTERRUPT]"));
    assert.equal(interrupts.length, 1, "one combined interrupt user turn reaches the model");
    assert.ok(interrupts[0].indexOf("先把思路说清楚") < interrupts[0].indexOf("然后再继续做"), "model context keeps order");
    assert.match(interrupts[0], /按顺序发了 2 条新消息/);
    assert.equal(call, 2, "one tool step, then one answer");
    assert.ok(chat.messages.some((m) => m.includes("先把思路说清楚") && m.includes("然后再继续做")), "the user notice names both messages");
  } finally {
    chat.stop();
    setEnv(UNSET_ENV);
  }
});

test("#3 a message arriving while the final answer streams is re-enqueued as the next turn", async () => {
  setEnv(ENV);
  const executed: string[] = [];
  let call = 0;
  let lateOutcome: any = null;
  const provider = {
    call: () => {
      const n = call++;
      return (async function* () {
        if (n === 0) {
          yield { type: "text_delta", delta: "第一轮的最终回答" };
          // The generator is resumed after the first chunk has been consumed:
          // this is exactly "user typed while the final answer was streaming".
          lateOutcome = await seam.enqueueQuery("还有一件事没做");
          yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
          return;
        }
        yield { type: "text_delta", delta: "第二轮回答了你的新消息" };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
  try {
    setupLoop(provider, executed);
    const outcome = await seam.enqueueQuery("先做第一件事");
    assert.equal(lateOutcome?.status, "parked", "late input must not return an empty completed result");
    assert.equal(outcome.status, "completed");
    assert.equal(call, 2, "the late message becomes its own follow-up turn automatically");
    assert.deepEqual(userMessages(), ["先做第一件事", "还有一件事没做"]);
    assert.match(outcome.text, /第一轮的最终回答/);
    assert.match(outcome.text, /第二轮回答了你的新消息/);
    assert.equal(hasUserInterrupt(runtimeState.services.userInterrupt), false, "no pending message is left behind");
    assert.equal(runtimeState.mainQueryActive, false, "the queue is idle again after both turns");
  } finally {
    setEnv(UNSET_ENV);
  }
});

test("#3 an earlier mid-turn message is not replaced by a later one before the next call", async () => {
  setEnv(ENV);
  const executed: string[] = [];
  let call = 0;
  const provider = {
    call: () => {
      const n = call++;
      return (async function* () {
        if (n === 0) {
          // Parked via the low-level seam in one step; the loop drains them at
          // the top of the next iteration (no queryLoop end involved yet).
          seam.pushUserInterrupt("第一句");
          seam.pushUserInterrupt("第二句");
          seam.pushUserInterrupt("第三句");
          yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
          yield { type: "tool_use_stop", id: `t${n}`, name: "orbloop:bash", parsedArgs: { cmd: "echo hi" } };
        } else {
          yield { type: "text_delta", delta: "收到三条" };
        }
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
  try {
    setupLoop(provider, executed);
    await seam.queryLoop("do the task");
    const interrupts = userMessages().filter((c) => c.startsWith("[USER_INTERRUPT]"));
    assert.equal(interrupts.length, 1);
    assert.ok(interrupts[0].indexOf("第一句") < interrupts[0].indexOf("第二句"));
    assert.ok(interrupts[0].indexOf("第二句") < interrupts[0].indexOf("第三句"));
    assert.match(interrupts[0], /3 条新消息/);
    assert.equal(executed.length, 1);
  } finally {
    setEnv(UNSET_ENV);
  }
});
