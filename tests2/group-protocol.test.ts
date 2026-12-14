// =============================================================================
// Group protocol helpers — auto-receipt kind + lead CC decision.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { autoReplyKind, shouldAutoReplyToPeer, shouldCcLead } from "../src/coordination/group-protocol.js";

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

test("shouldCcLead: only a member woken by a non-lead CCs the lead", () => {
  const base = { role: "member", selfSessionId: "m1", leadSessionId: "L", peerSessionIds: ["m2"] };
  assert.equal(shouldCcLead(base), true);
  assert.equal(shouldCcLead({ ...base, peerSessionIds: ["L"] }), false, "woken by lead: no duplicate CC");
  assert.equal(shouldCcLead({ ...base, role: "lead" }), false);
  assert.equal(shouldCcLead({ ...base, leadSessionId: "m1" }), false, "self lead: no CC");
  assert.equal(shouldCcLead({ ...base, leadSessionId: null }), false);
});
