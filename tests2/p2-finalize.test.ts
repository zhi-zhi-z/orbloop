// =============================================================================
// P2 finalize / group_report integration — engine-mode autonomy tick + the
// lead-only report handler. Ensures:
//   · pending finalize nudges the lead ONCE when members are idle;
//   · a reasoning member suppresses the nudge (still pending);
//   · group_report emits the event and clears pending;
//   · members cannot call group_report.
// =============================================================================

process.env.OUROBOROS_TEST = "1";
process.env.OUROBOROS_ENGINE = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGroup, addMember, setGroupAutonomy } from "../src/coordination/groups.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-p2-finalize-"));
process.env.OUROBOROS_DATA_HOME = HOME;

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

const LEAD = "lead-f1-session";
const MEMBER = "member-f1-session";

function makeGroup(): string {
  const g = createGroup({ name: "P2 finalize", description: "finalize integration group" });
  addMember(g.id, { sessionId: LEAD, role: "lead", name: "Lead" });
  addMember(g.id, { sessionId: MEMBER, role: "member", name: "Member" });
  setGroupAutonomy(g.id, { mode: "on-message" });
  return g.id;
}

test("finalize guard nudges the lead once when members are idle", () => {
  const gid = makeGroup();
  const calls: Array<{ input: string; opts: any }> = [];
  seam.setSessionId(LEAD);
  seam.setGroupContext({ groupId: gid, role: "lead", name: "Lead" });
  seam.setBlackboard(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(true);
  seam.setAutonomyRunner((input: string, opts: any) => calls.push({ input, opts }));

  seam.autonomyTick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].input, /\[FINALIZE\]/);
  assert.equal(calls[0].opts?.source, "autonomous");
  assert.equal(seam.pendingGroupFinalize(), false, "nudge fires once and clears pending");

  seam.autonomyTick();
  assert.equal(calls.length, 1, "second tick must not nudge again");
});

test("a reasoning member suppresses the finalize nudge", () => {
  const gid = makeGroup();
  const calls: string[] = [];
  seam.setSessionId(LEAD);
  seam.setGroupContext({ groupId: gid, role: "lead", name: "Lead" });
  seam.setBlackboard({ list: () => [{ sessionId: MEMBER, state: "reasoning" }] });
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(true);
  seam.setAutonomyRunner((input: string) => calls.push(input));

  seam.autonomyTick();
  assert.equal(calls.length, 0);
  assert.equal(seam.pendingGroupFinalize(), true, "still pending until the member is idle");
});

test("group_report is lead-only, emits an event, and clears pending", () => {
  const gid = makeGroup();
  const events: any[] = [];
  repl.setEngineSink((ev: any) => events.push(ev));
  seam.setSessionId(LEAD);
  seam.setGroupContext({ groupId: gid, role: "lead", name: "Lead" });
  seam.setPendingGroupFinalize(true);

  const ok = seam.groupReport({ text: "all done: result.md" });
  assert.equal(ok.success, true);
  assert.equal(seam.pendingGroupFinalize(), false);
  assert.ok(events.some((e) => e.type === "group_report" && e.text === "all done: result.md"));

  seam.setGroupContext({ groupId: gid, role: "member", name: "Member" });
  seam.setPendingGroupFinalize(true);
  const denied = seam.groupReport({ text: "not mine" });
  assert.equal(denied.success, false);
  assert.equal(seam.pendingGroupFinalize(), true, "denied report must not clear pending");
  repl.setEngineSink(null);
});
