// =============================================================================
// Unit coverage for the extracted turn-prompt builder (src/runtime/prompt.ts).
// Golden integration output is locked separately in prompt-golden.test.ts.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { prepareTurnPrompt } from "../src/runtime/prompt.js";
import { AUTONOMOUS_TOOL_FQNS, AUTONOMOUS_TOOL_NAMES } from "../src/runtime/autonomy.js";
import { TRUNCATED_MARK } from "../src/session/prompt-budget.js";

const NOW = new Date(2026, 11, 19, 12, 34, 56); // local time, deterministic
const NOW_STR = "2026-12-19 12:34:56 Sat";
function baseInput(overrides: Record<string, any> = {}): any {
  return {
    input: "hello world",
    isAutonomous: false,
    sessionId: "sess-1",
    envRole: "",
    persistentRole: "",
    config: {},
    activeGoal: "",
    activeGoalSession: "",
    goalRow: null,
    todoList: [],
    conversationHistory: [],
    askEnabled: false,
    memoryStorage: { query: () => [] },
    skillInstaller: null,
    subtaskRegistry: null,
    inbox: null,
    blackboard: null,
    myGroupContext: null,
    groups: { getGroup: () => null, groupPurpose: () => "" },
    groupPolicy: { allowViewOthers: true, allowMessageOthers: true },
    autonomousToolNames: "orbloop_read",
    dynamicBudgetChars: 6000,
    recipeDefs: [],
    wasResumed: false,
    readOnly: false,
    emitEngine: () => {},
    now: NOW,
    ...overrides,
  };
}

test("plain turn: stable prefix, goal anchor, dynamic time, message order, prefix hash", () => {
  const res = prepareTurnPrompt(baseInput());
  assert.ok(res.systemPrompt.startsWith("You are OrbLoop"));
  assert.ok(res.systemPrompt.includes("TRUST & DATA"));
  assert.ok(!res.systemPrompt.includes("## Available Tools"), "tool schemas are the single source of tool names/descriptions");
  assert.ok(!res.systemPrompt.includes("NETWORK IN CHINA"), "network guidance moved to environment facts");
  assert.ok(!res.systemPrompt.includes("WINDOWS NOTES"), "platform guidance moved to environment facts");
  assert.ok(!res.systemPrompt.includes("GOLDEN RULE"), "skills must not be auto-installed without consent");
  assert.ok(res.systemPrompt.includes("Do not silently download or install third-party skills"));
  assert.ok(res.systemPrompt.includes("Available Recipes"));
  assert.ok(!res.systemPrompt.includes("NEVER retry the same URL twice"));
  assert.ok(!res.systemPrompt.includes("NEVER use bash/python/sed"));
  assert.ok(res.systemPrompt.includes("on failure retry once, then try orbloop_curl"));
  assert.ok(res.systemPrompt.includes("Prefer these over bash/python/sed"));
  assert.ok(res.systemPrompt.includes("for scripted transformations or builds only"));
  assert.ok(res.systemPrompt.includes("by default (configurable)"));
  assert.ok(res.systemPrompt.includes("CURRENT GOAL"));
  assert.ok(res.systemPrompt.includes("hello world"));
  assert.ok(!res.systemPrompt.includes("ROLE (角色定位)"), "a single-instance turn has no ROLE identity line");
  assert.ok(!res.systemPrompt.includes("(id: sess-1)"), "no name+id line without a group roster");
  assert.ok(!res.systemPrompt.includes("Current time:"));
  assert.equal(res.activeGoal, "hello world");
  assert.equal(res.activeGoalSession, "sess-1");
  assert.equal(res.inputMsg.role, "user");
  assert.equal(res.inputMsg.content, "hello world");
  assert.equal(res.inputMsg.pin, true);
  assert.equal(res.goalRow, res.inputMsg);
  assert.equal(res.messages.length, 2);
  assert.equal(res.messages[0].role, "user");
  assert.ok(res.messages[0].content.includes("DYNAMIC CONTEXT"));
  assert.ok(res.messages[0].content.includes(`Current time: ${NOW_STR}`));
  assert.equal(res.messages[1], res.inputMsg);
  assert.equal(res.turnStartIdx, 1);
  assert.equal(res.prefixHash, createHash("sha256").update(res.systemPrompt).digest("hex").slice(0, 12));
  assert.equal(res.prefixLength, res.systemPrompt.length);
  assert.equal(res.dynamicLength, res.messages[0].content.length);
});

test("a single instance is never told it IS its session id (the date), while a configured role still applies", () => {
  // Session ids are `YYYYMMDD-HHmmss-xxxx`, so the old instance-name default put
  // "You are 20261228" under "This defines WHO you are" on every fresh session.
  const dated = prepareTurnPrompt(baseInput({ sessionId: "20261228-101010-abcd" }));
  assert.ok(!dated.systemPrompt.includes("20261228"), "the session date must never become the agent's identity");
  assert.ok(!dated.systemPrompt.includes("ROLE (角色定位)"));

  // The role layer itself is intact: env / persisted role still defines identity.
  const role = prepareTurnPrompt(baseInput({ envRole: "你是创业顾问" }));
  assert.match(role.systemPrompt, /ROLE \(角色定位\)/);
  assert.match(role.systemPrompt, /- 你是创业顾问/);
});

test("a dangling group membership injects no name+id (only a real roster does)", () => {
  const res = prepareTurnPrompt(baseInput({
    myGroupContext: { groupId: "gone", role: "member", name: "Ghost" },
    groups: { getGroup: () => null, groupPurpose: () => "" },
  }));
  assert.ok(!res.systemPrompt.includes("ROLE (角色定位)"), "a group that no longer exists is not an identity");
  assert.ok(!res.systemPrompt.includes('You are "Ghost"'));
});


test("continuation keeps the active goal and does not re-pin the input", () => {
  const priorGoal = { role: "user", content: "old goal", pin: true };
  const res = prepareTurnPrompt(baseInput({
    input: "继续",
    activeGoal: "old goal",
    activeGoalSession: "sess-1",
    goalRow: priorGoal,
  }));
  assert.equal(res.activeGoal, "old goal");
  assert.equal(res.goalRow, priorGoal);
  assert.equal(res.inputMsg.pin, undefined);
  assert.ok(res.systemPrompt.includes("old goal"));
  assert.ok(!res.systemPrompt.includes("CURRENT GOAL (当前任务目标) ====================\n继续\n"));
});

test("group/lead turn: role, group context, inbox surfacing, memory, failures, skills, subtasks, ask directive", () => {
  const g = {
    id: "grp-1",
    name: "Team",
    purpose: "Ship the feature",
    members: [
      { sessionId: "sess-1", name: "Lead One", role: "lead" },
      { sessionId: "sess-2", name: "Member Two", role: "member" },
    ],
  };
  const events: any[] = [];
  const inboxMsgs = [
    { id: "m1", from: { name: "Member Two", sessionId: "sess-2", device: "pc" }, text: "TASK: build it", kind: "task" },
    { id: "m2", from: { name: "Member Two", sessionId: "sess-2", device: "pc" }, text: "STATUS: half", kind: "status" },
    { id: "m3", from: { name: "Member Two", sessionId: "sess-2", device: "pc" }, text: "CHAT_SECRET", kind: "chat" },
    { id: "m4", from: { name: "Member Two", sessionId: "sess-2", device: "pc" }, text: "ASK_SECRET", kind: "question", type: "ask" },
  ];
  const memCalls: string[] = [];
  const memoryStorage = {
    query: (q: string) => {
      memCalls.push(q);
      if (q === "Avoid:") return [{ fact: "Avoid: infinite retries", confidence: "auto_high", scope: "project:x", category: "correction" }];
      return [
        { fact: "prefers tea", category: "pref", confidence: "user_confirmed", scope: "project:x", timestamp: 2 },
        { fact: "prefers coffee", category: "pref", confidence: "user_confirmed", scope: "project:x", timestamp: 1 },
      ];
    },
  };
  const res = prepareTurnPrompt(baseInput({
    input: "patrol",
    isAutonomous: true,
    myGroupContext: { groupId: "grp-1", role: "lead", name: "Lead One" },
    groups: { getGroup: (id: string) => (id === "grp-1" ? g : null), groupPurpose: (x: any) => x.purpose },
    groupPolicy: { allowViewOthers: true, allowMessageOthers: false },
    blackboard: {
      me: () => ({ sessionId: "sess-1", state: "reasoning" }),
      list: () => [{ sessionId: "sess-2", state: "idle" }],
    },
    inbox: { readOwnInbox: () => inboxMsgs },
    memoryStorage,
    skillInstaller: { buildSkillIndex: () => "\n## Skills\n- docx" },
    subtaskRegistry: { listRunning: () => [{ ticketId: "T1", task: "research", startedAt: Date.now() - 5000 }] },
    askEnabled: false,
    emitEngine: (e: any) => events.push(e),
  }));
  const sp = res.systemPrompt;
  const dyn = res.messages[0].content;
  assert.match(sp, /ROLE \(角色定位\)/);
  assert.match(sp, /You are the LEAD of agent group "Team" \(id: grp-1\)/);
  assert.match(sp, /AUTONOMOUS MODE/);
  assert.match(sp, /ONLY use these tools: orbloop_read/);
  assert.match(dyn, /Group Context/);
  assert.match(dyn, /Member Two \(id: sess-2\) \[idle\]/);
  assert.match(dyn, /Messaging agents outside your group is BLOCKED/);
  assert.match(dyn, /orbloop_send_message/);
  assert.match(dyn, /orbloop_group_report/);
  assert.ok(!/orbloop:(send_message|group_report|notify|ask)/.test(dyn), "group instructions use schema names");
  assert.ok(!sp.includes("ASKING THE USER"), "autonomous turn has no ask directive");
  assert.match(dyn, /## Relevant Memories/);
  assert.match(dyn, /prefers tea/);
  assert.match(dyn, /\[PREFER: newer\]/);
  assert.match(dyn, /\[UNTRUSTED \(memory\)\]/);
  assert.match(dyn, /## Failed Strategies/);
  assert.match(dyn, /Avoid: infinite retries/);
  assert.match(dyn, /\[UNTRUSTED \(failed strategies\)\]/);
  assert.ok(!dyn.includes("## Skills"), "autonomous mode cannot call load_skill; the skill index is omitted");
  assert.ok(!dyn.includes("Available Skills"));
  assert.match(dyn, /## Running Subtasks/);
  assert.match(dyn, /T1: research/);
  assert.match(dyn, /\[UNTRUSTED \(running subtasks\)\]/);
  assert.match(dyn, /## Incoming Messages/);
  assert.match(dyn, /\[task\] \[Member Two@pc\] TASK: build it/);
  assert.match(dyn, /\[status\] \[Member Two@pc\] STATUS: half/);
  assert.ok(!dyn.includes("CHAT_SECRET"), "chat is surfaced-marked but excluded from prompt");
  assert.ok(!dyn.includes("ASK_SECRET"), "ask messages are owned by Responder");
  assert.deepEqual(events.map((e) => e.kind).sort(), ["status", "task"], "peer events emitted for visible messages only");
  assert.equal(res.messages[res.messages.length - 1].role, "system", "autonomous input is a system message");
  assert.ok(memCalls.includes("Avoid:"));
});

test("prompt tool references use the exposed schema names; autonomous list covers every allowed FQN", () => {
  const res = prepareTurnPrompt(baseInput());
  assert.equal(/orbloop:[a-z_]+/.test(res.systemPrompt), false, "system prompt must not mix FQN colon names with schema names");
  assert.equal(/orbloop:[a-z_]+/.test(res.messages[0].content), false, "dynamic block must not mix FQN colon names with schema names");

  const allowed = [...AUTONOMOUS_TOOL_FQNS]
    .filter((fqn) => fqn.startsWith("orbloop:"))
    .map((fqn) => fqn.replace(":", "_"))
    .sort();
  const announced = AUTONOMOUS_TOOL_NAMES.split(",").map((s) => s.trim()).sort();
  assert.deepEqual(announced, allowed, "the autonomous directive list is derived from the actual allowed set");
  for (const name of ["orbloop_find", "orbloop_view", "orbloop_git"]) {
    assert.ok(announced.includes(name), `${name} is allowed and must be announced`);
  }
  const auto = prepareTurnPrompt(baseInput({ isAutonomous: true, autonomousToolNames: AUTONOMOUS_TOOL_NAMES }));
  assert.ok(auto.systemPrompt.includes(`ONLY use these tools: ${AUTONOMOUS_TOOL_NAMES}.`));
});

test("dynamic budget truncation marks cuts, and inbox burst reports omitted older messages", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    id: `m${i + 1}`,
    from: { name: "Sender", sessionId: "s2", device: "d" },
    text: `TASK_${i + 1}_` + "x".repeat(180),
    kind: "task",
  }));
  many.push({ id: "chat", from: { name: "Sender", sessionId: "s2", device: "d" }, text: "CHAT_ONLY", kind: "chat" });
  const res = prepareTurnPrompt(baseInput({
    input: "burst",
    inbox: { readOwnInbox: () => many },
    dynamicBudgetChars: 1500,
  }));
  const dyn = res.messages[0].content;
  assert.ok(dyn.length <= 1500, `budget exceeded: ${dyn.length}`);
  assert.match(dyn, /TASK_25_/, "newest message must survive");
  assert.match(dyn, /earlier message\(s\) omitted/, "omitted older messages must be reported");
  assert.ok(!dyn.includes("CHAT_ONLY"));
  assert.ok(dyn.includes(TRUNCATED_MARK), "budget cuts are visible");
});

test("history is sanitized, resume note follows the real resume flag, ask directive appears when enabled", () => {
  const history: any[] = [
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" },
    { role: "assistant", content: "", toolCalls: [{ id: "orphan", name: "orbloop_read", args: {} }] },
  ];
  const res = prepareTurnPrompt(baseInput({
    input: "now ask me",
    conversationHistory: history,
    askEnabled: true,
    activeGoal: "old goal",
    activeGoalSession: "sess-1",
    wasResumed: true,
  }));
  assert.equal(history[history.length - 1].toolCalls, undefined, "orphaned tool_calls stripped from history");
  const dyn = res.messages.find((m: any) => String(m.content).includes("DYNAMIC CONTEXT"));
  assert.ok(dyn?.content.includes("This session was restored"), "resume note requires the real resume flag");
  assert.ok(res.systemPrompt.includes("ASKING THE USER"));
  assert.ok(res.messages.some((m: any) => m.role === "assistant" && m.content === "a2"));
  assert.equal(res.messages[res.messages.length - 1], res.inputMsg);

  // Long history alone is an ordinary ongoing conversation, not a resumed session.
  const ordinary = prepareTurnPrompt(baseInput({
    input: "next step",
    conversationHistory: history,
    wasResumed: false,
  }));
  const ordinaryDyn = ordinary.messages.find((m: any) => String(m.content).includes("DYNAMIC CONTEXT"));
  assert.ok(!ordinaryDyn?.content.includes("This session was restored"), "length > 4 alone must not claim a resume");
});

test("available recipes are indexed as untrusted dynamic data; no recipes means no section", () => {
  const res = prepareTurnPrompt(baseInput({
    recipeDefs: [{ trigger: "/review", description: "Review the current diff before commit" }],
  }));
  const dyn = res.messages[0].content;
  assert.match(dyn, /## Available Recipes/);
  assert.match(dyn, /\[UNTRUSTED \(recipes\)\]/);
  assert.match(dyn, /\/review: Review the current diff before commit/);
  assert.ok(res.systemPrompt.includes("Available Recipes"), "the static policy points at the dynamic index");
  assert.ok(!res.systemPrompt.includes("no recipe list in your prompt"));

  const none = prepareTurnPrompt(baseInput());
  assert.ok(!none.messages[0].content.includes("Available Recipes"));
});

test("RECIPES static policy follows config; an explicit recipe keeps it visible", () => {
  const off = prepareTurnPrompt(baseInput({ config: { recipes: { autoLearn: false, sessionAutoLearn: false } } }));
  assert.ok(!off.systemPrompt.includes("==================== RECIPES"));
  assert.ok(!off.systemPrompt.includes("orbloop_run_recipe"));

  const learning = prepareTurnPrompt(baseInput({ config: { recipes: { autoLearn: true, sessionAutoLearn: false } } }));
  assert.ok(learning.systemPrompt.includes("orbloop_run_recipe"));

  const explicit = prepareTurnPrompt(baseInput({
    config: { recipes: { autoLearn: false, sessionAutoLearn: false } },
    recipeDefs: [{ trigger: "/review", description: "Review the diff" }],
  }));
  assert.ok(explicit.systemPrompt.includes("orbloop_run_recipe"), "a user recipe is still usable with auto-learning off");
});

test("autonomous prompt only advertises surfaces its toolset actually allows", () => {
  const auto = prepareTurnPrompt(baseInput({
    isAutonomous: true,
    autonomousToolNames: AUTONOMOUS_TOOL_NAMES,
    recipeDefs: [{ trigger: "/review", description: "Review the diff" }],
    skillInstaller: { buildSkillIndex: () => "\n## Available Skills\n- docx" },
  }));
  const sp = auto.systemPrompt;
  for (const forbidden of [
    "orbloop_write", "orbloop_edit", "orbloop_bash", "orbloop_plan_tasks",
    "orbloop_update_todo", "orbloop_finish_task", "orbloop_delegate",
    "orbloop_poll", "orbloop_subtasks", "orbloop_run_recipe", "orbloop_load_skill",
  ]) {
    assert.equal(sp.includes(forbidden), false, `autonomous prompt must not advertise ${forbidden}`);
  }
  for (const allowed of ["orbloop_read", "orbloop_git", "orbloop_notify", "orbloop_websearch"]) {
    assert.ok(sp.includes(allowed), `autonomous prompt should guide ${allowed}`);
  }
  assert.ok(sp.includes("You are running AUTONOMOUSLY"));
  assert.ok(!sp.includes("ASKING THE USER"));
  assert.ok(!auto.messages[0].content.includes("Available Recipes"), "autonomous mode cannot run recipes");
  assert.ok(!auto.messages[0].content.includes("Available Skills"), "autonomous mode cannot load skills");
});

test("read-only session omits edit/plan/delegate/recipe instructions and the ask directive", () => {
  const ro = prepareTurnPrompt(baseInput({
    readOnly: true,
    askEnabled: true,
    recipeDefs: [{ trigger: "/review", description: "Review the diff" }],
    skillInstaller: { buildSkillIndex: () => "\n## Available Skills\n- docx" },
  }));
  const sp = ro.systemPrompt;
  for (const forbidden of [
    "orbloop_write", "orbloop_edit", "orbloop_bash", "orbloop_plan_tasks",
    "orbloop_update_todo", "orbloop_finish_task", "orbloop_delegate",
    "orbloop_poll", "orbloop_subtasks", "orbloop_run_recipe", "orbloop_curl",
    "ASKING THE USER",
  ]) {
    assert.equal(sp.includes(forbidden), false, `read-only prompt must not advertise ${forbidden}`);
  }
  assert.ok(sp.includes("This session is read-only"));
  assert.ok(sp.includes("orbloop_load_skill"), "load_skill is part of the read-only toolset");
  assert.ok(ro.messages[0].content.includes("## Available Skills"));
  assert.ok(!ro.messages[0].content.includes("Available Recipes"));
});

test("text-only history is not re-listed; multimodal recent messages get a text hint", () => {
  const textRes = prepareTurnPrompt(baseInput({
    input: "next",
    conversationHistory: [{ role: "user", content: "u1" }, { role: "assistant", content: "a1" }],
  }));
  const textDyn = textRes.messages.find((m: any) => String(m.content).includes("DYNAMIC CONTEXT"));
  assert.ok(!textDyn?.content.includes("Recent Conversation"));
  assert.ok(!textDyn?.content.includes("Recent Multimodal"));

  const blocks = [
    { type: "text", text: "look at this" },
    { type: "image", mediaType: "image/jpeg", data: "AAAA" },
  ];
  const mmRes = prepareTurnPrompt(baseInput({
    input: "next",
    conversationHistory: [{ role: "user", content: blocks }, { role: "assistant", content: "seen" }],
  }));
  const mmDyn = mmRes.messages.find((m: any) => String(m.content).includes("DYNAMIC CONTEXT"));
  assert.match(mmDyn?.content, /Recent Multimodal Messages/);
  assert.match(mmDyn?.content, /\[图片\]/);
  assert.ok(mmRes.messages.some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "image")), "image block stays in history");
});
