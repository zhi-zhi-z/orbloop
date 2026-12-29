// Issues #60 + #36: an exit code must carry meaning (probe vs failure, pipeline
// segments), and bash write/read targets must pass the same guards as the
// read/write tools instead of only the dangerous-pattern classifier.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinTools, configureBashRuntime, guardBashPaths, isProbeCommand,
  parseExitCodeList, setBashClassifier,
} from "../src/tools/builtin-tools.js";
import { setSelectedWorkspace } from "../src/security/paths.js";

const ctx = { agentId: "a", instanceId: "", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) };
const bash = builtinTools.find((t: any) => t.fqn === "orbloop:bash")!;

test("probe commands are recognised; expected exit codes parse", () => {
  assert.equal(isProbeCommand("grep -c foo bar.txt"), true);
  assert.equal(isProbeCommand("rg needle src | head -3"), false, "the exit code belongs to head, not rg");
  assert.equal(isProbeCommand("node build.js | grep -i error"), true, "last segment decides what the code means");
  assert.equal(isProbeCommand("npm test"), false);
  assert.deepEqual(parseExitCodeList("1"), [1]);
  assert.deepEqual(parseExitCodeList("0,2 3"), [0, 2, 3]);
  assert.deepEqual(parseExitCodeList("999"), []);
});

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
