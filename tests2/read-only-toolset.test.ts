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
  isHeadlessToolAllowed, filterHeadlessTools,
} from "../src/security/headless-policy.js";
import { WECHAT_ALLOWED_TOOLS } from "../src/wechat/headless-policy.js";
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
    // Explicit allowlist swap still works; restore for other tests.
    setHeadlessToolAllowlist(["ouroboros:read"]);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false);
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

test("error-report recent/clear helpers stay covered from an independent test file", () => {
  clearErrorReports();
  reportError("test.readonly", new Error("sample failure"));
  assert.ok(recentErrorReports(5).some((r) => r.scope === "test.readonly"));
  clearErrorReports();
  assert.equal(recentErrorReports().length, 0);
});
