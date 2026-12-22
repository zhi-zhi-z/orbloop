// Direct tests for session/persist.ts: state-injected meta/usage/run-state
// persistence + leaf fork/archive helpers. No repl bootstrap needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataPath } from "../src/data-home.js";
import {
  writeForkTranscript, archiveSessionData, stampOwnerMeta, loadPersistentRole, stampRoleMeta,
  loadPersistentUsage, persistUsageMeta, saveSessionState, applyRunState,
} from "../src/session/persist.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-persist-test-"));
const oldHome = process.env.OUROBOROS_DATA_HOME;
const oldAgent = process.env.OUROBOROS_AGENT_ID;
const oldRole = process.env.OUROBOROS_ROLE;
process.env.OUROBOROS_DATA_HOME = HOME;
delete process.env.OUROBOROS_AGENT_ID;
delete process.env.OUROBOROS_ROLE;

test.after(() => {
  if (oldHome === undefined) delete process.env.OUROBOROS_DATA_HOME; else process.env.OUROBOROS_DATA_HOME = oldHome;
  if (oldAgent === undefined) delete process.env.OUROBOROS_AGENT_ID; else process.env.OUROBOROS_AGENT_ID = oldAgent;
  if (oldRole === undefined) delete process.env.OUROBOROS_ROLE; else process.env.OUROBOROS_ROLE = oldRole;
  try { rmSync(HOME, { recursive: true, force: true }); } catch {}
});

function sessionDir(sid: string): string {
  const d = dataPath("sessions", sid);
  mkdirSync(d, { recursive: true });
  return d;
}
function fakeState(sid: string, overrides: any = {}): any {
  const restored: any[] = [];
  const s: any = {
    sessionId: sid, instanceName: "Tester", model: "test-model",
    conversationHistory: [], userInputs: [], ctxUsage: 0.25, tokenRate: 3, activeAgents: 0,
    activeGoal: "", activeGoalSession: "", goalRow: null, todoList: [],
    persistentRole: undefined,
    persistentUsage: { cumulative: null, last: null, cost: { dayKey: "", dayUsd: 0, sessionUsd: 0 } },
    services: {
      taskRegistry: {
        getAllTasks: () => [{ id: 7, content: "persisted task", status: "pending", createdAt: 1 }],
        restore: (tasks: any[]) => { restored.push(...tasks); },
      },
      memoryStorage: { counts: () => ({ working: 2, longterm: 1 }) },
      restored,
    },
    ...overrides,
  };
  return s;
}

test("meta: owner stamp preserves other fields; role load/stamp (including empty clear); env no-op; malformed tolerated", () => {
  const sid = "persist-meta";
  const dir = sessionDir(sid);
  const mPath = join(dir, "meta.json");
  writeFileSync(mPath, JSON.stringify({ role: "old-role", createdAt: "keep-me" }));

  const s = fakeState(sid);
  delete process.env.OUROBOROS_AGENT_ID;
  stampOwnerMeta(s);
  assert.equal(JSON.parse(readFileSync(mPath, "utf-8")).owner, undefined, "no agent id → no owner stamp");

  process.env.OUROBOROS_AGENT_ID = "agent-42";
  stampOwnerMeta(s);
  let meta = JSON.parse(readFileSync(mPath, "utf-8"));
  assert.deepEqual(meta.owner, { agentId: "agent-42", name: "Tester" });
  assert.equal(meta.role, "old-role", "owner stamp preserves role");
  assert.equal(meta.createdAt, "keep-me", "owner stamp preserves other fields");

  const s2 = fakeState(sid);
  loadPersistentRole(s2);
  assert.equal(s2.persistentRole, "old-role");

  process.env.OUROBOROS_ROLE = "reviewer";
  stampRoleMeta(s);
  meta = JSON.parse(readFileSync(mPath, "utf-8"));
  assert.equal(meta.role, "reviewer");
  assert.deepEqual(meta.owner, { agentId: "agent-42", name: "Tester" }, "role stamp preserves owner");

  process.env.OUROBOROS_ROLE = "";
  stampRoleMeta(s);
  assert.equal(JSON.parse(readFileSync(mPath, "utf-8")).role, "", "empty role clears the durable copy");
  delete process.env.OUROBOROS_ROLE;
  writeFileSync(mPath, JSON.stringify({ role: "keep" }));
  stampRoleMeta(s);
  assert.equal(JSON.parse(readFileSync(mPath, "utf-8")).role, "keep", "no env role → no-op");

  // Missing + malformed meta never throw.
  const missing = fakeState("persist-missing-meta");
  loadPersistentRole(missing);
  assert.equal(missing.persistentRole, undefined);
  loadPersistentUsage(missing);
  assert.equal(missing.persistentUsage.cumulative, null);
  writeFileSync(mPath, "{not json");
  stampOwnerMeta(s);
  stampRoleMeta(s);
  loadPersistentRole(s2);
  loadPersistentUsage(fakeState(sid));
  persistUsageMeta(fakeState(sid));
});

test("usage: load normalizes cumulative/last/cost; persist preserves role/owner and tolerates missing/malformed meta", () => {
  const sid = "persist-usage";
  const dir = sessionDir(sid);
  const mPath = join(dir, "meta.json");
  const cumulative = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
  const last = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
  writeFileSync(mPath, JSON.stringify({
    role: "keep-role", owner: { agentId: "a", name: "n" },
    usage: { cumulative, last, cost: { dayKey: "2026-12-22", dayUsd: 0.12, sessionUsd: "0.34" } },
  }));
  const s = fakeState(sid);
  loadPersistentUsage(s);
  assert.deepEqual(s.persistentUsage.cumulative, cumulative);
  assert.deepEqual(s.persistentUsage.last, last);
  assert.deepEqual(s.persistentUsage.cost, { dayKey: "2026-12-22", dayUsd: 0.12, sessionUsd: 0.34 });

  s.persistentUsage.cumulative = { promptTokens: 20, completionTokens: 10, totalTokens: 30 };
  persistUsageMeta(s);
  const meta = JSON.parse(readFileSync(mPath, "utf-8"));
  assert.deepEqual(meta.usage.cumulative, { promptTokens: 20, completionTokens: 10, totalTokens: 30 });
  assert.equal(meta.role, "keep-role", "usage persist preserves role");
  assert.deepEqual(meta.owner, { agentId: "a", name: "n" });

  // Missing meta: both no-throw.
  const miss = fakeState("persist-usage-missing");
  loadPersistentUsage(miss);
  persistUsageMeta(miss);
  // Malformed meta: both no-throw and state stays defaults.
  const bad = sessionDir("persist-usage-bad");
  writeFileSync(join(bad, "meta.json"), "not-json");
  const bs = fakeState("persist-usage-bad");
  loadPersistentUsage(bs);
  assert.equal(bs.persistentUsage.cumulative, null);
  persistUsageMeta(bs);
});

test("saveSessionState: caps history/inputs, includes tasks/goal/counts, auto-creates dir, swallows write failures", () => {
  const sid = "persist-save";
  sessionDir(sid);
  const s = fakeState(sid);
  s.conversationHistory = Array.from({ length: 45 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `msg-${i}` }));
  s.userInputs = Array.from({ length: 25 }, (_, i) => `input-${i}`);
  s.activeGoal = "finish refactor";
  s.todoList = [{ id: 1, content: "todo", status: "pending" }];
  saveSessionState(s);
  const p = join(dataPath("sessions", sid), "session-state.json");
  const snap = JSON.parse(readFileSync(p, "utf-8"));
  assert.equal(snap.sessionId, sid);
  assert.equal(snap.model, "test-model");
  assert.equal(snap.conversationHistory.length, 40);
  assert.equal(snap.conversationHistory[0].content, "msg-5", "keeps last 40");
  assert.equal(snap.userInputs.length, 20);
  assert.equal(snap.userInputs[0], "input-5");
  assert.equal(snap.goal, "finish refactor");
  assert.deepEqual(snap.todos, [{ id: 1, content: "todo", status: "pending" }]);
  assert.equal(snap.tasks[0].content, "persisted task");
  assert.deepEqual(snap.memoryCounts, { working: 2, longterm: 1 });
  assert.equal(snap.ctxUsage, 0.25);
  assert.equal(snap.tokenRate, 3);
  assert.ok(!Number.isNaN(Date.parse(snap.savedAt)));

  // Missing session dir → auto-created.
  saveSessionState(fakeState("persist-save-new"));
  assert.ok(existsSync(join(dataPath("sessions", "persist-save-new"), "session-state.json")));

  // session dir path is a file → mkdir failure must be swallowed.
  const blockedSid = "persist-save-blocked";
  writeFileSync(dataPath("sessions", blockedSid), "i am a file");
  assert.doesNotThrow(() => saveSessionState(fakeState(blockedSid)));

  // session-state.json is a directory → write failure caught.
  const badSid = "persist-save-badfile";
  const badDir = sessionDir(badSid);
  mkdirSync(join(badDir, "session-state.json"));
  assert.doesNotThrow(() => saveSessionState(fakeState(badSid)));
});

test("applyRunState: restores goal/todos/tasks and binds goal to CURRENT session; missing state yields empty defaults", () => {
  const oldSid = "persist-apply-old";
  const dir = sessionDir(oldSid);
  writeFileSync(join(dir, "session-state.json"), JSON.stringify({
    goal: "old goal",
    todos: [{ id: 1, content: "restore me", status: "pending" }, { garbage: true }],
    tasks: [{ taskId: "t1", content: "task one", status: "pending" }],
  }));
  const s = fakeState("persist-apply-current");
  s.activeGoalSession = "before";
  s.goalRow = { id: 99 };
  applyRunState(s, oldSid);
  assert.equal(s.activeGoal, "old goal");
  assert.equal(s.activeGoalSession, "persist-apply-current", "goal binds to current session, not sid");
  assert.equal(s.goalRow, null);
  assert.deepEqual(s.todoList, [{ id: 1, content: "restore me", status: "pending" }]);
  assert.equal(s.services.restored.length, 1);
  assert.equal(s.services.restored[0].taskId, "t1");

  const empty = fakeState("persist-apply-empty");
  applyRunState(empty, "no-such-session");
  assert.equal(empty.activeGoal, "");
  assert.equal(empty.activeGoalSession, "persist-apply-empty");
  assert.deepEqual(empty.todoList, []);
  assert.deepEqual(empty.services.restored, []);
});

test("writeForkTranscript: emits resumable event sequence incl. tool calls/results and malformed args fallback", () => {
  const sid = "persist-fork-transcript";
  writeForkTranscript(sid, [
    null,
    { role: "user", content: "hi" },
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", function: { name: "ouroboros:read", arguments: '{"path":"a.txt"}' } }, { id: "call-2", function: { name: "ouroboros:ls", arguments: "{bad" } }] },
    { role: "tool", toolCallId: "call-1", content: "file body", success: true },
    { role: "assistant", content: "done", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } },
  ]);
  const file = join(dataPath("sessions", sid), "transcript.jsonl");
  assert.ok(existsSync(file));
  const events = readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.type), [
    "USER_INPUT", "TOOL_CALL", "TOOL_CALL", "LLM_RESPONSE_COMPLETE", "TOOL_RESULT", "LLM_RESPONSE_COMPLETE",
  ]);
  assert.equal(events[0].payload.text, "hi");
  assert.equal(events[1].payload.name, "ouroboros:read");
  assert.deepEqual(events[1].payload.args, { path: "a.txt" });
  assert.deepEqual(events[2].payload.args, {}, "malformed tool args fall back to {}");
  assert.equal(events[3].payload.finishReason, "tool_calls");
  assert.equal(events[4].payload.output, "file body");
  assert.equal(events[5].payload.fullText, "done");
  assert.deepEqual(events[5].payload.usage, { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
});

test("archiveSessionData: renames transcript + state to .bak and leaves empty transcript; missing dir is no-op", () => {
  const sid = "persist-archive";
  const dir = sessionDir(sid);
  writeFileSync(join(dir, "transcript.jsonl"), "old transcript\n");
  writeFileSync(join(dir, "session-state.json"), "old state\n");
  archiveSessionData(sid);
  assert.equal(readFileSync(join(dir, "transcript.jsonl"), "utf-8"), "");
  assert.equal(existsSync(join(dir, "session-state.json")), false);
  const files = readdirSync(dir);
  assert.ok(files.some((f) => f.startsWith("transcript.jsonl.bak-")));
  assert.ok(files.some((f) => f.startsWith("session-state.json.bak-")));
  assert.ok(statSync(join(dir, files.find((f) => f.startsWith("transcript.jsonl.bak-"))!)).size > 0);
  assert.doesNotThrow(() => archiveSessionData("persist-archive-nonexistent"));
});
