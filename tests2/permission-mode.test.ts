// =============================================================================
// permissions.defaultMode must actually do something:
//   - ask (default): dangerous tools prompt; non-TTY denies;
//   - accept-edits: auto-allow write/edit/mkdir, still prompt for bash/etc.;
//   - bypass: auto-allow all permission prompts;
//   - changing mode clears permission cache.
// Hard guards (system path block / dangerous bash classifier) are separate and
// still run inside tool execution.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizePermissionMode, permissionModeAutoAllow, isEditToolName } from "../src/security/permission-mode.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-perm-mode-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const fakeMemory = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };

test("pure policy: mode matrix and edit-tool normalization", () => {
  assert.equal(normalizePermissionMode(undefined), "ask");
  assert.equal(normalizePermissionMode("nonsense"), "ask");
  assert.equal(normalizePermissionMode("ACCEPT-EDITS"), "accept-edits");
  assert.equal(normalizePermissionMode("bypass"), "bypass");

  assert.equal(isEditToolName("ouroboros_write"), true);
  assert.equal(isEditToolName("ouroboros_edit"), true);
  assert.equal(isEditToolName("claude-code_mkdir"), true);
  assert.equal(isEditToolName("ouroboros_bash"), false);
  assert.equal(isEditToolName("write_outside_workspace"), false);

  assert.equal(permissionModeAutoAllow("ask", "ouroboros_write"), null);
  assert.equal(permissionModeAutoAllow("accept-edits", "ouroboros_write"), true);
  assert.equal(permissionModeAutoAllow("accept-edits", "ouroboros_edit"), true);
  assert.equal(permissionModeAutoAllow("accept-edits", "ouroboros_bash"), null);
  assert.equal(permissionModeAutoAllow("accept-edits", "write_outside_workspace"), null, "outside-workspace writes still prompt");
  assert.equal(permissionModeAutoAllow("bypass", "ouroboros_bash"), true);
  assert.equal(permissionModeAutoAllow("bypass", "ouroboros_write"), true);
});

function toolDef(fqn: string): any {
  return { fqn, source: "builtin", defaultVisibility: "all", parameters: [], description: fqn, dangerous: true };
}
function registry(fqns: string[]): any {
  const defs = fqns.map(toolDef);
  return { listAll: () => defs, resolve: (fqn: string) => (fqns.includes(fqn) ? { fqn, dangerous: true } : undefined) };
}
function toolStep(id: string, name: string, args: Record<string, unknown>) {
  return async function* () {
    yield { type: "tool_use_start", id, name, index: 0 };
    yield { type: "tool_use_stop", id, name, parsedArgs: args, rawArgs: "{}" };
  };
}
function answer(text: string) {
  return async function* () { yield { type: "text_delta", delta: text }; };
}
function scripted(steps: Array<() => AsyncGenerator<any>>) {
  let i = 0;
  return { call: () => steps[Math.min(i++, steps.length - 1)]() };
}

async function runDangerous(mode: "ask" | "accept-edits" | "bypass", fqn: string, args: Record<string, unknown>): Promise<string[]> {
  const executed: string[] = [];
  seam.resetHistory();
  seam.setSessionId(`perm-${mode}-${fqn.replace(/[^a-z]/g, "-")}`);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setPermissionMode(mode);
  seam.setDeps({
    provider: scripted([toolStep("t1", fqn, args), answer("done")]),
    toolRegistry: registry([fqn]),
    toolExecutor: { execute: async (called: string) => { executed.push(called); return { success: true, output: "ok" }; } },
    memoryStorage: fakeMemory,
  });
  await seam.queryLoop("use the tool");
  return executed;
}

test("queryLoop: accept-edits auto-allows edit tools but not bash; bypass auto-allows both; ask denies without TTY", async () => {
  assert.deepEqual(await runDangerous("ask", "ouroboros:write", { path: "x", content: "y" }), [], "ask + non-TTY denies write");
  assert.deepEqual(await runDangerous("accept-edits", "ouroboros:write", { path: "x", content: "y" }), ["ouroboros:write"]);
  assert.deepEqual(await runDangerous("accept-edits", "ouroboros:edit", { path: "x", oldString: "a", newString: "b" }), ["ouroboros:edit"]);
  assert.deepEqual(await runDangerous("accept-edits", "ouroboros:bash", { command: "echo hi" }), [], "accept-edits must still prompt/deny bash");

  assert.deepEqual(await runDangerous("bypass", "ouroboros:write", { path: "x", content: "y" }), ["ouroboros:write"]);
  assert.deepEqual(await runDangerous("bypass", "ouroboros:bash", { command: "echo hi" }), ["ouroboros:bash"]);
});

test("switching permission mode clears the permission cache", async () => {
  assert.deepEqual(await runDangerous("bypass", "ouroboros:write", { path: "x", content: "y" }), ["ouroboros:write"]);
  assert.equal(seam.permissionMode(), "bypass");
  seam.setPermissionMode("ask");
  assert.equal(seam.permissionMode(), "ask");
  // New run resets the session too; the mode is ask now and non-TTY denies.
  assert.deepEqual(await runDangerous("ask", "ouroboros:write", { path: "x", content: "y" }), []);
});
