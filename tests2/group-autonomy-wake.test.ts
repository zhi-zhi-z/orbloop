// =============================================================================
// P0 adversarial path — real inbox -> autonomyTick -> runner -> queryLoop.
//
// Unlike group-loop-guards.test.ts (which injects pendingWakePeers directly),
// this drives note selection, kind defaults, cooldown/budget gates and the
// auto-receipt guard through the actual autonomy tick.
// Contract: docs/group-protocol-contract.md.
// =============================================================================

process.env.OUROBOROS_TEST = "1";
process.env.OUROBOROS_ENGINE = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupSpendLastHour } from "../src/coordination/group-budget.js";
import {
  makeGroupFixture,
  resetHarness,
  sid,
  writeLegacyNote,
} from "./helpers/group-harness.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-p0-wake-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

interface TickResult { runnerCalls: number; directive?: string }

async function runTick(sessionId: string, inbox: any, groupContext: any, captured: any[] = []): Promise<TickResult> {
  resetHarness(seam, { sessionId, inbox, groupContext, captured });
  let pending: Promise<any> | null = null;
  let directive: string | undefined;
  seam.setAutonomyRunner((input: string, opts: any) => {
    directive = input;
    pending = seam.queryLoop(input, opts);
  });
  seam.autonomyTick();
  if (pending) await pending;
  return { runnerCalls: directive === undefined ? 0 : 1, directive };
}

function mkGroup(tag: string) {
  const lead = sid(`lead-${tag}`);
  const member = sid(`member-${tag}`);
  const peer = sid(`peer-${tag}`);
  const fx = makeGroupFixture(HOME, [
    { sessionId: lead, role: "lead", name: "Lead" },
    { sessionId: member, role: "member", name: "Member" },
    { sessionId: peer, role: "member", name: "Peer" },
  ]);
  return { lead, member, peer, fx, memberCtx: { groupId: fx.groupId, role: "member", name: "Member" }, leadCtx: { groupId: fx.groupId, role: "lead", name: "Lead" } };
}

test("real tick: member woken by a peer result runs one turn, sends no ACK, no lead CC", async () => {
  const { lead, member, peer, fx, memberCtx } = mkGroup("result");
  fx.inbox(peer).send(member, "delivered artifact", "result");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 1, "a result note still wakes the member");
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 0, "no auto-ACK for result-only wake");
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 0, "no lead CC for result-only wake");
  assert.equal(seam.telemetry().getMetrics().llm.calls, 1);
  assert.equal(groupSpendLastHour(fx.groupId).turns, 1, "the no-ACK turn is still accounted");
});

test("real tick: peer task wakes member -> result to peer + CC lead", async () => {
  const { lead, member, peer, fx, memberCtx } = mkGroup("task");
  fx.inbox(peer).send(member, "cross-check this", "task");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 1);
  const peerReplies = fx.inbox(peer).readOwnInbox(false);
  assert.equal(peerReplies.length, 1);
  assert.equal(peerReplies[0].kind, "result");
  const leadReplies = fx.inbox(lead).readOwnInbox(false);
  assert.equal(leadReplies.length, 1);
  assert.equal(leadReplies[0].kind, "result");
});

test("real tick: lead task wakes member -> exactly one result to lead (no CC duplicate)", async () => {
  const { lead, member, peer, fx, memberCtx } = mkGroup("leadtask");
  fx.inbox(lead).send(member, "do the work", "task");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 1);
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 1);
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 0);
});

test("real tick: legacy note without kind is treated as task (ACK + lead CC)", async () => {
  const { lead, member, peer, fx, memberCtx } = mkGroup("legacy");
  writeLegacyNote(HOME, member, { sessionId: peer, name: "Peer", device: "test" }, "legacy task text");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 1);
  const peerReplies = fx.inbox(peer).readOwnInbox(false);
  assert.equal(peerReplies.length, 1);
  assert.equal(peerReplies[0].kind, "result");
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 1);
});

test("real tick: question kind wakes member -> result + lead CC", async () => {
  const { lead, member, peer, fx, memberCtx } = mkGroup("question");
  fx.inbox(peer).send(member, "which file?", "question");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 1);
  assert.equal(fx.inbox(peer).readOwnInbox(false).length, 1);
  assert.equal(fx.inbox(lead).readOwnInbox(false).length, 1);
});

test("real tick: ask/reply types are not autonomy wakes", async () => {
  const { member, peer, fx, memberCtx } = mkGroup("askreply");
  const ask = fx.inbox(peer).sendAsk(member, "blocking question");
  assert.equal(ask.ok, true);
  fx.inbox(peer).sendReply(member, ask.thread!, "reply text");
  const r = await runTick(member, fx.inbox(member), memberCtx);
  assert.equal(r.runnerCalls, 0, "ask/reply are excluded from autonomy notes (Responder/awaitReply own them)");
  assert.equal(seam.telemetry().getMetrics().llm.calls, 0);
});

test("real tick: lead woken by result -> non-waking status", async () => {
  const { lead, member, fx, leadCtx } = mkGroup("leadresult");
  fx.inbox(member).send(lead, "member result", "result");
  const r = await runTick(lead, fx.inbox(lead), leadCtx);
  assert.equal(r.runnerCalls, 1);
  const replies = fx.inbox(member).readOwnInbox(false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "status");
});
