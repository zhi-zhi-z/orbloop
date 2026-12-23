// Hard read-only tool path (OUROBOROS_READ_ONLY=1): fixed schema allowlist +
// central ToolExecutor gate; no mutating/external-exec tools even under bypass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventBus } from "../src/bus/event-bus.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ToolExecutor } from "../src/tools/executor.js";
import {
  READ_ONLY_TOOL_FQNS, enableReadOnlyToolset, setHeadlessToolAllowlist, clearHeadlessToolAllowlist,
  isHeadlessToolAllowed, filterHeadlessTools, getHeadlessToolAllowlist, isReadOnlyToolsetLocked,
} from "../src/security/headless-policy.js";
import { WECHAT_ALLOWED_TOOLS } from "../src/wechat/headless-policy.js";
import { createWechatSharedRuntime } from "../src/wechat/shared-runtime.js";
import { runTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { reportError, recentErrorReports, clearErrorReports } from "../src/util/error-report.js";

const ctx = { agentId: "readonly", instanceId: "", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) };

test("READ_ONLY_TOOL_FQNS is read-only and shared with WeChat's allowlist", () => {
  for (const fqn of ["ouroboros:bash", "ouroboros:write", "ouroboros:edit", "ouroboros:rm", "ouroboros:mkdir", "ouroboros:docker", "ouroboros:db", "ouroboros:curl", "ouroboros:github", "ouroboros:save_memory", "ouroboros:delegate", "ouroboros:ask_user"]) {
    assert.equal(READ_ONLY_TOOL_FQNS.has(fqn), false, `${fqn} must not be in read-only set`);
  }
  for (const fqn of ["ouroboros:read", "ouroboros:ls", "ouroboros:search", "ouroboros:grep", "ouroboros:find", "ouroboros:view", "ouroboros:time", "ouroboros:memory", "ouroboros:load_skill", "ouroboros:webfetch", "ouroboros:websearch"]) {
    assert.equal(READ_ONLY_TOOL_FQNS.has(fqn), true, fqn);
  }
  assert.deepEqual([...WECHAT_ALLOWED_TOOLS].sort(), [...READ_ONLY_TOOL_FQNS].sort(), "WeChat inherits the same read-only policy");
  assert.strictEqual(WECHAT_ALLOWED_TOOLS, READ_ONLY_TOOL_FQNS, "WeChat is an alias of the canonical set, not a copy");
  const wechatPolicy = readFileSync(fileURLToPath(new URL("../src/wechat/headless-policy.ts", import.meta.url)), "utf-8");
  assert.ok(!/new Set\s*\(/.test(wechatPolicy), "WeChat policy must not define an independent allowlist");
});

test("enableReadOnlyToolset filters schema AND ToolExecutor blocks bash/write before execution", async () => {
  clearHeadlessToolAllowlist();
  let bashRan = 0, writeRan = 0, readRan = 0;
  const reg = new ToolRegistry();
  reg.register({ fqn: "ouroboros:bash", description: "bash", parameters: [], dangerous: true, source: "builtin", execute: async () => { bashRan++; return { success: true, output: "no" }; } } as any);
  reg.register({ fqn: "ouroboros:write", description: "write", parameters: [], dangerous: true, source: "builtin", execute: async () => { writeRan++; return { success: true, output: "no" }; } } as any);
  reg.register({ fqn: "ouroboros:read", description: "read", parameters: [], dangerous: false, source: "builtin", execute: async () => { readRan++; return { success: true, output: "ok" }; } } as any);
  const exec = new ToolExecutor(reg, new EventBus("readonly-gate"), "readonly-gate");
  try {
    enableReadOnlyToolset();
    assert.equal(isReadOnlyToolsetLocked(), true, "read-only latch is sticky");
    assert.deepEqual(getHeadlessToolAllowlist(), [...READ_ONLY_TOOL_FQNS]);
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false);
    assert.deepEqual(filterHeadlessTools([{ fqn: "ouroboros:read" }, { fqn: "ouroboros:bash" }, { fqn: "ouroboros:write" }]).map((t) => t.fqn), ["ouroboros:read"]);
    const b = await exec.execute("ouroboros:bash", { command: "rm -rf /" }, ctx);
    assert.equal(b.success, false);
    assert.match(b.error || "", /headless read-only|not allowed/i);
    const w = await exec.execute("ouroboros:write", { path: "x", content: "x" }, ctx);
    assert.equal(w.success, false);
    assert.equal(bashRan + writeRan, 0, "blocked tools never reach the registry");
    const r = await exec.execute("ouroboros:read", { path: "README.md" }, ctx);
    assert.equal(r.success, true);
    assert.equal(readRan, 1);
    // Per-runtime narrowing still works, but cannot widen the read-only base.
    setHeadlessToolAllowlist(["ouroboros:read", "ouroboros:bash"]);
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "set cannot widen read-only base");
    assert.deepEqual(getHeadlessToolAllowlist(), ["ouroboros:read"], "getter reports the effective intersection");
    clearHeadlessToolAllowlist();
    assert.equal(isReadOnlyToolsetLocked(), true, "clear cannot release the read-only latch");
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "clear keeps read-only base active");
    // Reproduce the fail-open trigger: WeChat bootstrap failure clears its runtime
    // allowlist, but the env/read-only base must stay locked in the same process.
    await assert.rejects(() => createWechatSharedRuntime({ bootstrap: async () => { throw new Error("boot failed"); } }), /boot failed/);
    assert.equal(isReadOnlyToolsetLocked(), true);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "WeChat failure must not reopen the toolset");
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
  } finally {
    clearHeadlessToolAllowlist();
  }
});

test("repl opt-in and README security section expose the read-only env hard path", () => {
  const repl = readFileSync(fileURLToPath(new URL("../src/repl.ts", import.meta.url)), "utf-8");
  assert.match(repl, /OUROBOROS_READ_ONLY === "1"\) enableReadOnlyToolset\(\)/);
  const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf-8");
  assert.match(readme, /OUROBOROS_READ_ONLY=1/);
  assert.match(readme, /not a sandbox|不是沙箱/i);
  assert.match(readme, /bypass/i);
});

test("read-only latch sees an env set after module load (.env is loaded inside bootstrap)", async () => {
  const r = await runTsx(["tests2/helpers/read-only-env-probe.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, OUROBOROS_READ_ONLY: "" },
    timeoutMs: 60_000,
  });
  assert.equal(r.code, 0, `probe failed: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), { locked: true, read: true, bash: false });
});

test("error-report recent/clear helpers stay covered from an independent test file", () => {
  clearErrorReports();
  reportError("test.readonly", new Error("sample failure"));
  assert.ok(recentErrorReports(5).some((r) => r.scope === "test.readonly"));
  clearErrorReports();
  assert.equal(recentErrorReports().length, 0);
});
