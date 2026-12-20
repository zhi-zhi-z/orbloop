// =============================================================================
// Phase 5a: RuntimeState is the single explicit owner of turn/loop/permission
// state; seam mutators must write through to it, and create/reset must give
// fresh isolated defaults.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeState,
  type ReadyRuntimeState,
} from "../src/runtime/state.js";

process.env.OUROBOROS_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-state-"));

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");
const runtimeState = seam.state() as ReadyRuntimeState;

test("createRuntimeState returns independent fresh defaults", () => {
  const a = createRuntimeState();
  const b = createRuntimeState();
  assert.notEqual(a, b);
  assert.notEqual(a.todoList, b.todoList);
  assert.notEqual(a.conversationHistory, b.conversationHistory);
  assert.notEqual(a.permissionCache, b.permissionCache);
  a.todoList.push({ id: 1, content: "x", status: "pending" });
  a.permissionCache.add("x");
  a.conversationHistory.push({ role: "user", content: "x" });
  assert.deepEqual(b.todoList, []);
  assert.equal(b.permissionCache.size, 0);
  assert.deepEqual(b.conversationHistory, []);
  assert.equal(a.permissionMode, "ask");
  assert.equal(a.persistentUsage.cumulative, null);
  assert.equal(a.coordCtxWin, 0);
  assert.equal(a.compressionEnabled, true);
});

test("Phase 5c: state is separate from typed bootstrap services", () => {
  const a = createRuntimeState();
  const b = createRuntimeState();
  assert.equal("config" in a, false, "services no longer live as flat fields on state");
  assert.equal("provider" in a, false);
  assert.equal("memoryStorage" in a, false);
  assert.notEqual((a as any).services, (b as any).services);
  assert.notEqual(a.services.allContracts, b.services.allContracts);
  assert.equal(a.services.config, null, "fresh state services start unready");
  assert.equal(a.services.provider, null);
  assert.equal(a.services.toolRegistry, null);
  assert.equal(typeof a.services.autoVerifyFn, "function");
  assert.equal(a.services.allContracts.length, 0);

  const ready: ReadyRuntimeState = runtimeState;
  assert.ok(ready.services, "live state exposes a services container");
});

test("Phase 5c: no undefined-as-any defaults remain in state.ts", () => {
  const src = readFileSync(join(process.cwd(), "src", "runtime", "state.ts"), "utf-8");
  assert.equal(/:\s*undefined as any\b|=\s*undefined as any\b/.test(src), false);
});

test("repl seam mutators write through to runtimeState (todos / permission / history / goal)", () => {
  seam.resetHistory();
  seam.setTodos([{ id: 7, content: "x", status: "pending" }]);
  assert.deepEqual(runtimeState.todoList, [{ id: 7, content: "x", status: "pending" }]);

  seam.setPermissionMode("bypass");
  assert.equal(runtimeState.permissionMode, "bypass");
  assert.equal(seam.permissionMode(), "bypass");
  seam.setPermissionMode("accept-edits");
  assert.equal(runtimeState.permissionMode, "accept-edits");
  assert.equal(runtimeState.permissionCache.size, 0, "mode switch clears the cache");

  runtimeState.conversationHistory.push({ role: "user", content: "hi" });
  runtimeState.userInputs.push("hi");
  runtimeState.activeGoal = "some goal";
  runtimeState.goalRow = { role: "user", content: "some goal" };
  seam.resetHistory();
  assert.deepEqual(runtimeState.conversationHistory, []);
  assert.deepEqual(runtimeState.userInputs, []);
  assert.equal(runtimeState.activeGoal, "");
  assert.equal(runtimeState.goalRow, null);
  assert.equal(runtimeState.globalLoopAborted, false);
  assert.equal(runtimeState.ctxUsage, 0);
  assert.equal(runtimeState.tokenRate, 0);
});

test("resetRuntimeState restores defaults and drops pending queues/promises", async () => {
  runtimeState.todoList.push({ id: 1, content: "x", status: "pending" });
  runtimeState.permissionMode = "bypass";
  runtimeState.permissionCache.add("*");
  runtimeState.conversationHistory.push({ role: "user", content: "kept?" });
  runtimeState.activeAgents = 3;
  runtimeState.abortCurrent = () => {};
  const fresh = seam.resetRuntimeState();
  assert.equal(fresh, runtimeState);
  assert.deepEqual(runtimeState.todoList, []);
  assert.equal(runtimeState.permissionMode, "ask");
  assert.equal(runtimeState.permissionCache.size, 0);
  assert.deepEqual(runtimeState.conversationHistory, []);
  assert.equal(runtimeState.activeAgents, 0);
  assert.equal(runtimeState.abortCurrent, null);
  await assert.doesNotReject(runtimeState._queryQueue);
  await assert.doesNotReject(runtimeState._askChain);
});
