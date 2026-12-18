// =============================================================================
// Group protocol helpers — auto-receipt kind + lead CC decision.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { autoReplyKind, shouldAutoReplyToPeer, shouldCcLead } from "../src/coordination/group-protocol.js";
import { planAutoReceipt } from "../src/coordination/auto-receipt.js";

test("autoReplyKind: lead status, member result", () => {
  assert.equal(autoReplyKind("lead"), "status");
  assert.equal(autoReplyKind("member"), "result");
  assert.equal(autoReplyKind(null), "result");
});

test("shouldAutoReplyToPeer: members never auto-ACK a result; tasks/questions still get receipts", () => {
  // The member↔member result ping-pong hole: B woken only by A's result must stay quiet.
  assert.equal(shouldAutoReplyToPeer("member", "result"), false);
  assert.equal(shouldAutoReplyToPeer(null, "result"), false, "ungrouped agents are also conservative");
  // Legitimate work wakes keep auto-receipt.
  assert.equal(shouldAutoReplyToPeer("member", "task"), true);
  assert.equal(shouldAutoReplyToPeer("member", "question"), true);
  assert.equal(shouldAutoReplyToPeer("member", undefined), true, "legacy messages default to task");
  // The lead still acknowledges a result with a non-waking status.
  assert.equal(shouldAutoReplyToPeer("lead", "result"), true);
});

test("planAutoReceipt: result-only member is silent; task wakes reply + CC lead; lead statuses", () => {
  const lead = { sessionId: "L", name: "Lead" };
  const self = "M";
  const rp = { sessionId: "R", name: "R", kind: "result" as const };
  const tp = { sessionId: "T", name: "T", kind: "task" as const };
  const lp = { sessionId: "L", name: "Lead", kind: "task" as const };

  const resultOnly = planAutoReceipt({ role: "member", selfSessionId: self, peers: [rp], lead });
  assert.deepEqual(resultOnly, { peerReplies: [] }, "no ACK, no CC for result-only wake");

  const peerTask = planAutoReceipt({ role: "member", selfSessionId: self, peers: [tp], lead });
  assert.deepEqual(peerTask.peerReplies.map((r) => [r.peer.sessionId, r.kind]), [["T", "result"]]);
  assert.equal(peerTask.ccLead?.sessionId, "L");
  assert.equal(peerTask.ccLead?.kind, "result");

  const mixed = planAutoReceipt({ role: "member", selfSessionId: self, peers: [rp, tp], lead });
  assert.deepEqual(mixed.peerReplies.map((r) => r.peer.sessionId), ["T"], "result sender gets no ACK");
  assert.equal(mixed.ccLead?.sessionId, "L", "task peer triggers lead CC");

  const leadTask = planAutoReceipt({ role: "member", selfSessionId: self, peers: [lp, rp], lead });
  assert.deepEqual(leadTask.peerReplies.map((r) => [r.peer.sessionId, r.kind]), [["L", "result"]]);
  assert.equal(leadTask.ccLead, undefined, "lead already a peer → no duplicate CC");

  const leadWake = planAutoReceipt({ role: "lead", selfSessionId: "L", peers: [{ sessionId: "M", name: "M", kind: "result" }], lead });
  assert.deepEqual(leadWake.peerReplies.map((r) => [r.peer.sessionId, r.kind]), [["M", "status"]]);
  assert.equal(leadWake.ccLead, undefined);

  const selfPeer = planAutoReceipt({ role: "member", selfSessionId: self, peers: [{ sessionId: self, name: "self", kind: "task" }], lead });
  assert.equal(selfPeer.peerReplies.length, 0, "never replies to self");
});

test("shouldCcLead: only a member woken by a non-lead CCs the lead", () => {
  const base = { role: "member", selfSessionId: "m1", leadSessionId: "L", peerSessionIds: ["m2"] };
  assert.equal(shouldCcLead(base), true);
  assert.equal(shouldCcLead({ ...base, peerSessionIds: ["L"] }), false, "woken by lead: no duplicate CC");
  assert.equal(shouldCcLead({ ...base, role: "lead" }), false);
  assert.equal(shouldCcLead({ ...base, leadSessionId: "m1" }), false, "self lead: no CC");
  assert.equal(shouldCcLead({ ...base, leadSessionId: null }), false);
});
