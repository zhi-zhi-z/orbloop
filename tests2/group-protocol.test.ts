// =============================================================================
// Group protocol helpers — auto-receipt kind + lead CC decision.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { autoReplyKind, shouldCcLead } from "../src/coordination/group-protocol.js";

test("autoReplyKind: lead status, member result", () => {
  assert.equal(autoReplyKind("lead"), "status");
  assert.equal(autoReplyKind("member"), "result");
  assert.equal(autoReplyKind(null), "result");
});

test("shouldCcLead: only a member woken by a non-lead CCs the lead", () => {
  const base = { role: "member", selfSessionId: "m1", leadSessionId: "L", peerSessionIds: ["m2"] };
  assert.equal(shouldCcLead(base), true);
  assert.equal(shouldCcLead({ ...base, peerSessionIds: ["L"] }), false, "woken by lead: no duplicate CC");
  assert.equal(shouldCcLead({ ...base, role: "lead" }), false);
  assert.equal(shouldCcLead({ ...base, leadSessionId: "m1" }), false, "self lead: no CC");
  assert.equal(shouldCcLead({ ...base, leadSessionId: null }), false);
});
