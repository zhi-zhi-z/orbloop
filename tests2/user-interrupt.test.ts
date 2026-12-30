// Issue #3 (a user message typed mid-turn only arrived after the turn ended).
//
// What is asserted here:
//   a message parked mid-turn reaches the model's context BEFORE the next
//   call as [USER_INTERRUPT], and the model is told to answer it first
//   instead of replaying its last tool call.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-interrupt-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const { createUserInterruptState, parkUserInterrupt, drainUserInterrupt, hasUserInterrupt, userInterruptPrompt } =
  await import("../src/runtime/user-interrupt.js");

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

test("#3 a mid-turn user message is drained and turned into a [USER_INTERRUPT] prompt", () => {
  const st = createUserInterruptState();
  assert.equal(hasUserInterrupt(st), false);
  assert.equal(parkUserInterrupt(st, "你是不是看不到自己的执行出了什么错"), true);
  assert.equal(hasUserInterrupt(st), true);

  const pend = drainUserInterrupt(st);
  assert.ok(pend, "the parked message must come back");
  assert.match(pend!.text, /你是不是看不到/);
  assert.equal(hasUserInterrupt(st), false, "draining clears it");
  assert.equal(drainUserInterrupt(st), null);

  assert.equal(parkUserInterrupt(st, "   "), false, "a blank message is never parked");

  const prompt = userInterruptPrompt(pend!.text);
  assert.match(prompt, /\[USER_INTERRUPT\]/);
  assert.match(prompt, /先停下来回答/);
  assert.match(prompt, /不要再调用任何工具/, "the model must not replay its last tool call");
  assert.match(userInterruptPrompt("x".repeat(2000)), /…|x{400}/, "long text is clipped, not pasted whole");
});

test("#3 the mid-turn message reaches the model before its next call", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "50", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const executed: string[] = [];
  let call = 0;
  const provider = {
    call: () => {
      const n = call++;
      // On the first reply the user "speaks"; the second reply must be able to
      // see it. The model then answers in text (no tool) so the turn ends.
      if (n === 1) seam.pushUserInterrupt("你是不是看不到自己的执行出了什么错");
      return (async function* () {
        if (n >= 1) {
          yield { type: "text", text: "对不起，我刚才卡在重复命令上了" };
          yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
          return;
        }
        yield { type: "tool_use_start", id: `t${n}`, name: "orbloop:bash" };
        yield { type: "tool_use_stop", id: `t${n}`, name: "orbloop:bash", parsedArgs: { cmd: "sed -n '1,120p' pelican.txt" } };
        yield { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 };
      })();
    },
  };
  try {
    setupLoop(provider, executed);
    await seam.queryLoop("keep printing the same map");
    const seen = runtimeState.conversationHistory
      .map((m: any) => (typeof m.content === "string" ? m.content : ""))
      .filter((c: string) => c.startsWith("[USER_INTERRUPT]"));
    assert.equal(seen.length, 1, "exactly one [USER_INTERRUPT] must reach the model context");
    assert.match(seen[0], /你是不是看不到/);
    assert.equal(executed.length, 1, "the tool ran once, then the turn stopped to answer the user");
  } finally {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
});
