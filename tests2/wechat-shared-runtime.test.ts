// WeChat P0 architecture regression: WeChat uses the SHARED runtime bootstrap
// (not a custom loop), with a read-only allowlist enforced in schema + executor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/bus/event-bus.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { WECHAT_ALLOWED_TOOLS, wechatToolAllowed, wechatWritesAllowed } from "../src/wechat/headless-policy.js";
import { setHeadlessToolAllowlist, clearHeadlessToolAllowlist, isHeadlessToolAllowed, filterHeadlessTools, getHeadlessToolAllowlist, isReadOnlyToolsetLocked } from "../src/security/headless-policy.js";
import { createWechatSharedRuntime } from "../src/wechat/shared-runtime.js";

const ctx = { agentId: "wechat", instanceId: "", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) };

test("WeChat allowlist is read-only", () => {
  clearHeadlessToolAllowlist();
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), true, "default (non-headless) runtime allows all");
  assert.equal(getHeadlessToolAllowlist(), null);
  assert.equal(filterHeadlessTools([{ fqn: "a" }, { fqn: "b" }]).length, 2);
  assert.equal(wechatWritesAllowed(), false);
  for (const fqn of ["ouroboros:bash", "ouroboros:write", "ouroboros:edit", "ouroboros:rm", "ouroboros:mkdir", "ouroboros:docker", "ouroboros:db", "ouroboros:curl", "ouroboros:github", "ouroboros:save_memory"]) {
    assert.equal(wechatToolAllowed(fqn), false, fqn);
  }
  for (const fqn of ["ouroboros:read", "ouroboros:ls", "ouroboros:search", "ouroboros:grep", "ouroboros:find", "ouroboros:view", "ouroboros:time", "ouroboros:memory", "ouroboros:load_skill", "ouroboros:webfetch", "ouroboros:websearch"]) {
    assert.equal(wechatToolAllowed(fqn), true, fqn);
  }
  assert.ok(WECHAT_ALLOWED_TOOLS.has("ouroboros:read"));
});

test("shared runtime installs allowlist and delegates query to bootstrap handle", async () => {
  clearHeadlessToolAllowlist();
  try {
    let seen: any = null; let aborted = false;
    const fake = {
      sessionId: "wechat-shared-1",
      query: async (input: string, source: string) => { seen = { input, source }; return "shared answer"; },
      abort: () => { aborted = true; },
    };
    const rt = await createWechatSharedRuntime({ bootstrap: async () => fake });
    assert.equal(rt.sessionId, "wechat-shared-1");
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "allowlist installed before queries");
    assert.deepEqual(getHeadlessToolAllowlist(), [...WECHAT_ALLOWED_TOOLS]);
    assert.equal(await rt.query("  hello  "), "shared answer");
    assert.deepEqual(seen, { input: "hello", source: "user" });
    await rt.query("   ");
    assert.equal(seen.input, "hello", "blank query does not reach runtime");
    rt.abort();
    assert.equal(aborted, true);
    // Schema filter helper used by repl.mkTools.
    const all = [{ fqn: "ouroboros:read" }, { fqn: "ouroboros:bash" }, { fqn: "ouroboros:grep" }];
    assert.deepEqual(filterHeadlessTools(all).map((t) => t.fqn), ["ouroboros:read", "ouroboros:grep"]);
  } finally { clearHeadlessToolAllowlist(); }
});

test("shared runtime rejects bad bootstrap but keeps the one-way read-only base (no fail-open)", async () => {
  clearHeadlessToolAllowlist();
  await assert.rejects(() => createWechatSharedRuntime({ bootstrap: async () => ({}) }), /query handle/);
  assert.equal(isReadOnlyToolsetLocked(), true, "WeChat installs a one-way read-only base on creation");
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false);
  assert.deepEqual(getHeadlessToolAllowlist(), [...WECHAT_ALLOWED_TOOLS], "runtime narrowing cleared; base stays");
  await assert.rejects(() => createWechatSharedRuntime({ bootstrap: async () => { throw new Error("boot failed"); } }), /boot failed/);
  assert.equal(isReadOnlyToolsetLocked(), true);
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "bootstrap failure must not re-open writes");
  assert.deepEqual(getHeadlessToolAllowlist(), [...WECHAT_ALLOWED_TOOLS], "base remains after clearing narrowing");
  const rt = await createWechatSharedRuntime({ bootstrap: async () => ({ sessionId: "s", query: async () => "ok", abort: () => {} }), allowlist: ["ouroboros:read"] });
  try {
    assert.deepEqual(getHeadlessToolAllowlist(), ["ouroboros:read"]);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false);
  } finally { clearHeadlessToolAllowlist(); }
  assert.equal(await rt.query("hi"), "ok");
});

test("ToolExecutor centrally blocks tools outside headless allowlist (even if registry has them)", async () => {
  setHeadlessToolAllowlist([...WECHAT_ALLOWED_TOOLS]);
  let bashRan = 0; let readRan = 0;
  const reg = new ToolRegistry();
  reg.register({ fqn: "ouroboros:bash", description: "bash", parameters: [], dangerous: true, source: "builtin", execute: async () => { bashRan++; return { success: true, output: "SHOULD NOT RUN" }; } } as any);
  reg.register({ fqn: "ouroboros:read", description: "read", parameters: [], dangerous: false, source: "builtin", execute: async () => { readRan++; return { success: true, output: "file body" }; } } as any);
  const exec = new ToolExecutor(reg, new EventBus("wechat-gate"), "wechat-gate");
  try {
    const blocked = await exec.execute("ouroboros:bash", { command: "rm -rf /" }, ctx);
    assert.equal(blocked.success, false);
    assert.match(blocked.error || "", /headless read-only|not allowed/i);
    assert.equal(bashRan, 0, "disallowed tool must never reach the registry");
    const ok = await exec.execute("ouroboros:read", { path: "README.md" }, ctx);
    assert.equal(ok.success, true);
    assert.equal(readRan, 1);
  } finally { clearHeadlessToolAllowlist(); }
});
