// =============================================================================
// P0 adversarial matrix — queryLoop auto-receipt layer.
//
// Contract: docs/group-protocol-contract.md.
//   - member woken only by a peer result: runs a turn, no auto-ACK, no lead CC.
//   - member woken by task/question: auto result; CC lead only when lead is not
//     a waking peer and the member actually replies.
//   - lead woken by result: non-waking status.
//   - ungrouped role: conservative on result; task/question still gets receipt.
//   - ask tool: 4/turn, 2/target, duplicates not counted, failed send not deduped.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  makeAskInbox,
  makeGroupFixture,
  resetHarness,
  sid,
} from "./helpers/group-harness.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-p0-loops-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

async function turn(sessionId: string, inbox: any, groupContext: any, peers: any[], providerText = "ACK") {
  resetHarness(seam, { sessionId, inbox, groupContext, peers, providerText });
  return seam.queryLoop("process inbox", { source: "autonomous" });
}

test("member woken ONLY by a peer result: runs a turn, sends nothing, no lead CC", async () => {
  const lead = sid("lead");
  const member = sid("member");
  const peer = sid("peer");
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
    { sessionId: peer, role: "member", name: "Peer" },
  ]);
  await turn(member, fx.inbox(member), { groupId: fx.groupId, role: "member", name: "Member" }, [
    { sessionId: peer, name: "Peer", kind: "result" },
  ]);
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 0, "result sender must not get an auto-ACK");
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 0, "result-only wake must not CC the lead");
  assert.equal(seam.telemetry().getMetrics().llm.calls, 1, "the member still processes the result in one turn");
});

test("mixed result + task: reply only to task peer, CC lead, result sender silent", async () => {
  const lead = sid("lead");
  const member = sid("member");
  const resultPeer = sid("rpeer");
  const taskPeer = sid("tpeer");
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
    { sessionId: resultPeer, role: "member", name: "ResultPeer" },
    { sessionId: taskPeer, role: "member", name: "TaskPeer" },
  ]);
  await turn(member, fx.inbox(member), { groupId: fx.groupId, role: "member", name: "Member" }, [
    { sessionId: resultPeer, name: "ResultPeer", kind: "result" },
    { sessionId: taskPeer, name: "TaskPeer", kind: "task" },
  ]);
  assert.equal(fx.inbox(resultPeer).readOwnInbox(false).length, 0, "result sender gets no ACK");
  const taskReplies = fx.inbox(taskPeer).readOwnInbox(false);
  assert.equal(taskReplies.length, 1);
  assert.equal(taskReplies[0].kind, "result");
  const leadReplies = fx.inbox(lead).readOwnInbox(false);
  assert.equal(leadReplies.length, 1, "member woken by non-lead task CCs the lead");
  assert.equal(leadReplies[0].kind, "result");
});

test("lead task + peer result: one result to lead, no CC duplicate, result sender silent", async () => {
  const lead = sid("lead");
  const member = sid("member");
  const peer = sid("peer");
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
    { sessionId: peer, role: "member", name: "Peer" },
  ]);
  await turn(member, fx.inbox(member), { groupId: fx.groupId, role: "member", name: "Member" }, [
    { sessionId: lead, name: "Lead", kind: "task" },
    { sessionId: peer, name: "Peer", kind: "result" },
  ]);
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 0);
  const leadReplies = fx.inbox(lead).readOwnInbox(false);
  assert.equal(leadReplies.length, 1, "lead gets exactly one result, not result + CC duplicate");
  assert.equal(leadReplies[0].kind, "result");
});

test("member woken by a peer question: auto result + CC lead", async () => {
  const lead = sid("lead");
  const member = sid("member");
  const peer = sid("peer");
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
    { sessionId: peer, role: "member", name: "Peer" },
  ]);
  await turn(member, fx.inbox(member), { groupId: fx.groupId, role: "member", name: "Member" }, [
    { sessionId: peer, name: "Peer", kind: "question" },
  ]);
  const peerReplies = fx.inbox(peer).readOwnInbox(false);
  assert.equal(peerReplies.length, 1);
  assert.equal(peerReplies[0].kind, "result");
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 1, "question wake CCs the lead");
});

test("lead woken by a peer result: non-waking status only", async () => {
  const lead = sid("lead");
  const member = sid("member");
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
  ]);
  await turn(lead, fx.inbox(lead), { groupId: fx.groupId, role: "lead", name: "Lead" }, [
    { sessionId: member, name: "Member", kind: "result" },
  ]);
  const replies = fx.inbox(member).readOwnInbox(false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "status");
});

test("ungrouped role: result-only stays quiet; task wake still auto-replies result", async () => {
  const self = sid("self");
  const peer = sid("peer");
  const fx = makeGroupFixture(HOME, [{ sessionId: peer, role: "member", name: "Peer" }]);
  const inbox = fx.inbox(self);
  await turn(self, inbox, null, [{ sessionId: peer, name: "Peer", kind: "result" }]);
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 0, "no role + result => no ACK");

  await turn(self, inbox, null, [{ sessionId: peer, name: "Peer", kind: "task" }]);
  const replies = fx.inbox(peer).readOwnInbox(false);
  assert.equal(replies.length, 1, "no role + task => conservative auto result");
  assert.equal(replies[0].kind, "result");
});

test("ask budget: 4/turn, 2/target, duplicate not counted, queryLoop resets, failed send can retry", async () => {
  const { inbox, sent } = makeAskInbox();
  resetHarness(seam, { sessionId: sid("asker"), inbox });
  seam.seedAskBudget(4, "seeded");
  await seam.queryLoop("reset budget");
  assert.equal(seam.askBudget().total, 0, "queryLoop start resets the ask budget");
  assert.equal(seam.askBudget().max, 4);
  assert.equal(seam.askBudget().perTarget, 2);

  // Duplicate suppression must not consume budget.
  assert.equal((await seam.askTool({ target: "A", question: "dup-q" })).success, true);
  const dup = await seam.askTool({ target: "A", question: "dup-q" });
  assert.match(dup.output, /duplicate not sent/);
  assert.equal(seam.askBudget().total, 1);

  // Per-target cap.
  assert.equal((await seam.askTool({ target: "A", question: "a-2" })).success, true);
  const a3 = await seam.askTool({ target: "A", question: "a-3" });
  assert.equal(a3.success, false);
  assert.match(a3.error, /Already asked A 2 times this turn/);

  // Total cap.
  assert.equal((await seam.askTool({ target: "B", question: "b-1" })).success, true);
  assert.equal((await seam.askTool({ target: "B", question: "b-2" })).success, true);
  const c1 = await seam.askTool({ target: "C", question: "c-1" });
  assert.equal(c1.success, false);
  assert.match(c1.error, /Ask limit reached/);
  assert.equal(sent.length, 4);

  // Next turn reset.
  resetHarness(seam, { sessionId: sid("asker2"), inbox });
  await seam.queryLoop("next turn");
  assert.equal((await seam.askTool({ target: "A", question: "a-next" })).success, true);
  assert.equal(seam.askBudget().total, 1);

  // Failed send: no dedupe window, no budget consumed; immediate retry succeeds.
  const retry = makeAskInbox({ failFirst: true });
  resetHarness(seam, { sessionId: sid("asker3"), inbox: retry.inbox });
  const failed = await seam.askTool({ target: "retry-target", question: "retry-q" });
  assert.equal(failed.success, false);
  assert.match(failed.error, /transient write failure/);
  assert.equal(seam.askBudget().total, 0, "failed send must not consume ask budget");
  const retried = await seam.askTool({ target: "retry-target", question: "retry-q" });
  assert.equal(retried.success, true, "failed send must not start the 2-minute dedupe window");
  assert.match(retried.output, /Reply from retry-target/);
  assert.equal(retry.sent.length, 1);
  assert.equal(seam.askBudget().total, 1);
});
