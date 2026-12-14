// =============================================================================
// Agent-group registry unit tests.
// Mirrors blackboard.test.ts: each test gets a fresh temp dir via the
// OUROBOROS_DATA_HOME override (dataPath reads it at call time — see
// src/data-home.ts), so nothing touches the real ~/.ouroboros.
//
// Run: npx tsx tests/groups.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGroup,
  addMember,
  removeMember,
  renameMember,
  setLead,
  rotateMemberSession,
  deleteGroup,
  getGroup,
  listGroups,
  getMembershipBySessionId,
  isCrossGroupToolCall,
  groupPurpose,
  groupPolicy,
  setGroupPolicy,
  setGroupWorkspace,
  groupAllowsAutoDangerous,
  groupAutonomy,
  setGroupAutonomy,
  groupsDir,
  GROUP_ID_RE,
  type Membership,
} from "../src/coordination/groups.js";

/** Fresh temp data home; the env override is read at call time by dataPath(). */
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ouro-grp-"));
  process.env.OUROBOROS_DATA_HOME = dir;
  return dir;
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** A valid instance sessionId (SESSION_ID_RE is /^[0-9A-Za-z-]{4,64}$/). */
const SID = (n: string) => n.padEnd(12, "0").slice(0, 12);

// ---- agentId：名册里那个**不会变**的身份证（2026-09-18 事故之后加）----------------
//
// 🐛 用户现场：整组成员成片掉进"未分组"、同一个代理还多出一行"已停止"。根因是名册只用
//    `sessionId` 认人，而**会话 id 会漂**（上云时远端另起会话、用户换会话）。agentId
//    是创建代理时生成、终生不变的 ⇒ 认人终于有了确定答案。

test("⭐ 同一个人换了会话再加回来：原地更新，**不会**多出一条成员", () => {
  const home = tempHome();
  try {
    const g = createGroup({ name: "组", description: "测试用" })!;
    addMember(g.id, { sessionId: SID("S1"), role: "lead", name: "小A", agentId: "agent-A" });
    addMember(g.id, { sessionId: SID("S2"), role: "member", name: "小A", agentId: "agent-A" });
    const after = getGroup(g.id)!;
    assert.equal(after.members.length, 1, "同一个人（agentId 相同）永远只该有一条");
    assert.equal(after.members[0].sessionId, SID("S2"), "sessionId 要更新成当前的");
    assert.equal(after.members[0].role, "lead", "角色/名字不该被顺手改掉");
    assert.equal(after.members[0].agentId, "agent-A");
  } finally { cleanup(home); }
});

test("⭐ old === new 时也能补身份证（老组不必等下一次改组）", () => {
  const home = tempHome();
  try {
    const g = createGroup({ name: "组", description: "测试用" })!;
    addMember(g.id, { sessionId: SID("S1"), role: "lead", name: "小A" });
    rotateMemberSession(g.id, SID("S1"), SID("S1"), "agent-A"); // 幂等补号
    assert.equal(getGroup(g.id)!.members[0].agentId, "agent-A");
  } finally { cleanup(home); }
});

test("⭐ 轮换会话时把 agentId 补上（老组下次改组就拿到身份证）", () => {
  const home = tempHome();
  try {
    const g = createGroup({ name: "组", description: "测试用" })!;
    addMember(g.id, { sessionId: SID("S1"), role: "lead", name: "小A" }); // 老组：没有 agentId
    rotateMemberSession(g.id, SID("S1"), SID("S2"), "agent-A");
    const m = getGroup(g.id)!.members[0];
    assert.equal(m.sessionId, SID("S2"));
    assert.equal(m.agentId, "agent-A", "轮换是补身份证的天然时机");
  } finally { cleanup(home); }
});

test("一个代理（agentId）不能在两个组里", () => {
  const home = tempHome();
  try {
    const a = createGroup({ name: "甲组", description: "测试用" })!;
    const b = createGroup({ name: "乙组", description: "测试用" })!;
    addMember(a.id, { sessionId: SID("S1"), role: "lead", name: "小A", agentId: "agent-A" });
    // 换了会话、想在另一个组里再入一次 —— 同一个 agentId 必须被挡住。
    assert.equal(addMember(b.id, { sessionId: SID("S9"), role: "member", name: "小A", agentId: "agent-A" }), null);
  } finally { cleanup(home); }
});

test("createGroup requires a name", () => {
  const home = tempHome();
  assert.throws(() => createGroup({ name: "", description: "x" }), /name is required/);
  assert.throws(() => createGroup({ name: "  " }), /name is required/);
  cleanup(home);
});

test("createGroup requires 基础配置先行: description or descriptionFile", () => {
  const home = tempHome();
  assert.throws(() => createGroup({ name: "家庭组" }), /description/);
  cleanup(home);
});

test("createGroup round-trips name + description", () => {
  const home = tempHome();
  const g = createGroup({ name: "家庭隐私组", description: "负责家庭隐私文件整理" });
  assert.match(g.id, GROUP_ID_RE);
  assert.ok(g.id.startsWith("g-"), `id should be g- prefixed, got ${g.id}`);
  assert.equal(g.name, "家庭隐私组");
  assert.equal(g.description, "负责家庭隐私文件整理");
  assert.equal(g.members.length, 0);
  assert.ok(g.createdAt && g.updatedAt);

  const re = getGroup(g.id);
  assert.ok(re, "getGroup reads back the group");
  assert.equal(re!.name, "家庭隐私组");
  assert.equal(re!.description, "负责家庭隐私文件整理");

  const listed = listGroups();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, g.id);
  cleanup(home);
});

test("createGroup with descriptionFile writes <groupId>/description.md", () => {
  const home = tempHome();
  const g = createGroup({ name: "写作业组", descriptionFile: { filename: "作业分工.md", content: "# 职责\n主代理统筹语文数学英语三科作业。" } });
  assert.ok(g.descriptionPath, "descriptionPath should be set");
  assert.ok(g.descriptionPath!.endsWith(join(g.id, "description.md")), `path: ${g.descriptionPath}`);
  assert.ok(existsSync(g.descriptionPath!), "description.md exists on disk");
  assert.ok(readFileSync(g.descriptionPath!, "utf-8").includes("主代理统筹"));
  assert.equal(g.description, undefined, "inline description stays empty");
  // groupPurpose falls back to the file's first 300 chars
  assert.ok(groupPurpose(getGroup(g.id)!).includes("主代理统筹"));
  cleanup(home);
});

test("cross-group policy defaults to isolated (false) and round-trips via setGroupPolicy", () => {
  const home = tempHome();
  const g = createGroup({ name: "策略组", description: "d" });
  // createGroup defaults all toggles off (secure by default)
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: false, allowMessageOthers: false, allowAutonomousDangerous: false, allowAutonomousCreate: false });

  // setGroupPolicy flips them and persists
  const after = setGroupPolicy(g.id, { allowViewOthers: true, allowMessageOthers: false });
  assert.ok(after);
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: true, allowMessageOthers: false, allowAutonomousDangerous: false, allowAutonomousCreate: false });

  // partial patch leaves the untouched flags as-is
  setGroupPolicy(g.id, { allowMessageOthers: true });
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: true, allowMessageOthers: true, allowAutonomousDangerous: false, allowAutonomousCreate: false });

  // autonomous high-risk toggle flips independently and persists
  setGroupPolicy(g.id, { allowAutonomousDangerous: true });
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: true, allowMessageOthers: true, allowAutonomousDangerous: true, allowAutonomousCreate: false });
  const reloaded = getGroup(g.id)!;
  assert.equal(groupAllowsAutoDangerous({ groupId: g.id, role: "lead", name: "组长甲" }), true);

  // lead auto-create toggle flips independently and persists
  setGroupPolicy(g.id, { allowAutonomousCreate: true });
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: true, allowMessageOthers: true, allowAutonomousDangerous: true, allowAutonomousCreate: true });
  assert.equal(getGroup(g.id)!.allowAutonomousCreate, true, "field must survive on the group");

  // unknown group → null
  assert.equal(setGroupPolicy("g-nope-0000", { allowViewOthers: true }), null);
  cleanup(home);
});

test("createGroup stores the base-config policy flags", () => {
  const home = tempHome();
  const g = createGroup({ name: "开放组", description: "d", allowViewOthers: true, allowMessageOthers: false });
  assert.deepEqual(groupPolicy(getGroup(g.id)!), { allowViewOthers: true, allowMessageOthers: false, allowAutonomousDangerous: false, allowAutonomousCreate: false });
  cleanup(home);
});

test("setGroupAutonomy round-trips; legacy groups default to off", () => {
  const home = tempHome();
  const g = createGroup({ name: "自主组", description: "d" });
  // Legacy group (no autonomy key) → off by default (current behavior preserved).
  assert.deepEqual(
    groupAutonomy(getGroup(g.id)!),
    { mode: "off", patrolIntervalMin: 30, alwaysCooldownMin: 15, onMessageCooldownSec: 10, maxTurnsPerHour: 30, maxTokensPerHour: 200_000 },
  );

  // on-message — the plan's option 1.
  const a1 = setGroupAutonomy(g.id, { mode: "on-message" });
  assert.ok(a1);
  assert.deepEqual(
    groupAutonomy(getGroup(g.id)!),
    { mode: "on-message", patrolIntervalMin: 30, alwaysCooldownMin: 15, onMessageCooldownSec: 10, maxTurnsPerHour: 30, maxTokensPerHour: 200_000 },
  );

  // patrol + custom interval — partial patches never clear unrelated fields.
  setGroupAutonomy(g.id, { mode: "patrol", patrolIntervalMin: 10 });
  assert.deepEqual(
    groupAutonomy(getGroup(g.id)!),
    { mode: "patrol", patrolIntervalMin: 10, alwaysCooldownMin: 15, onMessageCooldownSec: 10, maxTurnsPerHour: 30, maxTokensPerHour: 200_000 },
  );

  // always + cooldown.
  setGroupAutonomy(g.id, { mode: "always", alwaysCooldownMin: 5 });
  assert.deepEqual(
    groupAutonomy(getGroup(g.id)!),
    { mode: "always", patrolIntervalMin: 10, alwaysCooldownMin: 5, onMessageCooldownSec: 10, maxTurnsPerHour: 30, maxTokensPerHour: 200_000 },
  );

  // back to off.
  setGroupAutonomy(g.id, { mode: "off" });
  assert.equal(groupAutonomy(getGroup(g.id)!).mode, "off");

  // unknown group → null
  assert.equal(setGroupAutonomy("g-nope-0000", { mode: "always" }), null);
  cleanup(home);
});

test("setGroupAutonomy exposes on-message cooldown and rolling-hour turn/token caps", () => {
  const home = tempHome();
  const g = createGroup({ name: "预算组", description: "d" });

  setGroupAutonomy(g.id, { mode: "on-message", onMessageCooldownSec: 0, maxTurnsPerHour: 5, maxTokensPerHour: 12_000 });
  assert.deepEqual(groupAutonomy(getGroup(g.id)!), {
    mode: "on-message",
    patrolIntervalMin: 30,
    alwaysCooldownMin: 15,
    onMessageCooldownSec: 0,
    maxTurnsPerHour: 5,
    maxTokensPerHour: 12_000,
  });

  // A later mode-only patch must preserve the caps.
  setGroupAutonomy(g.id, { mode: "patrol" });
  const a = groupAutonomy(getGroup(g.id)!);
  assert.equal(a.mode, "patrol");
  assert.equal(a.onMessageCooldownSec, 0);
  assert.equal(a.maxTurnsPerHour, 5);
  assert.equal(a.maxTokensPerHour, 12_000);

  // Invalid values are ignored (never write zero/negative caps).
  setGroupAutonomy(g.id, { maxTurnsPerHour: 0, maxTokensPerHour: -1, onMessageCooldownSec: -3 });
  const b = groupAutonomy(getGroup(g.id)!);
  assert.equal(b.maxTurnsPerHour, 5);
  assert.equal(b.maxTokensPerHour, 12_000);
  assert.equal(b.onMessageCooldownSec, 0);
  cleanup(home);
});

test("addMember auto-promotes the first member to lead", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  const after = addMember(g.id, { sessionId: SID("a"), role: "member", name: "副A" });
  assert.ok(after, "addMember succeeds");
  assert.equal(after!.members.length, 1);
  assert.equal(after!.members[0].role, "lead", "first member becomes lead even when asked to join as member");
  assert.equal(after!.members[0].sessionId, SID("a"));
  cleanup(home);
});

test("single-lead invariant: a second lead demotes the first", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "A" }); // → lead
  const after = addMember(g.id, { sessionId: SID("b"), role: "lead", name: "B" });
  assert.ok(after);
  assert.equal(after!.members.filter((m) => m.role === "lead").length, 1, "exactly one lead");
  assert.equal(after!.members.find((m) => m.sessionId === SID("b"))!.role, "lead");
  assert.equal(after!.members.find((m) => m.sessionId === SID("a"))!.role, "member");
  cleanup(home);
});

test("one instance belongs to at most one group (addMember rejects)", () => {
  const home = tempHome();
  const g1 = createGroup({ name: "组一", description: "d1" });
  const g2 = createGroup({ name: "组二", description: "d2" });
  addMember(g1.id, { sessionId: SID("a"), role: "member", name: "A" });
  const rejected = addMember(g2.id, { sessionId: SID("a"), role: "member", name: "A" });
  assert.equal(rejected, null, "a session already in group 1 cannot join group 2");
  // re-adding to the SAME group is a no-op (returns the group, doesn't duplicate)
  const again = addMember(g1.id, { sessionId: SID("a"), role: "member", name: "A" });
  assert.ok(again);
  assert.equal(again!.members.filter((m) => m.sessionId === SID("a")).length, 1);
  cleanup(home);
});

test("addMember rejects bad ids / unknown groups", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  assert.equal(addMember("g-nope-0000", { sessionId: SID("a"), role: "member", name: "A" }), null, "unknown group");
  assert.equal(addMember(g.id, { sessionId: "../evil", role: "member", name: "x" }), null, "path-traversal sessionId rejected");
  assert.equal(addMember(g.id, { sessionId: "ab", role: "member", name: "x" }), null, "too-short sessionId rejected");
  cleanup(home);
});

test("removeMember: removing the lead promotes the first remaining member", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "A" }); // lead
  addMember(g.id, { sessionId: SID("b"), role: "member", name: "B" });
  addMember(g.id, { sessionId: SID("c"), role: "member", name: "C" });
  const after = removeMember(g.id, SID("a"));
  assert.ok(after);
  assert.equal(after!.members.length, 2);
  assert.ok(!after!.members.some((m) => m.sessionId === SID("a")));
  assert.equal(after!.members[0].role, "lead", "first remaining member promoted to lead");
  assert.equal(after!.members[0].sessionId, SID("b"));
  cleanup(home);
});

test("setLead promotes the target and demotes the current lead", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "A" }); // lead
  addMember(g.id, { sessionId: SID("b"), role: "member", name: "B" });
  const after = setLead(g.id, SID("b"));
  assert.ok(after);
  assert.equal(after!.members.find((m) => m.sessionId === SID("b"))!.role, "lead");
  assert.equal(after!.members.find((m) => m.sessionId === SID("a"))!.role, "member");
  assert.equal(setLead(g.id, "nope-nope"), null, "unknown member → null");
  cleanup(home);
});

test("renameMember renames in place; same-group dup rejected, cross-group dup allowed", () => {
  const home = tempHome();
  const g1 = createGroup({ name: "组一", description: "d1" });
  const g2 = createGroup({ name: "组二", description: "d2" });
  addMember(g1.id, { sessionId: SID("a"), role: "member", name: "A" }); // g1 lead
  addMember(g1.id, { sessionId: SID("b"), role: "member", name: "B" });
  addMember(g2.id, { sessionId: SID("c"), role: "member", name: "C" }); // g2 lead

  // happy path: rename member B → 组长
  const after = renameMember(g1.id, SID("b"), "组长");
  assert.ok(after);
  assert.equal(after!.members.find((m) => m.sessionId === SID("b"))!.name, "组长");

  // same-group duplicate name → rejected (keeps old name)
  const dupe = renameMember(g1.id, SID("b"), "A");
  assert.equal(dupe, null);
  assert.equal(getGroup(g1.id)!.members.find((m) => m.sessionId === SID("b"))!.name, "组长");

  // cross-group duplicate name (g1 already has 组长) → allowed — each group numbers itself
  const cross = renameMember(g2.id, SID("c"), "组长");
  assert.ok(cross);
  assert.equal(cross!.members.find((m) => m.sessionId === SID("c"))!.name, "组长");

  // invalid: empty/whitespace name, unknown member, unknown group
  assert.equal(renameMember(g1.id, SID("b"), "   "), null, "blank name rejected");
  assert.equal(renameMember(g1.id, "nope-nope", "X"), null, "unknown member rejected");
  assert.equal(renameMember("g-nope-0000", SID("b"), "X"), null, "unknown group rejected");
  cleanup(home);
});

test("rotateMemberSession swaps the key in place, preserving role/name", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "组长甲" }); // lead
  addMember(g.id, { sessionId: SID("b"), role: "member", name: "Agent 2" });

  // happy path: old → new, role/name preserved, single write (no tmp leftovers)
  const after = rotateMemberSession(g.id, SID("a"), SID("x"));
  assert.ok(after);
  const rotated = after!.members.find((m) => m.sessionId === SID("x"));
  assert.ok(rotated, "new key present");
  assert.equal(rotated!.name, "组长甲");
  assert.equal(rotated!.role, "lead");
  assert.equal(after!.members.filter((m) => m.sessionId === SID("a")).length, 0, "old key gone");
  assert.equal(readdirSync(groupsDir()).filter((f) => f.endsWith(".tmp")).length, 0, "atomic, no .tmp");

  // unknown old key → null (caller falls back to addMember)
  assert.equal(rotateMemberSession(g.id, SID("nope"), SID("y")), null);
  // invalid ids → null
  assert.equal(rotateMemberSession(g.id, "../evil", SID("y")), null);
  assert.equal(rotateMemberSession("g-nope-0000", SID("a"), SID("y")), null, "unknown group");
  cleanup(home);
});

test("rotateMemberSession refuses a new key already in another group", () => {
  const home = tempHome();
  const g1 = createGroup({ name: "组一", description: "d1" });
  const g2 = createGroup({ name: "组二", description: "d2" });
  addMember(g1.id, { sessionId: SID("a"), role: "member", name: "A" }); // g1 lead
  addMember(g2.id, { sessionId: SID("c"), role: "member", name: "C" }); // g2 lead
  // rotating g1's member onto a key already owned by g2 must be rejected
  assert.equal(rotateMemberSession(g1.id, SID("a"), SID("c")), null);
  assert.ok(getGroup(g1.id)!.members.some((m) => m.sessionId === SID("a")), "old key untouched");
  cleanup(home);
});

test("getMembershipBySessionId resolves role and group", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "A" }); // lead
  addMember(g.id, { sessionId: SID("b"), role: "member", name: "B" });
  const mA = getMembershipBySessionId(SID("a"));
  assert.ok(mA);
  assert.equal(mA!.groupId, g.id);
  assert.equal(mA!.role, "lead");
  assert.equal(getMembershipBySessionId(SID("c"))?.role, undefined, "unknown session → null");
  assert.equal(getMembershipBySessionId("x"), null, "invalid sessionId → null");
  cleanup(home);
});

test("isCrossGroupToolCall: gate rules", () => {
  const home = tempHome();
  const g1 = createGroup({ name: "家庭组", description: "privacy" });
  const g2 = createGroup({ name: "公司组", description: "business" });
  addMember(g1.id, { sessionId: SID("a"), role: "member", name: "A" }); // g1 lead
  addMember(g1.id, { sessionId: SID("b"), role: "member", name: "B" }); // g1 member
  addMember(g2.id, { sessionId: SID("c"), role: "member", name: "C" }); // g2 lead

  const me = getMembershipBySessionId(SID("a")) as Membership;
  assert.ok(me);

  // ungrouped sender → no gate (legacy multi-open behavior)
  assert.equal(isCrossGroupToolCall("ouroboros:send_message", { target: SID("c"), message: "hi" }, null), false);

  // not a send_message tool → no dynamic gate (static dangerous applies)
  assert.equal(isCrossGroupToolCall("ouroboros:bash", { command: "x" }, me), false);

  // empty target → no gate
  assert.equal(isCrossGroupToolCall("ouroboros:send_message", { message: "hi" }, me), false);

  // same-group target → auto-allow
  assert.equal(isCrossGroupToolCall("ouroboros:send_message", { target: SID("b"), message: "hi" }, me), false);

  // cross-group target → gate
  assert.equal(isCrossGroupToolCall("ouroboros:send_message", { target: SID("c"), message: "hi" }, me), true);

  // ungrouped (external) target → gate
  assert.equal(isCrossGroupToolCall("ouroboros:send_message", { target: SID("z"), message: "hi" }, me), true);

  // claude-code namespace alias gated too
  assert.equal(isCrossGroupToolCall("claude-code:send_message", { target: SID("c"), message: "hi" }, me), true);
  cleanup(home);
});

test("path safety: traversal ids are rejected, ids are validated", () => {
  const home = tempHome();
  assert.equal(getGroup("../etc/passwd"), null);
  assert.equal(getGroup("a/../b"), null);
  assert.equal(deleteGroup("../evil"), false);
  assert.equal(deleteGroup("g-ok-1234"), false, "unknown-but-valid id → false, not throw");
  // slugify strips path separators from names
  const g = createGroup({ name: "../家庭/组", description: "d" });
  assert.ok(!g.id.includes("/") && !g.id.includes(".."), `id must stay inside GROUP_ID_RE: ${g.id}`);
  cleanup(home);
});

test("atomic writes leave no .tmp files behind", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  addMember(g.id, { sessionId: SID("a"), role: "member", name: "A" });
  setLead(g.id, SID("a"));
  removeMember(g.id, SID("a"));
  deleteGroup(g.id);
  const leftovers = readdirSync(groupsDir()).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
  cleanup(home);
});

test("⭐ 组统一工作区：写进 group.yaml，清除后字段消失", () => {
  const home = tempHome();
  try {
    const g = createGroup({ name: "带工作区", description: "测试统一工作区" });
    assert.equal(setGroupWorkspace(g.id, "E:\\projects\\demo")?.workspaceRoot, "E:\\projects\\demo");
    assert.equal(getGroup(g.id)?.workspaceRoot, "E:\\projects\\demo", "重启/重读后仍在");
    setGroupWorkspace(g.id, "");
    assert.equal(getGroup(g.id)?.workspaceRoot, undefined, "清空 = 回到未选定");
  } finally {
    // 清掉本用例建的组，避免污染别的用例
    for (const x of listGroups()) deleteGroup(x.id);
    cleanup(home);
  }
});

test("deleteGroup removes the group from listing", () => {
  const home = tempHome();
  const g = createGroup({ name: "测试组", description: "d" });
  assert.ok(deleteGroup(g.id));
  assert.equal(listGroups().length, 0);
  assert.equal(getGroup(g.id), null);
  cleanup(home);
});
