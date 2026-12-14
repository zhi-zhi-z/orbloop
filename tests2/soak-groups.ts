// =============================================================================
// Group-protocol soak — runs real queryLoop autonomous turns for a lead+member
// group over many task cycles, with real inbox files and the shared budget
// ledger:
//   lead task/status/chat → member wakes → auto result → lead wakes → auto status
//   → member has only a non-waking status left (loop stops).
// Asserts turns are exactly 2/cycle, chat is consumed but never wakes, unread
// status is the only leftover, the ledger matches, and read-message pruning keeps
// exactly the unread set.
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
const MEMBER = "member-soak-session";
const ROOT = join(HOME, "instances");

const group = createGroup({ name: "Soak group", description: "group protocol soak" });
addMember(group.id, { sessionId: LEAD, role: "lead", name: "Lead" });
addMember(group.id, { sessionId: MEMBER, role: "member", name: "Member" });
setGroupAutonomy(group.id, { mode: "on-message", maxTurnsPerHour: 100_000, maxTokensPerHour: 100_000_000 });

const leadInbox = new Inbox({ sessionId: LEAD, name: "Lead", device: "soak" }, ROOT);
const memberInbox = new Inbox({ sessionId: MEMBER, name: "Member", device: "soak" }, ROOT);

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

async function runAgent(sid: string, role: "lead" | "member", inbox: Inbox): Promise<boolean> {
  const notes = inbox.readOwnInbox(false).filter((m) => m.type !== "ask" && m.type !== "reply" && noteWakes(m));
  if (notes.length === 0) return false;
  const peers = new Map<string, { sessionId: string; name: string; kind: any }>();
  for (const m of notes) peers.set(m.from.sessionId, { sessionId: m.from.sessionId, name: m.from.name, kind: noteKind(m) });
  seam.resetHistory();
  seam.setSessionId(sid);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setGroupContext({ groupId: group.id, role, name: role === "lead" ? "Lead" : "Member" });
  seam.setInbox(inbox);
  seam.setPendingWakePeers([...peers.values()]);
  seam.setPendingGroupFinalize(false);
  await seam.queryLoop("process inbox", { source: "autonomous" });
  return true;
}

const started = Date.now();
let leadTurns = 0;
let memberTurns = 0;
let extraTurns = 0;

for (let cycle = 1; cycle <= CYCLES; cycle++) {
  leadInbox.send(MEMBER, `task ${cycle}: do the work`, "task");
  leadInbox.send(MEMBER, `status ${cycle}: lead working`, "status");
  leadInbox.send(MEMBER, `chat ${cycle}: hello`, "chat");

  if (await runAgent(MEMBER, "member", memberInbox)) memberTurns++;
  if (await runAgent(LEAD, "lead", leadInbox)) leadTurns++;
  // The lead's auto-reply is a `status`, which must NOT wake the member again.
  if (await runAgent(MEMBER, "member", memberInbox)) extraTurns++;
}

const metrics = seam.telemetry().getMetrics();
const memberUnread = memberInbox.readOwnInbox(false);
const leadUnread = leadInbox.readOwnInbox(false);
const ledger = groupSpendLastHour(group.id);
const memberInboxDir = join(ROOT, MEMBER, "inbox");
const leadInboxDir = join(ROOT, LEAD, "inbox");
const memberFilesBefore = readdirSync(memberInboxDir).filter((f) => f.endsWith(".json")).length;
const leadFilesBefore = readdirSync(leadInboxDir).filter((f) => f.endsWith(".json")).length;

// Pruning with a clock past retention must keep only the unread status.
const pruneAt = Date.now() + DEFAULT_READ_RETENTION_MS + 1000;
const memberPruned = memberInbox.pruneRead(DEFAULT_READ_RETENTION_MS, pruneAt);
const leadPruned = leadInbox.pruneRead(DEFAULT_READ_RETENTION_MS, pruneAt);
const memberFilesAfter = readdirSync(memberInboxDir).filter((f) => f.endsWith(".json")).length;
const leadFilesAfter = readdirSync(leadInboxDir).filter((f) => f.endsWith(".json")).length;
const memberStillUnread = memberInbox.readOwnInbox(false);

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
}
const expectedTurns = CYCLES * 2;
check("member-turns", memberTurns === CYCLES, `${memberTurns}/${CYCLES}`);
check("lead-turns", leadTurns === CYCLES, `${leadTurns}/${CYCLES}`);
check("no-status-re-wake", extraTurns === 0, `extra member wakes=${extraTurns}`);
check("llm-calls", metrics.llm.calls === expectedTurns, `expected ${expectedTurns}, got ${metrics.llm.calls}`);
check("no-tool-errors", metrics.tools.calls === 0 && metrics.errors.count === 0, `tools=${metrics.tools.calls}, errors=${metrics.errors.count}`);
check("member-left-only-status", memberUnread.length === 1 && memberUnread[0].kind === "status", JSON.stringify(memberUnread.map((m) => m.kind)));
check("lead-inbox-drained", leadUnread.length === 0, `unread=${leadUnread.length}`);
check("group-ledger-turns", ledger.turns === expectedTurns, `turns=${ledger.turns}`);
check("group-ledger-tokens", ledger.tokens === expectedTurns * 120, `tokens=${ledger.tokens}`);
check("prune-keeps-unread", memberPruned.deleted === memberFilesBefore - 1 && memberFilesAfter === 1 && memberStillUnread.length === 1, `deleted=${memberPruned.deleted}, files=${memberFilesBefore}->${memberFilesAfter}`);
check("lead-read-pruned", leadPruned.deleted === leadFilesBefore && leadFilesAfter === 0, `deleted=${leadPruned.deleted}, files=${leadFilesBefore}->${leadFilesAfter}`);

const report = {
  cycles: CYCLES,
  turns: expectedTurns,
  durationMs: Date.now() - started,
  memberTurns,
  leadTurns,
  extraTurns,
  ledger,
  memberUnread: memberUnread.map((m) => ({ kind: m.kind, text: m.text })),
  prune: { member: memberPruned, lead: leadPruned },
  checks,
  metrics,
};
const reportPath = process.env.OUROBOROS_SOAK_GROUP_REPORT ? resolve(process.env.OUROBOROS_SOAK_GROUP_REPORT) : join(HOME, "soak-groups-report.json");
try { writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf-8"); } catch { /* best-effort */ }

const failed = checks.filter((c) => !c.ok).length;
console.log(`\ngroup soak: ${CYCLES} cycles / ${expectedTurns} turns, ${report.durationMs}ms, ledger=${ledger.turns} turns/${ledger.tokens} tokens, member unread=${memberUnread.map((m) => m.kind).join(",") || "none"}`);
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
console.log(`report: ${reportPath}`);
if (failed > 0) {
  console.error(`\ngroup soak FAILED: ${failed} check(s)`);
  process.exitCode = 1;
} else {
  console.log(`\ngroup soak PASSED: ${checks.length} checks`);
}
