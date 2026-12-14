// =============================================================================
// Multi-instance loop guards (P2 follow-up):
//  1. member/unaffiliated agent woken only by a peer's `result` does NOT auto-ACK
//     it (breaks the member↔member result ping-pong); lead still auto-status.
//  2. per-turn ask budget: 4 total / 2 per target, reset at queryLoop start;
//     duplicate suppression does not consume budget.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox, noteKind } from "../src/coordination/inbox.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-group-guards-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const ROOT = join(HOME, "instances");
const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };
const provider = {
  call: () => (async function* () { yield { type: "text_delta", delta: "ACK" }; })(),
};

function inboxFor(sid: string): Inbox {
  return new Inbox({ sessionId: sid, name: sid, device: "test" }, ROOT);
}

function reset(sid: string, inbox: any, group: any = null, peers: any[] = []) {
  seam.resetHistory();
  seam.setSessionId(sid);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setTodos([]);
  seam.setGroupContext(group);
  seam.setPendingWakePeers(peers);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(inbox);
  seam.setDeps({
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: fakeMem,
  });
}

test("member woken only by a peer result stays quiet (no result→result ping-pong); lead still statuses", async () => {
  const member = "guard-member";
  const peer = "guard-peer";
  const memberInbox = inboxFor(member);
  const peerInbox = inboxFor(peer);
  reset(member, memberInbox, { groupId: "g-guard", role: "member", name: "Member" }, [
    { sessionId: peer, name: "Peer", kind: "result" },
  ]);
  await seam.queryLoop("process result", { source: "autonomous" });
  assert.equal(peerInbox.readOwnInbox(false).length, 0, "member must not auto-ACK a peer result");

  // Mixed wake: ACK only the task sender, never the result sender.
  const taskPeer = "guard-task-peer";
  const resultPeer = "guard-result-peer";
  const taskInbox = inboxFor(taskPeer);
  const resultInbox = inboxFor(resultPeer);
  reset(member, memberInbox, { groupId: "g-guard", role: "member", name: "Member" }, [
    { sessionId: resultPeer, name: "ResultPeer", kind: "result" },
    { sessionId: taskPeer, name: "TaskPeer", kind: "task" },
  ]);
  await seam.queryLoop("process mixed", { source: "autonomous" });
  assert.equal(resultInbox.readOwnInbox(false).length, 0, "result sender gets no auto-ACK");
  const taskReplies = taskInbox.readOwnInbox(false);
  assert.equal(taskReplies.length, 1, "task sender still gets the auto result");
  assert.equal(noteKind(taskReplies[0]), "result");
  assert.equal(taskReplies[0].text, "ACK");

  // Lead woken by a member result still replies with a non-waking status.
  const lead = "guard-lead";
  const leadInbox = inboxFor(lead);
  reset(lead, leadInbox, { groupId: "g-guard", role: "lead", name: "Lead" }, [
    { sessionId: peer, name: "Peer", kind: "result" },
  ]);
  await seam.queryLoop("process result as lead", { source: "autonomous" });
  const leadReplies = peerInbox.readOwnInbox(false);
  assert.equal(leadReplies.length, 1, "lead acknowledges result with status");
  assert.equal(noteKind(leadReplies[0]), "status");
});

test("ask budget: 2 per target, 4 per turn, duplicates not counted; queryLoop resets per turn", async () => {
  const sent: Array<{ target: string; question: string }> = [];
  const fakeInbox = {
    readOwnInbox: () => [],
    sendAsk: (target: string, question: string) => {
      sent.push({ target, question });
      return { ok: true, thread: `t-${sent.length}` };
    },
    awaitReply: async () => ({ text: "answer" }),
  };
  reset("asker-guard", fakeInbox);
  seam.seedAskBudget(4, "seeded");
  await seam.queryLoop("reset budget");
  assert.equal(seam.askBudget().total, 0, "queryLoop start resets the ask budget");
  assert.equal(seam.askBudget().max, 4);
  assert.equal(seam.askBudget().perTarget, 2);

  // Duplicate of the same target+question is suppressed and must not consume budget.
  const r0 = await seam.askTool({ target: "A", question: "dup-q" });
  assert.equal(r0.success, true);
  const rDup = await seam.askTool({ target: "A", question: "dup-q" });
  assert.equal(rDup.success, true);
  assert.match(rDup.output, /duplicate not sent/);
  assert.equal(seam.askBudget().total, 1, "suppressed duplicate is not counted");

  const r1 = await seam.askTool({ target: "A", question: "a-2" });
  assert.equal(r1.success, true);
  const rA3 = await seam.askTool({ target: "A", question: "a-3" });
  assert.equal(rA3.success, false);
  assert.match(rA3.error, /Already asked A 2 times this turn/);

  assert.equal((await seam.askTool({ target: "B", question: "b-1" })).success, true);
  assert.equal((await seam.askTool({ target: "B", question: "b-2" })).success, true);
  const rC = await seam.askTool({ target: "C", question: "c-1" });
  assert.equal(rC.success, false, "fifth sent ask exceeds the turn cap");
  assert.match(rC.error, /Ask limit reached/);
  assert.equal(sent.length, 4, "only 4 asks were actually sent");

  // Next turn: reset allows another ask (different question avoids 2-minute dedupe).
  await seam.queryLoop("next turn");
  const rNext = await seam.askTool({ target: "A", question: "a-next" });
  assert.equal(rNext.success, true);
  assert.equal(seam.askBudget().total, 1);
});
