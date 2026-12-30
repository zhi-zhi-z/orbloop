// =============================================================================
// Unit coverage for extracted tool batch (src/runtime/tool-batch.ts):
// plan/permission gates, concurrency results/order, finish_task handler,
// auto-verify feedback/blocking, spinner/abort hooks and live todo state.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToolBatch } from "../src/runtime/tool-batch.js";
import { createTurnState } from "../src/runtime/state.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig } from "../src/security/paths.js";

function baseInput(overrides: Record<string, any> = {}): any {
  const state: any = {
    todoList: overrides.todoList ?? [],
    activeGoal: "goal",
    goalRow: { role: "user", content: "goal" },
    abortHooks: [] as Array<((() => void) | null)>,
    order: [] as string[],
    messages: [] as any[],
    boxesIn: [] as string[],
    boxesOut: [] as string[],
    events: [] as Array<[string, any]>,
    emitted: [] as any[],
    tools: [] as any[],
    permissionAsked: [] as string[],
    lockedAsked: [] as string[],
    protectedAsked: [] as Array<[string, any]>,
    verifyFail: [] as any[],
    verifyPass: [] as any[],
    logLines: [] as string[],
    taskUpdates: [] as any[],
    saved: [] as boolean[],
  };
  const registry = overrides.registry ?? {
    resolve: (fqn: string) => ({ fqn, dangerous: fqn === "orbloop:bash" }),
  };
  const input: any = {
    state,
    turn: overrides.turn ?? createTurnState(),
    toolCalls: overrides.toolCalls ?? [],
    isAutonomous: false,
    sessionId: "batch-session",
    myGroupContext: null,
    groups: overrides.groups ?? {
      isCrossGroupToolCall: () => false,
      getGroup: () => null,
      groupPolicy: () => ({ allowViewOthers: true, allowMessageOthers: true }),
    },
    toolRegistry: registry,
    toolExecutor: overrides.toolExecutor ?? {
      execute: async (fqn: string, args: any) => {
        state.tools.push([fqn, args]);
        return { success: true, output: `out:${fqn}` };
      },
    },
    autonomousToolFqns: overrides.autonomousToolFqns ?? new Set(["orbloop:read"]),
    resolveToolFqn: overrides.resolveToolFqn ?? ((n: string) => n),
    askPermission: async (toolName: string) => {
      state.permissionAsked.push(toolName);
      return overrides.allowDangerous ?? false;
    },
    askPermissionLocked: async (toolName: string) => {
      state.lockedAsked.push(toolName);
      return true;
    },
    askProtectedDelete: async (path: string, verdict: any) => {
      state.protectedAsked.push([path, verdict]);
      return overrides.allowProtectedDelete ?? false;
    },
    printInBox: (fqn: string) => { state.boxesIn.push(fqn); state.order.push(`in:${fqn}`); },
    printOutBox: (fqn: string) => { state.boxesOut.push(fqn); state.order.push(`out:${fqn}`); },
    sanitizeToolOutput: (o: string) => o,
    startSpinner: () => { state.order.push("spin:start"); return () => state.order.push("spin:stop"); },
    setToolAbortGlobal: (fn: any) => { state.abortHooks.push(fn); state.order.push(fn ? "abort:set" : "abort:clear"); },
    isGlobalAborted: () => false,
    autoVerify: overrides.autoVerify ?? (async () => ({ ran: false })),
    onVerifyFail: (v: any) => state.verifyFail.push(v),
    onVerifyPass: (v: any) => state.verifyPass.push(v),
    logEvent: (type: string, payload: any) => { state.events.push([type, payload]); },
    emitEngine: (e: any) => state.emitted.push(e),
    telemetry: { recordTool: (x: any) => state.events.push(["TELEMETRY_TOOL", x]) },
    messages: state.messages,
    cwd: "/tmp/fake-cwd",
    maxConcurrentTools: 1,
    taskRegistry: { updateStatus: (...args: any[]) => state.taskUpdates.push(args) },
    getTodoList: () => state.todoList,
    setTodoList: (list: any[]) => { state.todoList = list; },
    setActiveGoal: (goal: string) => { state.activeGoal = goal; },
    setGoalRow: (row: any) => { state.goalRow = row; },
    saveSessionState: (quiet?: boolean) => { state.saved.push(!!quiet); },
    ...overrides,
  };
  state.turn = input.turn;
  return { input, state };
}

test("plan/permission/concurrency: dangerous denied, safe executes, boxes/messages order, spinner/abort lifecycle", async () => {
  const { input, state } = baseInput({
    toolCalls: [
      { id: "t1", name: "orbloop:read", args: { path: "a.txt" } },
      { id: "t2", name: "orbloop:bash", args: { command: "echo hi" } },
    ],
    // executor exercises the write-outside-workspace gate too
    toolExecutor: {
      execute: async (fqn: string, args: any, ctx: any) => {
        state.tools.push([fqn, args]);
        await ctx.onWriteOutsideWorkspace("/outside/x.txt");
        return { success: true, output: `out:${fqn}` };
      },
    },
  });
  const res = await runToolBatch(input);

  assert.deepEqual(state.permissionAsked, ["orbloop_bash"], "only dangerous tools prompt");
  assert.deepEqual(state.tools.map((t: any) => t[0]), ["orbloop:read"], "denied tool never executes");
  assert.deepEqual(state.lockedAsked, ["write_outside_workspace"], "executor outside-write gate is bridged");
  assert.deepEqual(state.boxesIn, ["orbloop:read", "orbloop:bash"]);
  assert.deepEqual(state.boxesOut, ["orbloop:read", "orbloop:bash"]);

  // Result messages in tool-call order; denied error format; instrumentation.
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages[0].role, "tool");
  assert.equal(state.messages[0].toolCallId, "t1");
  assert.equal(state.messages[0].content, "out:orbloop:read");
  assert.equal(state.messages[1].toolCallId, "t2");
  assert.match(state.messages[1].content, /Denied by user/);
  const toolResults = state.events.filter((e: any) => e[0] === "TOOL_RESULT");
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0][1].success, true);
  assert.equal(toolResults[1][1].success, false);
  const telemetryTools = state.events.filter((e: any) => e[0] === "TELEMETRY_TOOL");
  assert.equal(telemetryTools.length, 1, "telemetry records executed tools only");
  assert.equal(telemetryTools[0][1].name, "orbloop:read");
  assert.equal(state.emitted.filter((e: any) => e.type === "tool_result").length, 2);

  // Order: prepass → IN boxes → spinner → execute → auto-verify → stop spinner
  // → clear abort. The spinner's stop() owns the line cleanup now, so there is
  // no separate "batch:done" erase step.
  assert.deepEqual(state.order, [
    "abort:clear",
    "in:orbloop:read",
    "in:orbloop:bash",
    "spin:start",
    "abort:set",
    "out:orbloop:read",
    "out:orbloop:bash",
    "spin:stop",
    "abort:clear",
  ]);
  assert.equal(state.turn.finishRequested, false);
  assert.deepEqual(res.modifiedFiles, []);
});

test("caution bash command is surfaced to audit and the permission prompt", async () => {
  let caution: any = null;
  let warning: any = null;
  const { input } = baseInput({
    toolCalls: [{ id: "c1", name: "orbloop:bash", args: { command: "echo x > out.txt" } }],
    classifyBash: () => ({ class: "caution", reason: "File write redirection" }),
    onCaution: (reason: string, args: any) => { caution = [reason, args]; },
    askPermission: async (_name: string, _args: any, cautionReason?: string) => { warning = cautionReason; return false; },
  });
  await runToolBatch(input);
  assert.deepEqual(caution, ["File write redirection", { command: "echo x > out.txt" }], "onCaution fires once with the reason");
  assert.equal(warning, "File write redirection", "caution is passed to the permission prompt");
});

test("autonomy and cross-group policy hard-deny without prompting or executing", async () => {
  const { input, state } = baseInput({
    isAutonomous: true,
    toolCalls: [
      { id: "a1", name: "orbloop:read", args: { path: "a" } },
      { id: "a2", name: "orbloop:write", args: { path: "b", content: "x" } },
    ],
    autonomousToolFqns: new Set(["orbloop:read"]),
  });
  await runToolBatch(input);
  assert.deepEqual(state.permissionAsked, [], "autonomous blocked tools never prompt");
  assert.deepEqual(state.tools.map((t: any) => t[0]), ["orbloop:read"]);
  const denied = state.messages.find((m: any) => m.toolCallId === "a2");
  assert.match(denied.content, /自主运行模式下禁止该操作/);

  const cross = baseInput({
    toolCalls: [{ id: "c1", name: "orbloop:send_message", args: { target: "x" } }],
    myGroupContext: { groupId: "g1", role: "member" },
    groups: {
      isCrossGroupToolCall: (fqn: string) => fqn === "orbloop:send_message",
      getGroup: () => ({ id: "g1" }),
      groupPolicy: () => ({ allowViewOthers: true, allowMessageOthers: false }),
    },
  });
  await runToolBatch(cross.input);
  assert.deepEqual(cross.state.permissionAsked, [], "hard-denied cross-group call doesn't prompt");
  assert.deepEqual(cross.state.tools, [], "hard-denied cross-group call doesn't execute");
  assert.match(cross.state.messages[0].content, /forbids messaging agents outside the group/);
});

test("autonomous dangerous tools require lead + allowAutonomousDangerous; bypass-style allow cannot override", async () => {
  const mk = (opts: { allowPolicy: boolean; role: string }) => baseInput({
    isAutonomous: true,
    toolCalls: [{ id: "d1", name: "orbloop:send_message", args: { target: "x" } }],
    autonomousToolFqns: new Set(["orbloop:send_message"]),
    registry: { resolve: () => ({ fqn: "orbloop:send_message", dangerous: true }) },
    myGroupContext: { groupId: "g1", role: opts.role },
    // Simulate permissionMode=bypass: askPermission would always return true.
    askPermission: async (toolName: string) => { (globalThis as any).__autoPermAsked = toolName; return true; },
    groups: {
      isCrossGroupToolCall: () => false,
      getGroup: () => ({ id: "g1" }),
      groupPolicy: () => ({ allowViewOthers: true, allowMessageOthers: true }),
      groupAllowsAutoDangerous: (m: any) => opts.allowPolicy && m?.role === "lead",
    },
  });
  try {
    const denied = mk({ allowPolicy: false, role: "lead" });
    await runToolBatch(denied.input);
    assert.equal((globalThis as any).__autoPermAsked, undefined, "policy-denied autonomous dangerous tool must not prompt/auto-allow");
    assert.deepEqual(denied.state.tools, [], "must not execute");
    assert.match(denied.state.messages[0].content, /requires group lead and allowAutonomousDangerous=true/);

    const member = mk({ allowPolicy: true, role: "member" });
    await runToolBatch(member.input);
    assert.deepEqual(member.state.tools, [], "non-lead member never gets autonomous dangerous tools");
    assert.match(member.state.messages[0].content, /requires group lead and allowAutonomousDangerous=true/);

    const allowed = mk({ allowPolicy: true, role: "lead" });
    await runToolBatch(allowed.input);
    assert.deepEqual(allowed.state.permissionAsked, [], "explicit group opt-in auto-allows (autonomous turn does not prompt)");
    assert.deepEqual(allowed.state.tools.map((t: any) => t[0]), ["orbloop:send_message"]);
  } finally { delete (globalThis as any).__autoPermAsked; }
});

test("finish_task control tool: clears live todo/goal, updates registry, never reaches executor", async () => {
  const todos = [
    { id: 1, content: "pending step", status: "pending" },
    { id: 2, content: "done step", status: "completed" },
  ];
  const { input, state } = baseInput({
    toolCalls: [{ id: "f1", name: "orbloop:finish_task", args: { summary: "blocked by api", status: "BLOCKED" } }],
    todoList: todos,
  });
  const res = await runToolBatch(input);
  assert.equal(state.turn.finishRequested, true);
  assert.equal(state.turn.finishStatus, "blocked");
  assert.equal(state.turn.finishSummary, "blocked by api");
  assert.deepEqual(state.tools, [], "finish_task never reaches shared executor");
  assert.deepEqual(state.todoList, []);
  assert.equal(state.activeGoal, "");
  assert.equal(state.goalRow, null);
  assert.deepEqual(state.taskUpdates, [
    ["1", "failed", undefined, "finish_task:blocked"],
    ["2", "completed", undefined, undefined],
  ]);
  assert.ok(state.events.some((e: any) => e[0] === "TASK_BLOCKED" && e[1].summary === "blocked by api"));
  assert.ok(state.emitted.some((e: any) => e.type === "todo" && e.todos.length === 0));
  assert.match(state.messages[0].content, /Task blocked: blocked by api/);
});

test("auto-verify: failure feeds back; second failure on same step cancels/blocks and saves state", async () => {
  const todos = [{ id: 7, content: "fix types", status: "in_progress" }];
  const vres = { ran: true, pass: false, summary: "tsc failed", errors: ["a.ts(1,1): error TS1", "b.ts(2,2): error TS2"] };
  const { input, state } = baseInput({
    toolCalls: [{ id: "w1", name: "orbloop:write", args: { path: "/tmp/fake-cwd/a.ts" } }],
    toolExecutor: { execute: async () => ({ success: true, output: "written", modifiedFiles: ["/tmp/fake-cwd/a.ts"] }) },
    todoList: todos,
    autoVerify: async () => vres,
    turn: createTurnState({ verifyFailures: 1, verifyStepKey: "7" }),
  });
  const res = await runToolBatch(input);
  assert.equal(state.verifyFail.length, 1);
  assert.equal(state.verifyPass.length, 0);
  assert.equal(state.turn.verifyFailures, 2);
  assert.equal(state.turn.verifyStepKey, "7");
  assert.equal(state.todoList[0].status, "cancelled", "step cancelled after two failures");
  assert.deepEqual(state.taskUpdates, [["7", "failed", undefined, "auto-verify failed twice"]]);
  assert.ok(state.events.some((e: any) => e[0] === "AUTO_VERIFY_BLOCKED" && e[1].step === 7));
  assert.deepEqual(state.saved, [true]);
  assert.ok(state.emitted.some((e: any) => e.type === "todo" && e.todos[0].status === "cancelled"));
  const sysMsg = state.messages.find((m: any) => m.role === "system");
  assert.ok(sysMsg, "verification failure is fed back to the model");
  assert.match(sysMsg.content, /tsc failed/);
  assert.match(sysMsg.content, /Step 7 was cancelled after two failed verifications/);
  assert.match(sysMsg.content, /a\.ts\(1,1\): error TS1/);
});

test("auto-verify: first failure only counts; pass resets the counter", async () => {
  const first = baseInput({
    toolCalls: [{ id: "w1", name: "orbloop:write", args: { path: "/tmp/fake-cwd/a.ts" } }],
    toolExecutor: { execute: async () => ({ success: true, output: "written", modifiedFiles: ["/tmp/fake-cwd/a.ts"] }) },
    todoList: [{ id: 3, content: "step", status: "in_progress" }],
    autoVerify: async () => ({ ran: true, pass: false, summary: "lint failed", errors: ["e1"] }),
    turn: createTurnState({ verifyFailures: 0, verifyStepKey: "" }),
  });
  const r1 = await runToolBatch(first.input);
  assert.equal(first.state.turn.verifyFailures, 1);
  assert.equal(first.state.turn.verifyStepKey, "3");
  assert.equal(first.state.todoList[0].status, "in_progress", "first failure does not cancel");
  assert.equal(first.state.taskUpdates.length, 0);
  assert.ok(first.state.messages.some((m: any) => m.role === "system" && /This is step 3: step/.test(m.content)));

  const pass = baseInput({
    toolCalls: [{ id: "w2", name: "orbloop:write", args: { path: "/tmp/fake-cwd/a.ts" } }],
    toolExecutor: { execute: async () => ({ success: true, output: "written", modifiedFiles: ["/tmp/fake-cwd/a.ts"] }) },
    todoList: [{ id: 3, content: "step", status: "in_progress" }],
    autoVerify: async () => ({ ran: true, pass: true, summary: "checks passed", errors: [] }),
    turn: createTurnState({ verifyFailures: 1, verifyStepKey: "3" }),
  });
  const r2 = await runToolBatch(pass.input);
  assert.equal(pass.state.turn.verifyFailures, 0);
  assert.equal(pass.state.turn.verifyStepKey, "");
  assert.equal(pass.state.verifyPass.length, 1);
  assert.equal(pass.state.verifyFail.length, 0);
  assert.equal(pass.state.messages.some((m: any) => m.role === "system"), false);
});

test("rm commands take a before/after snapshot and emit delete file_written + FILE_WRITTEN", async () => {
  const ws = mkdtempSync(join(tmpdir(), "ouro-batch-del-"));
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "keep.txt"), "keep");
  writeFileSync(join(ws, "src", "gone.txt"), "goodbye");
  setSecurityPathsConfig({ workspaceRoot: ws });
  try {
    const gone = join(ws, "src", "gone.txt");
    const bash = baseInput({
      allowDangerous: true,
      bashCwd: ws,
      toolCalls: [{ id: "rm-bash", name: "orbloop:bash", args: { command: "rm src/gone.txt", cwd: ws } }],
      toolExecutor: { execute: async () => { rmSync(gone); return { success: true, output: "removed" }; } },
    });
    await runToolBatch(bash.input);
    const fw = bash.state.emitted.filter((e: any) => e.type === "file_written");
    const del = fw.find((e: any) => e.path === gone && e.op === "delete");
    assert.ok(del, `bash rm must emit delete file_written: ${JSON.stringify(fw)}`);
    assert.ok(bash.state.events.some(([t, p]: any) => t === "FILE_WRITTEN" && p.path === gone && p.op === "delete"), "delete persisted in FILE_WRITTEN");
    assert.ok(!fw.some((e: any) => e.path === join(ws, "keep.txt")), "untouched file not reported");

    // Direct orbloop:rm tool (file is already gone when the result is indexed).
    const directPath = join(ws, "direct.txt");
    writeFileSync(directPath, "x");
    const direct = baseInput({
      toolCalls: [{ id: "rm-tool", name: "orbloop:rm", args: { path: directPath } }],
      toolExecutor: { execute: async () => { rmSync(directPath); return { success: true, output: "removed" }; } },
    });
    await runToolBatch(direct.input);
    const dfw = direct.state.emitted.filter((e: any) => e.type === "file_written");
    assert.ok(dfw.some((e: any) => e.path === directPath && e.op === "delete"), `direct rm must emit delete: ${JSON.stringify(dfw)}`);
    assert.ok(direct.state.events.some(([t, p]: any) => t === "FILE_WRITTEN" && p.path === directPath && p.op === "delete"));
  } finally {
    _resetSecurityPathsConfigForTest();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("mv commands take a before/after snapshot: source delete emitted, including moves out of workspace", async () => {
  const ws = mkdtempSync(join(tmpdir(), "ouro-batch-mv-"));
  const outside = mkdtempSync(join(tmpdir(), "ouro-batch-mv-out-"));
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.txt"), "alpha");
  writeFileSync(join(ws, "b.txt"), "beta");
  setSecurityPathsConfig({ workspaceRoot: ws });
  try {
    // Simple (unchained) mv — previously snapshotMode="none", so the vanished
    // source produced no delete event and the desktop kept a ghost row.
    const src = join(ws, "src", "a.txt");
    const dst = join(outside, "moved.txt");
    const outMove = baseInput({
      allowDangerous: true,
      bashCwd: ws,
      toolCalls: [{ id: "mv-out", name: "orbloop:bash", args: { command: "mv src/a.txt ../outside/moved.txt", cwd: ws } }],
      toolExecutor: { execute: async () => { renameSync(src, dst); return { success: true, output: "moved" }; } },
    });
    await runToolBatch(outMove.input);
    const outFw = outMove.state.emitted.filter((e: any) => e.type === "file_written");
    assert.ok(outFw.some((e: any) => e.path === src && e.op === "delete"), `move-out must emit source delete: ${JSON.stringify(outFw)}`);
    assert.ok(outMove.state.events.some(([t, p]: any) => t === "FILE_WRITTEN" && p.path === src && p.op === "delete"), "delete persisted in transcript events");

    // In-workspace move: old path deleted, new path written.
    const oldPath = join(ws, "b.txt");
    const newPath = join(ws, "b-renamed.txt");
    const inMove = baseInput({
      allowDangerous: true,
      bashCwd: ws,
      toolCalls: [{ id: "mv-in", name: "orbloop:bash", args: { command: "mv b.txt b-renamed.txt", cwd: ws } }],
      toolExecutor: { execute: async () => { renameSync(oldPath, newPath); return { success: true, output: "moved" }; } },
    });
    await runToolBatch(inMove.input);
    const inFw = inMove.state.emitted.filter((e: any) => e.type === "file_written");
    assert.ok(inFw.some((e: any) => e.path === oldPath && e.op === "delete"), `in-workspace move must delete source: ${JSON.stringify(inFw)}`);
    assert.ok(inFw.some((e: any) => e.path === newPath && (e.op === "write" || e.op === "edit")), "in-workspace move must record destination");
  } finally {
    _resetSecurityPathsConfigForTest();
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #76 review — protected deletes: ONE confirmation, never cached,
// never covered by [a]/[A], and hard-deny targets ask nothing at all.
// ---------------------------------------------------------------------------

const RM_REGISTRY = { resolve: (fqn: string) => ({ fqn, dangerous: fqn === "orbloop:rm" }) };

test("protected delete: rm node_modules asks exactly ONE explicit question and then executes", async () => {
  const ws = mkdtempSync(join(tmpdir(), "ouro-batch-del-"));
  setSecurityPathsConfig({ workspaceRoot: ws });
  const nm = join(ws, "node_modules");
  mkdirSync(join(nm, "pkg"), { recursive: true });
  try {
    let hookCalls = 0;
    const { input, state } = baseInput({
      registry: RM_REGISTRY,
      toolCalls: [{ id: "rm-nm", name: "orbloop:rm", args: { path: nm, recursive: true } }],
      allowProtectedDelete: true,
      toolExecutor: {
        execute: async (fqn: string, args: any, ctx: any) => {
          state.tools.push([fqn, args]);
          hookCalls++;
          const ok = await ctx.onProtectedDelete(args.path);
          return ok ? { success: true, output: "Deleted" } : { success: false, output: "", error: "denied" };
        },
      },
    });
    const res = await runToolBatch(input);
    assert.deepEqual(state.permissionAsked, [], "no separate generic rm prompt — the confirmation replaces it");
    assert.equal(state.protectedAsked.length, 1, "exactly one question for one delete");
    assert.equal(state.protectedAsked[0][0], nm, "the question names the concrete path");
    assert.match(String(state.protectedAsked[0][1].reason), /node_modules/, "and says which protected target it is");
    assert.equal(hookCalls, 1, "the tool consulted the hook once");
    assert.equal(res.results[0].success, true, String(res.results[0].error || ""));
  } finally {
    _resetSecurityPathsConfigForTest();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("protected delete: a declined confirmation refuses with the exit; a hard-deny target never prompts", async () => {
  const ws = mkdtempSync(join(tmpdir(), "ouro-batch-del2-"));
  setSecurityPathsConfig({ workspaceRoot: ws });
  try {
    const declined = baseInput({
      registry: RM_REGISTRY,
      toolCalls: [{ id: "rm-nm", name: "orbloop:rm", args: { path: join(ws, "node_modules"), recursive: true } }],
      allowProtectedDelete: false,
    });
    const resDeclined = await runToolBatch(declined.input);
    assert.equal(declined.state.protectedAsked.length, 1, "asked once");
    assert.deepEqual(declined.state.tools, [], "declined → the tool never runs");
    assert.match(String(resDeclined.results[0].error || ""), /出口：/, "the refusal keeps the exit");

    // `.git` and the workspace root are hard denies: no question is even worth asking.
    for (const target of [join(ws, ".git"), ws]) {
      const hard = baseInput({
        registry: RM_REGISTRY,
        toolCalls: [{ id: "rm-h", name: "orbloop:rm", args: { path: target, recursive: true } }],
        allowProtectedDelete: true,
      });
      const res = await runToolBatch(hard.input);
      assert.deepEqual(hard.state.protectedAsked, [], `no prompt for a hard-deny target: ${target}`);
      assert.deepEqual(hard.state.permissionAsked, [], `and no generic prompt either: ${target}`);
      assert.deepEqual(hard.state.tools, [], `hard-deny target never executes: ${target}`);
      assert.match(String(res.results[0].error || ""), /出口：/, `hard-deny keeps the exit: ${target}`);
    }

    // An ordinary subdirectory still takes the normal dangerous-tool prompt.
    mkdirSync(join(ws, "dist"), { recursive: true });
    const ordinary = baseInput({
      registry: RM_REGISTRY,
      toolCalls: [{ id: "rm-dist", name: "orbloop:rm", args: { path: join(ws, "dist"), recursive: true } }],
      allowDangerous: true,
    });
    await runToolBatch(ordinary.input);
    assert.deepEqual(ordinary.state.permissionAsked, ["orbloop_rm"], "ordinary delete: one normal prompt");
    assert.deepEqual(ordinary.state.protectedAsked, [], "and no protected question");
  } finally {
    _resetSecurityPathsConfigForTest();
    rmSync(ws, { recursive: true, force: true });
  }
});
