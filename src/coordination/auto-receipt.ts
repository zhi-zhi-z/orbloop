// =============================================================================
// Auto-receipt planner — pure decision for the autonomous-turn acknowledgements.
//
// Extracted from queryLoop so the loop only executes the plan (send/emit), while
// wake-kind, member-result no-ACK and lead-CC rules stay independently testable.
// =============================================================================

import type { InboxKind } from "./inbox.js";
import { autoReplyKind, shouldAutoReplyToPeer, shouldCcLead } from "./group-protocol.js";

export interface WakePeer {
  sessionId: string;
  name: string;
  kind: InboxKind;
}

export interface ReceiptLead {
  sessionId: string;
  name?: string;
}

export interface AutoReceiptPlan {
  peerReplies: Array<{ peer: WakePeer; kind: InboxKind }>;
  ccLead?: { sessionId: string; name: string; kind: "result" };
}

export function planAutoReceipt(input: {
  role?: string | null;
  selfSessionId: string;
  peers: WakePeer[];
  lead?: ReceiptLead;
}): AutoReceiptPlan {
  const role = input.role ?? null;
  const kind: InboxKind = autoReplyKind(role);
  const replyPeers = input.peers.filter((p) =>
    p.sessionId && p.sessionId !== input.selfSessionId && shouldAutoReplyToPeer(role, p.kind));
  const plan: AutoReceiptPlan = {
    peerReplies: replyPeers.map((peer) => ({ peer, kind })),
  };
  if (role === "member" && input.lead?.sessionId && replyPeers.length > 0 && shouldCcLead({
    role,
    selfSessionId: input.selfSessionId,
    leadSessionId: input.lead.sessionId,
    peerSessionIds: replyPeers.map((p) => p.sessionId),
  })) {
    plan.ccLead = { sessionId: input.lead.sessionId, name: input.lead.name || "lead", kind: "result" };
  }
  return plan;
}
