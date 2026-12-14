// =============================================================================
// Group protocol helpers — pure decisions for auto-receipts.
// =============================================================================

import type { InboxKind } from "./inbox.js";

/** Lead replies to a member with a non-waking progress status; a member's reply
 *  to a peer is a delivered result. This is what stops the group from ping-ponging. */
export function autoReplyKind(role: string | null | undefined): InboxKind {
  return role === "lead" ? "status" : "result";
}

/**
 * A member woken by another member should CC the lead: otherwise a research →
 * writer chain completes entirely below the lead, and the lead never reports.
 * A member already woken by the lead does not need the duplicate CC.
 */
export function shouldCcLead(input: {
  role: string | null | undefined;
  selfSessionId: string;
  leadSessionId: string | null | undefined;
  peerSessionIds: readonly string[];
}): boolean {
  if (input.role !== "member") return false;
  const lead = String(input.leadSessionId ?? "");
  if (!lead || lead === input.selfSessionId) return false;
  return !input.peerSessionIds.includes(lead);
}
