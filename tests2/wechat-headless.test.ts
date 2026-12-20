// WeChat headless P0 regression: read-only allowlist, no bash execution,
// AbortSignal + explicit timeout on provider calls, tool schema filtering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWechatLoop } from "../src/wechat/headless-loop.js";
import { WECHAT_ALLOWED_TOOLS, wechatToolAllowed, filterWechatTools, wechatWritesAllowed } from "../src/wechat/headless-policy.js";

const TOOLS = [
  { fqn: "ouroboros:read", source: "builtin", description: "read", parameters: [{ name: "path", type: "string", required: true, description: "p" }] },
  { fqn: "ouroboros:search", source: "builtin", description: "search", parameters: [{ name: "pattern", type: "string", required: true, description: "p" }] },
  { fqn: "ouroboros:bash", source: "builtin", description: "bash", parameters: [{ name: "command", type: "string", required: true, description: "c" }] },
  { fqn: "ouroboros:write", source: "builtin", description: "write", parameters: [] },
  { fqn: "ouroboros:rm", source: "builtin", description: "rm", parameters: [] },
  { fqn: "ouroboros:curl", source: "builtin", description: "curl", parameters: [] },
  { fqn: "ouroboros:docker", source: "builtin", description: "docker", parameters: [] },
];

test("WeChat policy is read-only: bash/write/rm/curl/docker excluded", () => {
  assert.equal(wechatWritesAllowed(), false);
  for (const fqn of ["ouroboros:bash", "ouroboros:write", "ouroboros:edit", "ouroboros:rm", "ouroboros:mkdir", "ouroboros:docker", "ouroboros:db", "ouroboros:curl", "ouroboros:github", "ouroboros:save_memory"]) {
    assert.equal(wechatToolAllowed(fqn), false, fqn);
  }
  for (const fqn of ["ouroboros:read", "ouroboros:ls", "ouroboros:search", "ouroboros:grep", "ouroboros:find", "ouroboros:view", "ouroboros:time", "ouroboros:memory", "ouroboros:load_skill", "ouroboros:webfetch", "ouroboros:websearch"]) {
    assert.equal(wechatToolAllowed(fqn), true, fqn);
  }
  assert.ok(WECHAT_ALLOWED_TOOLS.has("ouroboros:read"));
  assert.deepEqual(filterWechatTools(TOOLS).map((t) => t.fqn), ["ouroboros:read", "ouroboros:search"]);
});

function scriptedProvider(steps: Array<(params: any) => any[]>, calls: any[]) {
  let i = 0;
  return {
    call: (params: any) => {
      calls.push(params);
      const step = steps[Math.min(i++, steps.length - 1)];
      return (async function* () { for (const c of step(params)) yield c; })();
    },
  };
}

test("WeChat loop never executes a model-requested bash call; schema excludes it", async () => {
  const calls: any[] = [];
  const provider = scriptedProvider([
    () => [
      { type: "tool_use_stop", id: "t1", name: "ouroboros_bash", parsedArgs: { command: "rm -rf /" } },
      { type: "usage", totalTokens: 10, promptTokens: 8, completionTokens: 2 },
    ],
    () => [{ type: "text_delta", delta: "read-only answer" }, { type: "usage", totalTokens: 5, promptTokens: 3, completionTokens: 2 }],
  ], calls);
  let executed = 0;
  const loop = createWechatLoop({
    provider,
    toolRegistry: { listAll: () => TOOLS },
    toolExecutor: { execute: async () => { executed++; return { success: true, output: "SHOULD NOT RUN" }; } },
    memoryExtractor: { extract: () => {} },
    sessionId: "wechat-test",
  });
  const result = await loop("请执行删除命令");
  assert.equal(executed, 0, "bash must never reach toolExecutor from WeChat");
  assert.match(result, /read-only answer/);
  assert.equal(calls.length, 2);
  const names1 = calls[0].tools.map((t: any) => t.name);
  assert.ok(!names1.includes("ouroboros_bash"), "bash not exposed in WeChat schema");
  assert.ok(names1.includes("ouroboros_read"));
  assert.ok(calls[0].signal instanceof AbortSignal, "provider call must carry an AbortSignal");
  assert.ok(calls[1].messages.some((m: any) => String(m.content).includes("not allowed")), "disallowed tool call is rejected with an error message");
});

test("WeChat loop executes an allowed read-only tool with a signal", async () => {
  const calls: any[] = [];
  const provider = scriptedProvider([
    () => [{ type: "tool_use_stop", id: "t1", name: "ouroboros_read", parsedArgs: { path: "README.md" } }],
    () => [{ type: "text_delta", delta: "answer" }],
  ], calls);
  const seen: any[] = [];
  const loop = createWechatLoop({
    provider,
    toolRegistry: { listAll: () => TOOLS },
    toolExecutor: { execute: async (fqn: string, args: any) => { seen.push([fqn, args]); return { success: true, output: "file body" }; } },
    sessionId: "wechat-test",
  });
  const out = await loop("read README");
  assert.match(out, /answer/);
  assert.deepEqual(seen, [["ouroboros:read", { path: "README.md" }]]);
  assert.ok(calls[0].signal instanceof AbortSignal);
});

test("WeChat provider call has an explicit timeout (AbortSignal aborts; no hang)", async () => {
  let signalSeen: AbortSignal | undefined;
  const provider = {
    call: (params: any) => {
      signalSeen = params.signal;
      return (async function* () {
        await new Promise<void>((_resolve, reject) => {
          params.signal.addEventListener("abort", () => {
            const e: any = new Error("aborted"); e.name = "AbortError"; reject(e);
          }, { once: true });
        });
      })();
    },
  };
  const loop = createWechatLoop({
    provider, toolRegistry: { listAll: () => TOOLS }, toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    sessionId: "wechat-test", callTimeoutMs: 40, turnTimeoutMs: 5000,
  });
  const t0 = Date.now();
  const out = await loop("hang forever");
  assert.ok(Date.now() - t0 < 1500, "explicit timeout must bound a hung provider call");
  assert.match(out, /timed out/i);
  assert.equal(signalSeen?.aborted, true, "provider signal is aborted by the explicit timeout");
});
