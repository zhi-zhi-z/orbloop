// Engine API extraction: the module must load through the repl (one-way runtime
// import) without a cycle, and the moved engine* surface must remain callable.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-engine-api-"));
process.env.OUROBOROS_DATA_HOME = HOME;
await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam exposed");
const api = await import("../src/engine/api.js");

test("engine/api.ts loads and engine* moved functions remain callable", () => {
  assert.equal(typeof api.engineGetWorkspace().root, "string");
  const occ = api.engineContextOccupancy();
  assert.equal(typeof occ.ctxUsage, "number");
  assert.equal(typeof occ.ctxWin, "number");
  const tree = api.engineTaskTree();
  assert.equal(tree.sessionId, seam.state().sessionId);
  assert.ok(Array.isArray(tree.plan));
  assert.deepEqual(api.engineListInstances(), []);
  assert.ok(Array.isArray(api.engineListWorkflows()));
  assert.ok(Array.isArray(api.engineSessionFiles()));
});
