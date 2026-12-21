// Worker/subagent tool surface audit: dangerous tools must never be exposed to
// unattended workers (they bypass runToolBatch's permission prepass); only
// non-dangerous, non-coordination tools are visible.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-worker-policy-"));
await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;

test("worker tool schema excludes dangerous write/bash/rm and coordination tools", () => {
  const mk = (fqn: string, dangerous: boolean) => ({ fqn, dangerous, source: "builtin", defaultVisibility: "all", description: fqn, parameters: [] });
  const defs = [
    mk("ouroboros:read", false), mk("ouroboros:mkdir", false), mk("ouroboros:write", true),
    mk("ouroboros:edit", true), mk("ouroboros:bash", true), mk("ouroboros:rm", true),
    mk("ouroboros:send_message", false), mk("ouroboros:delegate", false), mk("ouroboros:finish_task", false),
  ];
  const registry = { listAll: () => defs, resolve: (fqn: string) => defs.find((d) => d.fqn === fqn) };
  seam.setDeps({ toolRegistry: registry });
  const names = seam.workerToolNames();
  assert.ok(names.includes("ouroboros_read"));
  assert.ok(names.includes("ouroboros_mkdir"), "non-dangerous workspace-confined mkdir may remain");
  for (const excluded of ["ouroboros_write", "ouroboros_edit", "ouroboros_bash", "ouroboros_rm", "ouroboros_send_message", "ouroboros_delegate", "ouroboros_finish_task"]) {
    assert.ok(!names.includes(excluded), `worker must not see ${excluded}`);
  }
});
