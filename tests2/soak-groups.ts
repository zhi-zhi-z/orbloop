// =============================================================================
// Group-protocol soak — runs real queryLoop autonomous turns for a 3-member
// group (lead + member A + member B) over many task cycles, with real inbox
// files and the shared budget ledger:
//
//   lead task/status/chat + member B task → member A wakes → auto result to both
//   → member B wakes on A's result (must NOT auto-ACK a result → loop stops)
//   → lead wakes on A's result → auto non-waking status to A
//   → A's only leftover is a non-waking status; B/lead inboxes are drained.
//
// Asserts exactly 3 turns/cycle (A, B-no-ACK, lead), no extra drain turns, chat
// never wakes, unread status on A is the only leftover, the ledger matches, and
// read-message pruning keeps exactly the unread set.
//
// Run: npm run test:soak (loop + groups)
//      OUROBOROS_SOAK_GROUP_CYCLES=50 npx tsx tests2/soak-groups.ts
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Inbox, noteKind, noteWakes, DEFAULT_READ_RETENTION_MS } from "../src/coordination/inbox.js";
import { createGroup, addMember, setGroupAutonomy } from "../src/coordination/groups.js";
import { groupSpendLastHour } from "../src/coordination/group-budget.js";

const CYCLES = Math.max(1, Math.min(500, parseInt(process.env.OUROBOROS_SOAK_GROUP_CYCLES ?? "20", 10) || 20));
const HOME = mkdtempSync(join(tmpdir(), "ouro-soak-groups-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
if (!seam) throw new Error("test seam missing (OUROBOROS_TEST=1 was not honored)");

const LEAD = "lead-soak-session";
const MEMBER_A = "member-a-soak-session";
const MEMBER_B = "member-b-soak-session";
const ROOT = join(HOME, "instances");

const group = createGroup({ name: "Soak group", description: "3-member group protocol soak" });
addMember(group.id, { sessionId: LEAD, role: "lead", name: "Lead" });
addMember(group.id, { sessionId: MEMBER_A, role: "member", name: "Member A" });
addMember(group.id, { sessionId: MEMBER_B, role: "member", name: "Member B" });
setGroupAutonomy(group.id, { mode: "on-message", maxTurnsPerHour: 100_000, maxTokensPerHour: 100_000_000 });

const leadInbox = new Inbox({ sessionId: LEAD, name: "Lead", device: "soak" }, ROOT);
const memberAInbox = new Inbox({ sessionId: MEMBER_A, name: "Member A", device: "soak" }, ROOT);
const memberBInbox = new Inbox({ sessionId: MEMBER_B, name: "Member B", device: "soak" }, ROOT);

const provider = {
  call: () => (async function* () {
    yield { type: "text_delta", delta: "ACK" };
    yield { type: "usage", promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheHitTokens: 80, cacheMissTokens: 20 };
  })(),
};
seam.setDeps({
  provider,
  toolRegistry: { listAll: () => [], resolve: () => undefined },
  toolExecutor: { execute: async () => ({ success: true, output: "" }) },
  memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
});
seam.telemetry().reset();

async function runAgent(sid: string, role: "lead" | "member", name: string, inbox: Inbox): Promise<boolean> {
  const notes = inbox.readOwnInbox(false).filter((m) => m.type !== "ask" && m.type !== "reply" && noteWakes(m));
  if (notes.length === 0) return false;
  const peers = new Map<string, { sessionId: string; name: string; kind: any }>();
  for (const m of notes) peers.set(m.from.sessionId, { sessionId: m.from.sessionId, name: m.from.name, kind: noteKind(m) });
  seam.resetHistory();
  seam.setSessionId(sid);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext({ groupId: group.id, role, name });
  seam.setInbox(inbox);
  seam.setPendingWakePeers([...peers.values()]);
  seam.setPendingGroupFinalize(false);
  await seam.queryLoop("process inbox", { source: "autonomous" });
  return true;
}

const started = Date.now();
let memberATurns = 0;
let memberBTurns = 0;
let leadTurns = 0;
let extraTurns = 0;

for (let cycle = 1; cycle <= CYCLES; cycle++) {
  // Lead directs A; B also asks A for a cross-check. A's auto result goes to both.
  leadInbox.send(MEMBER_A, `task ${cycle}: do the work`, "task");
  leadInbox.send(MEMBER_A, `status ${cycle}: lead working`, "status");
  leadInbox.send(MEMBER_A, `chat ${cycle}: hello`, "chat");
  memberBInbox.send(MEMBER_A, `task-b ${cycle}: cross-check`, "task");

  if (await runAgent(MEMBER_A, "member", "Member A", memberAInbox)) memberATurns++;
  // B is woken ONLY by A's result. The guard says: do not auto-ACK a result.
  if (await runAgent(MEMBER_B, "member", "Member B", memberBInbox)) memberBTurns++;
  // Lead is woken by A's result and replies with a non-waking status to A.
  if (await runAgent(LEAD, "lead", "Lead", leadInbox)) leadTurns++;

  // Drain: with the guard, A only has a non-waking status, B/lead are empty.
  // Without it, B's result ACK wakes A → A's result wakes B → ... (caught here).
  for (let round = 0; round < 3; round++) {
    let ran = 0;
    if (await runAgent(MEMBER_A, "member", "Member A", memberAInbox)) { extraTurns++; ran++; }
    if (await runAgent(MEMBER_B, "member", "Member B", memberBInbox)) { extraTurns++; ran++; }
    if (await runAgent(LEAD, "lead", "Lead", leadInbox)) { extraTurns++; ran++; }
    if (ran === 0) break;
  }
}

const metrics = seam.telemetry().getMetrics();
const memberAUnread = memberAInbox.readOwnInbox(false);
const memberBUnread = memberBInbox.readOwnInbox(false);
const leadUnread = leadInbox.readOwnInbox(false);
const ledger = groupSpendLastHour(group.id);
const memberAInboxDir = join(ROOT, MEMBER_A, "inbox");
const memberBInboxDir = join(ROOT, MEMBER_B, "inbox");
const leadInboxDir = join(ROOT, LEAD, "inbox");
const memberAFilesBefore = readdirSync(memberAInboxDir).filter((f) => f.endsWith(".json")).length;
const memberBFilesBefore = readdirSync(memberBInboxDir).filter((f) => f.endsWith(".json")).length;
const leadFilesBefore = readdirSync(leadInboxDir).filter((f) => f.endsWith(".json")).length;

// Pruning with a clock past retention must keep only A's unread status.
const pruneAt = Date.now() + DEFAULT_READ_RETENTION_MS + 1000;
const memberAPruned = memberAInbox.pruneRead(DEFAULT_READ_RETENTION_MS, pruneAt);
const memberBPruned = memberBInbox.pruneRead(DEFAULT_READ_RETENTION_MS, pruneAt);
const leadPruned = leadInbox.pruneRead(DEFAULT_READ_RETENTION_MS, pruneAt);
const memberAFilesAfter = readdirSync(memberAInboxDir).filter((f) => f.endsWith(".json")).length;
const memberBFilesAfter = readdirSync(memberBInboxDir).filter((f) => f.endsWith(".json")).length;
const leadFilesAfter = readdirSync(leadInboxDir).filter((f) => f.endsWith(".json")).length;
const memberAStillUnread = memberAInbox.readOwnInbox(false);

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
}
const expectedTurns = CYCLES * 3;
check("member-a-turns", memberATurns === CYCLES, `${memberATurns}/${CYCLES}`);
check("member-b-turns", memberBTurns === CYCLES, `${memberBTurns}/${CYCLES} (woken by A's result, no ACK)`);
check("lead-turns", leadTurns === CYCLES, `${leadTurns}/${CYCLES}`);
check("no-extra-turns", extraTurns === 0, `extra drain turns=${extraTurns} (result→result ping-pong or status re-wake)`);
check("llm-calls", metrics.llm.calls === expectedTurns, `expected ${expectedTurns}, got ${metrics.llm.calls}`);
check("no-tool-errors", metrics.tools.calls === 0 && metrics.errors.count === 0, `tools=${metrics.tools.calls}, errors=${metrics.errors.count}`);
check("member-a-left-only-status", memberAUnread.length === 1 && memberAUnread[0].kind === "status", JSON.stringify(memberAUnread.map((m) => m.kind)));
check("member-b-no-result-ack", memberBUnread.length === 0, `B unread=${JSON.stringify(memberBUnread.map((m) => m.kind))} (B must not ACK A's result)`);
check("lead-inbox-drained", leadUnread.length === 0, `unread=${leadUnread.length}`);
check("group-ledger-turns", ledger.turns === expectedTurns, `turns=${ledger.turns}`);
check("group-ledger-tokens", ledger.tokens === expectedTurns * 120, `tokens=${ledger.tokens}`);
check("prune-keeps-unread", memberAPruned.deleted === memberAFilesBefore - 1 && memberAFilesAfter === 1 && memberAStillUnread.length === 1, `deleted=${memberAPruned.deleted}, files=${memberAFilesBefore}->${memberAFilesAfter}`);
check("member-b-read-pruned", memberBPruned.deleted === memberBFilesBefore && memberBFilesAfter === 0, `deleted=${memberBPruned.deleted}, files=${memberBFilesBefore}->${memberBFilesAfter}`);
check("lead-read-pruned", leadPruned.deleted === leadFilesBefore && leadFilesAfter === 0, `deleted=${leadPruned.deleted}, files=${leadFilesBefore}->${leadFilesAfter}`);

const report = {
  cycles: CYCLES,
  members: 3,
  turns: expectedTurns,
  durationMs: Date.now() - started,
  memberATurns,
  memberBTurns,
  leadTurns,
  extraTurns,
  ledger,
  memberAUnread: memberAUnread.map((m) => ({ kind: m.kind, text: m.text })),
  memberBUnread: memberBUnread.map((m) => ({ kind: m.kind, text: m.text })),
  leadUnread: leadUnread.map((m) => ({ kind: m.kind, text: m.text })),
  prune: { memberA: memberAPruned, memberB: memberBPruned, lead: leadPruned },
  checks,
  metrics,
};
const reportPath = process.env.OUROBOROS_SOAK_GROUP_REPORT ? resolve(process.env.OUROBOROS_SOAK_GROUP_REPORT) : join(HOME, "soak-groups-report.json");
try { writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf-8"); } catch { /* best-effort */ }

const failed = checks.filter((c) => !c.ok).length;
console.log(`\ngroup soak: ${CYCLES} cycles / ${expectedTurns} turns (3 members), ${report.durationMs}ms, ledger=${ledger.turns} turns/${ledger.tokens} tokens, A unread=${memberAUnread.map((m) => m.kind).join(",") || "none"}, B unread=${memberBUnread.map((m) => m.kind).join(",") || "none"}`);
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
console.log(`report: ${reportPath}`);
if (failed > 0) {
  console.error(`\ngroup soak FAILED: ${failed} check(s)`);
  process.exitCode = 1;
} else {
  console.log(`\ngroup soak PASSED: ${checks.length} checks`);
}
