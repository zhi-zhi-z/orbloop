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
 * Should this wake trigger an automatic receipt to the peer?
 *
 * A member (or ungrouped agent) woken ONLY by a `result` must not auto-ACK it:
 * otherwise member A's result wakes member B, whose auto-result wakes A again —
 * a structural ping-pong bounded only by cooldown/turn budgets. A lead woken by
 * a result still replies with a non-waking `status` (which ends that branch).
 * `task`/`question` wakes keep the normal auto-receipt.
 */
export function shouldAutoReplyToPeer(
  role: string | null | undefined,
  peerKind: InboxKind | string | null | undefined,
): boolean {
  if (role === "lead") return true;
  return String(peerKind ?? "") !== "result";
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
