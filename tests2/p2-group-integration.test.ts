// =============================================================================
// P2 integration — through the real queryLoop, not just the pure helpers:
//   · a lead woken by a peer result auto-replies with a non-waking `status`;
//   · a member woken by a peer auto-replies `result` AND CCs the lead;
//   · chat notes are marked read but never injected into the prompt.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox } from "../src/coordination/inbox.js";
import { createGroup, addMember, setGroupAutonomy } from "../src/coordination/groups.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-p2-int-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const INBOX_ROOT = join(HOME, "instances");

function makeGroup(tag: string, members: Array<{ sid: string; role: "lead" | "member"; name: string }>): string {
  const g = createGroup({ name: `P2 ${tag}`, description: `integration test group ${tag}` });
  for (const m of members) addMember(g.id, { sessionId: m.sid, role: m.role, name: m.name });
  setGroupAutonomy(g.id, { mode: "on-message" });
  return g.id;
}

function scripted(text: string, captured?: any[]) {
  return {
    call: (params: any) => {
      captured?.push(params);
      return (async function* () { yield { type: "text_delta", delta: text }; })();
    },
  };
}

function deps(provider: any) {
  return {
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  };
}

test("lead woken by a peer result auto-replies with a non-waking status", async () => {
  const lead = "lead-a1-session";
  const member = "member-a1-session";
  const gid = makeGroup("lead", [
    { sid: lead, role: "lead", name: "Lead" },
    { sid: member, role: "member", name: "Member" },
  ]);

  seam.resetHistory();
  seam.setSessionId(lead);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext({ groupId: gid, role: "lead", name: "Lead" });
  seam.setPendingWakePeers([{ sessionId: member, name: "Member", kind: "result" }]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(new Inbox({ sessionId: lead, name: "Lead", device: "test" }, INBOX_ROOT));
  seam.setDeps(deps(scripted("lead summary")));

  await seam.queryLoop("member delivered a result", { source: "autonomous" });

  const memberInbox = new Inbox({ sessionId: member, name: "Member", device: "test" }, INBOX_ROOT).readOwnInbox(false);
  assert.equal(memberInbox.length, 1);
  assert.equal(memberInbox[0].kind, "status", "lead must reply with a non-waking status");
  assert.equal(memberInbox[0].text, "lead summary");
});

test("member woken by a peer auto-replies result and CCs the lead", async () => {
  const lead = "lead-b2-session";
  const member = "member-b2-session";
  const peer = "peer-b2-session";
  const gid = makeGroup("member", [
    { sid: lead, role: "lead", name: "Lead" },
    { sid: member, role: "member", name: "Member" },
    { sid: peer, role: "member", name: "Peer" },
  ]);

  seam.resetHistory();
  seam.setSessionId(member);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext({ groupId: gid, role: "member", name: "Member" });
  seam.setPendingWakePeers([{ sessionId: peer, name: "Peer", kind: "task" }]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(new Inbox({ sessionId: member, name: "Member", device: "test" }, INBOX_ROOT));
  seam.setDeps(deps(scripted("member deliverable")));

  await seam.queryLoop("peer asked for work", { source: "autonomous" });

  const peerInbox = new Inbox({ sessionId: peer, name: "Peer", device: "test" }, INBOX_ROOT).readOwnInbox(false);
  assert.equal(peerInbox.length, 1);
  assert.equal(peerInbox[0].kind, "result");
  assert.equal(peerInbox[0].text, "member deliverable");

  const leadInbox = new Inbox({ sessionId: lead, name: "Lead", device: "test" }, INBOX_ROOT).readOwnInbox(false);
  assert.equal(leadInbox.length, 1, "member woken by non-lead peer must CC the lead");
  assert.equal(leadInbox[0].kind, "result");
});

test("chat is marked read but dropped from the prompt; task stays visible", async () => {
  const self = "self-c3-session";
  const sender = "sender-c3-session";
  const selfInbox = new Inbox({ sessionId: self, name: "Self", device: "test" }, INBOX_ROOT);
  const senderInbox = new Inbox({ sessionId: sender, name: "Sender", device: "test" }, INBOX_ROOT);
  senderInbox.send(self, "TASK_ONLY_TOKEN please inspect", "task");
  senderInbox.send(self, "CHAT_ONLY_TOKEN lol", "chat");

  seam.resetHistory();
  seam.setSessionId(self);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(selfInbox);
  const captured: any[] = [];
  seam.setDeps(deps(scripted("ok", captured)));

  await seam.queryLoop("hello");

  // Incoming messages live in the DYNAMIC CONTEXT user block, not in the stable
  // system prefix; inspect the full request payload the provider receives.
  const requestText = (captured[0]?.messages ?? [])
    .map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
  assert.ok(requestText.includes("TASK_ONLY_TOKEN"), "task message must reach the prompt");
  assert.ok(!requestText.includes("CHAT_ONLY_TOKEN"), "chat message must not reach the prompt");
  assert.equal(selfInbox.readOwnInbox(false).length, 0, "both notes were consumed (chat dropped, task surfaced)");
});
