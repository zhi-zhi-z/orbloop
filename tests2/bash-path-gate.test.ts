// Issue #36: bash named paths never went through the read/write guards, so
// `echo x > .env` or `cat ~/.ssh/id_rsa` were only screened by the
// dangerous-pattern classifier. The gate resolves literal targets and runs the
// same guards the read/write tools use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools, configureBashRuntime, guardBashPaths, setBashClassifier } from "../src/tools/builtin-tools.js";
import { setSelectedWorkspace } from "../src/security/paths.js";

const ctx = { agentId: "a", instanceId: "", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) };
const bash = builtinTools.find((t: any) => t.fqn === "orbloop:bash")!;

test("bash write targets go through guardWrite, normal writes still run", async () => {
  const ws = mkdtempSync(join(tmpdir(), "orbloop-pathgate-"));
  setSelectedWorkspace(ws);
  setBashClassifier(() => ({ class: "safe" }));
  configureBashRuntime({ enabled: true, timeoutMs: 15_000 });
  try {
    const envWrite = await bash.execute({ command: "echo A=1 > .env" }, ctx);
    assert.equal(envWrite.success, false, "writing .env must be blocked");
    assert.match(String(envWrite.error || ""), /bash write target/i);

    const gitWrite = await bash.execute({ command: "echo x > .git/config" }, ctx);
    assert.equal(gitWrite.success, false, "writing inside .git must be blocked");

    const quoted = await bash.execute({ command: "echo \"a > b\" > ok.txt" }, ctx);
    assert.equal(quoted.success, true, "quoted text is not a redirect target: " + String(quoted.error || ""));

    const outside = await guardBashPaths(`echo x > ${join(tmpdir(), "orbloop-outside-probe.txt")}`, ws, ctx);
    assert.match(String(outside.deny || ""), /outside workspace/i, "an absolute write outside the workspace is denied");
  } finally {
    setBashClassifier(null);
    configureBashRuntime({ enabled: true, timeoutMs: 120_000 });
  }
});
