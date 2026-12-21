// Central fail-closed gate: ToolExecutor must refuse bash if no classifier was
// wired (e.g. a new entrypoint forgot bootstrap), instead of running unclassified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/bus/event-bus.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { builtinTools, setBashClassifier, configureBashRuntime } from "../src/tools/builtin-tools.js";

const ctx = { agentId: "a", instanceId: "", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) };

test("ToolExecutor blocks ouroboros:bash when classifier is null; runs after it is wired", async () => {
  const bash = builtinTools.find((t: any) => t.fqn === "ouroboros:bash")!;
  const reg = new ToolRegistry();
  reg.register(bash);
  const exec = new ToolExecutor(reg, new EventBus("bash-gate"), "bash-gate");
  configureBashRuntime({ enabled: true, timeoutMs: 15_000 });
  setBashClassifier(null);
  try {
    const blocked = await exec.execute("ouroboros:bash", { command: "echo SHOULD_NOT_RUN" }, ctx);
    assert.equal(blocked.success, false);
    assert.match(blocked.error || "", /classifier not initialized|fail-closed/i);
    assert.ok(!blocked.output.includes("SHOULD_NOT_RUN"));

    setBashClassifier(() => ({ class: "safe" }));
    const ok = await exec.execute("ouroboros:bash", { command: "echo gate-ok", timeout: 15_000 }, ctx);
    assert.equal(ok.success, true, String(ok.error || ""));
    assert.match(ok.output, /gate-ok/);
  } finally {
    setBashClassifier(null);
    configureBashRuntime({ enabled: true, timeoutMs: 120_000 });
  }
});
