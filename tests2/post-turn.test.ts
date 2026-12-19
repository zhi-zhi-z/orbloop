// =============================================================================
// Unit coverage for extracted post-turn side effects (src/runtime/post-turn.ts):
// auto-learn order, todo clearing, auto-receipt/CC rules, group spend.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { runPostTurn } from "../src/runtime/post-turn.js";

function baseInput(overrides: Record<string, any> = {}): any {
  return {
    isAutonomous: false,
    input: "do the thing",
    finalText: "done",
    finishSummary: "",
    cleanExit: true,
    persistedTurn: [{ role: "user", content: "do the thing" }, { role: "assistant", content: "done" }],
    autoLearnEnabled: true,
    workflowRegistry: { listAll: () => [{ trigger: "existing" }], reload: () => {} },
    pendingWakePeers: [],
    sessionId: "self",
    myGroupContext: null,
    groups: { getGroup: () => null },
    inbox: null,
    emitEngine: () => {},
    todoList: [],
    renderTodos: () => "",
    autonomousTokens: 0,
    recordGroupSpend: () => {},
    ...overrides,
  };
}

test("auto-learn: saves/updates on clean non-autonomous turns, logs with step count, reloads registry", () => {
  const calls: any[] = [];
  const turn = [
    { role: "user", content: "do it" },
    { role: "assistant", content: "", toolCalls: [{ id: "t1" }, { id: "t2" }] },
    { role: "assistant", content: "done" },
  ];
  const logged: any[] = [];
  const res = runPostTurn(baseInput({
    input: "do it",
    persistedTurn: turn,
    planAutoLearnFn: () => ({ action: "save", name: "recipe-x", trigger: "do it" }),
    executeAutoLearnFn: (...args: any[]) => calls.push(["execute", ...args]),
    reloadWorkflows: () => calls.push(["reload"]),
    logRecipe: (info: any) => logged.push(info),
  }));
  assert.deepEqual(res.learned, { action: "save", trigger: "do it", steps: 1 });
  assert.deepEqual(logged, [{ action: "save", trigger: "do it", steps: 1 }]);
  assert.deepEqual(calls, [
    ["execute", "do it", turn, "recipe-x"],
    ["reload"],
  ]);
});

test("auto-learn: skipped for autonomous turns, incomplete turns, disabled learning, or no plan action; errors swallowed", () => {
  const seen: string[] = [];
  const skipped = (over: any) => baseInput({
    executeAutoLearnFn: () => seen.push("executed"),
    logRecipe: () => seen.push("logged"),
    ...over,
  });
  runPostTurn(skipped({ isAutonomous: true }));
  runPostTurn(skipped({ cleanExit: false }));
  runPostTurn(skipped({ autoLearnEnabled: false }));
  runPostTurn(skipped({ workflowRegistry: null }));

  let reached = 0;
  const none = runPostTurn(baseInput({
    planAutoLearnFn: () => { reached++; return { action: "none" }; },
    executeAutoLearnFn: () => seen.push("executed"),
    logRecipe: () => seen.push("logged"),
  }));
  const thrown = runPostTurn(baseInput({
    planAutoLearnFn: () => { reached++; throw new Error("boom"); },
    executeAutoLearnFn: () => seen.push("executed"),
    logRecipe: () => seen.push("logged"),
  }));
  assert.equal(reached, 2, "none + throw both reach the planner");
  assert.equal(none.learned, undefined);
  assert.equal(thrown.learned, undefined);
  assert.deepEqual(seen, [], "no save/log for skipped/failed learning");
});

test("todos: cleared + logged only when every todo is completed", () => {
  const logs: string[] = [];
  const res = runPostTurn(baseInput({
    todoList: [{ status: "completed" }, { status: "completed" }],
    renderTodos: () => "ALL DONE",
    logTodos: (t: string) => logs.push(t),
  }));
  assert.deepEqual(res.todoList, []);
  assert.deepEqual(logs, ["ALL DONE"]);

  const pending = [{ status: "completed" }, { status: "pending" }];
  const res2 = runPostTurn(baseInput({
    todoList: pending,
    renderTodos: () => "SHOULD NOT RENDER",
    logTodos: (t: string) => logs.push(t),
  }));
  assert.deepEqual(res2.todoList, pending);
  assert.deepEqual(logs, ["ALL DONE"], "pending list is left untouched and not rendered");
});

test("auto-receipt: member task wake replies result + CCs lead; result sender gets no ACK; events recorded", () => {
  const sent: any[] = [];
  const events: any[] = [];
  const inbox = { send: (to: string, text: string, kind: string) => { sent.push({ to, text, kind }); return { ok: true }; } };
  const group = { members: [{ sessionId: "self", role: "member" }, { sessionId: "lead", role: "lead", name: "Lead" }] };
  const res = runPostTurn(baseInput({
    isAutonomous: true,
    finalText: "finished work",
    myGroupContext: { role: "member", groupId: "g1" },
    groups: { getGroup: () => group },
    inbox,
    emitEngine: (e: any) => events.push(e),
    pendingWakePeers: [
      { sessionId: "peer-task", name: "TaskPeer", kind: "task" },
      { sessionId: "peer-result", name: "ResultPeer", kind: "result" },
    ],
  }));
  assert.deepEqual(sent, [
    { to: "peer-task", text: "finished work", kind: "result" },
    { to: "lead", text: "finished work", kind: "result" },
  ]);
  assert.deepEqual(events.map((e) => [e.peerSessionId, e.kind]), [["peer-task", "result"], ["lead", "result"]]);
  assert.deepEqual(res.pendingWakePeers, []);
});

test("auto-receipt: result-only member stays silent; lead replies status; group spend recorded only for autonomous group turns", () => {
  const sent: any[] = [];
  const inbox = { send: (to: string, _text: string, kind: string) => { sent.push({ to, kind }); return { ok: true }; } };
  const resultOnly = runPostTurn(baseInput({
    isAutonomous: true,
    finalText: "ack?",
    myGroupContext: { role: "member", groupId: "g1" },
    groups: { getGroup: () => ({ members: [{ sessionId: "lead", role: "lead" }] }) },
    inbox,
    pendingWakePeers: [{ sessionId: "peer", name: "Peer", kind: "result" }],
  }));
  assert.deepEqual(sent, [], "a result-only member must not ACK or CC");
  assert.deepEqual(resultOnly.pendingWakePeers, []);

  const leadSent: any[] = [];
  runPostTurn(baseInput({
    isAutonomous: true,
    finalText: "status",
    myGroupContext: { role: "lead", groupId: "g1" },
    groups: { getGroup: () => ({ members: [] }) },
    inbox: { send: (to: string, _text: string, kind: string) => { leadSent.push({ to, kind }); return { ok: true }; } },
    pendingWakePeers: [{ sessionId: "m1", name: "M1", kind: "result" }],
  }));
  assert.deepEqual(leadSent, [{ to: "m1", kind: "status" }]);

  const spends: any[] = [];
  runPostTurn(baseInput({
    isAutonomous: true,
    myGroupContext: { role: "lead", groupId: "g1" },
    autonomousTokens: 42,
    recordGroupSpend: (...args: any[]) => spends.push(args),
  }));
  assert.deepEqual(spends, [["g1", "self", 42]]);

  runPostTurn(baseInput({ isAutonomous: false, myGroupContext: { role: "lead", groupId: "g1" }, autonomousTokens: 42, recordGroupSpend: (...a: any[]) => spends.push(a) }));
  runPostTurn(baseInput({ isAutonomous: true, myGroupContext: { role: "lead", groupId: "g1" }, autonomousTokens: 0, recordGroupSpend: (...a: any[]) => spends.push(a) }));
  assert.equal(spends.length, 1, "user turns and zero-token turns do not record group spend");
});
