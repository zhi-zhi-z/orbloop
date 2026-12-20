// Config wiring: toolAliases + virtualization.bash.{enabled,timeoutMs} + cwd;
// contextMerge dead config removed; BashSandbox/workspace root follows selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { builtinTools, configureBashRuntime } from "../src/tools/builtin-tools.js";
import { resolveToolAlias } from "../src/tools/namespaces.js";
import { getDefaults } from "../src/config/defaults.js";
import { setSelectedWorkspace } from "../src/security/paths.js";

const tool = (fqn: string) => builtinTools.find((t: any) => t.fqn === fqn);

test("toolAliases resolve colon/underscore spellings; config has no dead contextMerge", () => {
  const aliases = { "my_read": "ouroboros:read", "shell": "ouroboros:bash", "ouroboros_ls": "ouroboros:ls" };
  assert.equal(resolveToolAlias("my_read", aliases), "ouroboros:read");
  assert.equal(resolveToolAlias("my:read", aliases), "ouroboros:read");
  assert.equal(resolveToolAlias("shell", aliases), "ouroboros:bash");
  assert.equal(resolveToolAlias("ouroboros_ls", aliases), "ouroboros:ls");
  assert.equal(resolveToolAlias("unmapped", aliases), "unmapped");
  assert.equal(resolveToolAlias("x", undefined), "x");
  const d: any = getDefaults();
  assert.equal("contextMerge" in d, false, "dead contextMerge config removed");
  assert.deepEqual(d.toolAliases, {});
});

test("virtualization.bash.enabled=false actually blocks bash", async () => {
  const bash = tool("ouroboros:bash");
  configureBashRuntime({ enabled: false });
  try {
    const r: any = await bash.execute({ command: "echo should-not-run" }, {});
    assert.equal(r.success, false);
    assert.match(r.error || "", /bash is disabled/i);
  } finally { configureBashRuntime({ enabled: true, timeoutMs: 120_000 }); }
});

test("bash default cwd follows selected workspace (not process.cwd)", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-cwd-"));
  const bash = tool("ouroboros:bash");
  configureBashRuntime({ enabled: true, timeoutMs: 15_000 });
  setSelectedWorkspace(base);
  try {
    const r: any = await bash.execute({ command: "pwd", timeout: 15_000 }, {});
    assert.equal(r.success, true, String(r.error || r.output));
    assert.ok(String(r.output).toLowerCase().includes(basename(base).toLowerCase()), `bash cwd should be selected workspace; got ${String(r.output).slice(-200)}`);
  } finally {
    setSelectedWorkspace(null);
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});
