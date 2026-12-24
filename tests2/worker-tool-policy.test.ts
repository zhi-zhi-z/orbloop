// Worker/subagent tool surface audit: dangerous tools must never be exposed to
// unattended workers (they bypass runToolBatch's permission prepass); only
// non-dangerous, non-coordination tools are visible.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-worker-policy-"));
await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;

test("worker tool schema excludes dangerous write/bash/rm and coordination tools", () => {
  const mk = (fqn: string, dangerous: boolean) => ({ fqn, dangerous, source: "builtin", defaultVisibility: "all", description: fqn, parameters: [] });
  const defs = [
    mk("orbloop:read", false), mk("orbloop:mkdir", false), mk("orbloop:write", true),
    mk("orbloop:edit", true), mk("orbloop:bash", true), mk("orbloop:rm", true),
    mk("orbloop:send_message", false), mk("orbloop:delegate", false), mk("orbloop:finish_task", false),
  ];
  const registry = { listAll: () => defs, resolve: (fqn: string) => defs.find((d) => d.fqn === fqn) };
  seam.setDeps({ toolRegistry: registry });
  const names = seam.workerToolNames();
  assert.ok(names.includes("orbloop_read"));
  assert.ok(names.includes("orbloop_mkdir"), "non-dangerous workspace-confined mkdir may remain");
  for (const excluded of ["orbloop_write", "orbloop_edit", "orbloop_bash", "orbloop_rm", "orbloop_send_message", "orbloop_delegate", "orbloop_finish_task"]) {
    assert.ok(!names.includes(excluded), `worker must not see ${excluded}`);
  }
});
