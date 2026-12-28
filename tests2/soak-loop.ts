// =============================================================================
// Deterministic soak — drive the REAL ReAct loop for many turns with a scripted
// provider, then assert the runtime stays bounded:
//   · history is trimmed (chars bounded) despite N turns of tool output;
//   · compression actually fires;
//   · LLM/tool counters/tokens/cache are recorded by real telemetry;
//   · audit ring stays bounded;
//   · heap growth after warm-up stays below a generous ceiling.
//
// It measures the framework, not model quality. No network, no API key.
// Run: npm run test:soak                 (default 120 turns)
//      ORBLOOP_SOAK_TURNS=300 npm run test:soak
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getHeapStatistics } from "node:v8";
import { TranscriptWriter } from "../src/session/transcript.js";
import { resumeSession } from "../src/session/resume.js";

const TURNS = Math.max(1, Math.min(2000, parseInt(process.env.ORBLOOP_SOAK_TURNS ?? "120", 10) || 120));
// Keep the simulated window tight enough that the 0.85 compression gate is
// exercised after the static prompt was trimmed (at 12k the 60-turn CI soak
// stayed below the gate; 11k still reaches it and keeps the soak meaningful).
const CTX_WIN = Math.max(4_000, parseInt(process.env.ORBLOOP_SOAK_CTX_WIN ?? "11000", 10) || 11_000);
const TOOL_OUTPUT_CHARS = 1_200;
const WARMUP_TURNS = Math.min(10, Math.floor(TURNS / 4));
const HOME = mkdtempSync(join(tmpdir(), "ouro-soak-"));
process.env.ORBLOOP_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
if (!seam) throw new Error("test seam missing (ORBLOOP_TEST=1 was not honored)");

const telemetry = seam.telemetry();
telemetry.reset();
seam.resetHistory();
seam.setSessionId("soak-session");
seam.setCtxWin(CTX_WIN);
seam.setCompressionEnabled(true);
seam.setTodos([]);
// Disk/transcript coverage: logEvent writes through a real TranscriptWriter;
// afterwards resumeSession() must rebuild the conversation from the file.
const SESSION_ID = "soak-session";
const SESSIONS_DIR = join(HOME, "sessions");
const SESSION_DIR = join(SESSIONS_DIR, SESSION_ID);
mkdirSync(SESSION_DIR, { recursive: true });
const transcript = new TranscriptWriter(join(SESSION_DIR, "transcript.jsonl"));
seam.setTranscript(transcript);

const tools = ["orbloop:read"];
const registry = {
  listAll: () => tools.map((fqn) => ({
    fqn, source: "builtin", defaultVisibility: "all", parameters: [], description: fqn, dangerous: false,
  })),
  resolve: (fqn: string) => (tools.includes(fqn) ? { fqn, dangerous: false } : undefined),
};

let call = 0;
const provider = {
  call: (params: any) => {
    // L5 compression calls the same provider with a one-message summarizer
    // prompt. It must NOT consume the tool/answer script phase, or the whole
    // soak desynchronizes after the first L5 trigger.
    if (params?.messages?.length === 1 && String(params.messages[0]?.content ?? "").startsWith("Condense the following conversation")) {
      return (async function* () {
        yield { type: "text_delta", delta: "SOAK_SUMMARY" };
      })();
    }
    const turn = Math.floor(call / 2) + 1;
    const phase = call % 2;
    call++;
    return (async function* () {
      const usage = phase === 0
        ? { type: "usage", promptTokens: 1_200, completionTokens: 80, totalTokens: 1_280, cacheHitTokens: 900, cacheMissTokens: 300 }
        : { type: "usage", promptTokens: 1_400, completionTokens: 20, totalTokens: 1_420, cacheHitTokens: 1_000, cacheMissTokens: 420 };
      if (phase === 0) {
        yield { type: "tool_use_start", id: `soak-t${turn}`, name: "orbloop:read", index: 0 };
        yield { type: "tool_use_stop", id: `soak-t${turn}`, name: "orbloop:read", parsedArgs: { path: `soak/file-${turn}.txt` }, rawArgs: "{}" };
      } else {
        yield { type: "text_delta", delta: `SOAK_OK_${turn}`, index: 0 };
      }
      yield usage;
    })();
  },
};

let toolExecutions = 0;
seam.setDeps({
  provider,
  toolRegistry: registry,
  toolExecutor: {
    execute: async () => {
      toolExecutions++;
      return { success: true, output: `SOAK_CONTENT_${toolExecutions}_` + "x".repeat(TOOL_OUTPUT_CHARS) };
    },
  },
  memoryStorage: {
    query: () => [],
    write: () => {},
    flushToDisk: () => {},
    counts: () => ({ working: 0, longterm: 0 }),
  },
});

const started = Date.now();
let failed = 0;
let heapAtWarmup = 0;
const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  if (!ok) failed++;
}

for (let turn = 1; turn <= TURNS; turn++) {
  try {
    const out = String(await seam.queryLoop(`soak turn ${turn}: read soak/file-${turn}.txt and report`));
    if (!out.includes(`SOAK_OK_${turn}`)) {
      check(`turn-${turn}-marker`, false, out.slice(-120));
      break;
    }
  } catch (e: any) {
    check(`turn-${turn}-threw`, false, e?.message ?? String(e));
    break;
  }
  if (turn === WARMUP_TURNS) heapAtWarmup = getHeapStatistics().used_heap_size;
}
if (!heapAtWarmup) heapAtWarmup = getHeapStatistics().used_heap_size;

const history = seam.history();
const historyChars = history.reduce((n: number, m: any) => n + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
const heapEnd = getHeapStatistics().used_heap_size;
const heapGrowthMB = Math.round(((heapEnd - heapAtWarmup) / 1048576) * 10) / 10;
const metrics = telemetry.getMetrics();

// Disk transcript: every logEvent was appended through TranscriptWriter; resume
// must rebuild conversation messages from the file (not just keep them in RAM).
transcript.close();
const transcriptPath = join(SESSION_DIR, "transcript.jsonl");
const transcriptLines = readFileSync(transcriptPath, "utf-8").split("\n").filter(Boolean).length;
const transcriptBytes = statSync(transcriptPath).size;
const resumed = resumeSession(SESSION_ID, SESSIONS_DIR, process.cwd());
const resumedMessages = resumed.messages.length;

check("turns-completed", toolExecutions === TURNS, `expected ${TURNS}, got ${toolExecutions}`);
check("llm-calls", metrics.llm.calls >= TURNS * 2, `llm.calls=${metrics.llm.calls}, expected >= ${TURNS * 2}`);
check("tool-success", metrics.tools.calls === TURNS && metrics.tools.successRate === 1, `${metrics.tools.calls} calls, rate ${metrics.tools.successRate}`);
check("tokens-recorded", metrics.tokens.total > 0 && metrics.tokens.totalCompletion > 0, `total=${metrics.tokens.total}`);
check("cache-recorded", metrics.tokens.cacheHitRate > 0.6 && metrics.tokens.cacheHitRate < 0.9, `rate=${metrics.tokens.cacheHitRate}`);
check("history-bounded", historyChars < Math.max(80_000, CTX_WIN * 5), `${history.length} msgs, ${historyChars} chars`);
check("compression-fired", metrics.compression.triggers > 0, `triggers=${metrics.compression.triggers}`);
check("audit-bounded", metrics.audit.buffered <= metrics.audit.capacity, `${metrics.audit.buffered}/${metrics.audit.capacity}`);
check("no-errors", metrics.errors.count === 0, JSON.stringify(metrics.errors));
check("heap-growth", heapGrowthMB < 256, `${heapGrowthMB} MB growth after ${TURNS} turns`);
check("transcript-persisted", transcriptLines === transcript.count && transcriptBytes > 0, `${transcriptLines} lines, ${transcriptBytes} bytes`);
check("transcript-resume", resumed.success && resumedMessages >= TURNS, `resume=${resumed.success}, messages=${resumedMessages}`);

const report = {
  turns: TURNS,
  ctxWin: CTX_WIN,
  durationMs: Date.now() - started,
  historyMessages: history.length,
  historyChars,
  heapGrowthMB,
  transcriptLines,
  transcriptBytes,
  resumedMessages,
  checks,
  metrics,
};
const reportPath = process.env.ORBLOOP_SOAK_REPORT ? resolve(process.env.ORBLOOP_SOAK_REPORT) : join(HOME, "soak-report.json");
try { writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf-8"); } catch { /* report is best-effort */ }

console.log(`\nsoak: ${TURNS} turns, ${report.durationMs}ms, heap ${report.heapGrowthMB}MB growth, history ${history.length} msgs/${historyChars} chars, transcript ${transcriptLines} lines/${transcriptBytes}B, resume ${resumedMessages} msgs`);
console.log(`metrics: llm=${metrics.llm.calls} tools=${metrics.tools.calls} tokens=${metrics.tokens.total} cache=${(metrics.tokens.cacheHitRate * 100).toFixed(1)}% compression=${metrics.compression.triggers} audit=${metrics.audit.buffered}/${metrics.audit.capacity}`);
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
console.log(`report: ${reportPath}`);

if (failed > 0) {
  console.error(`\nsoak FAILED: ${failed} check(s)`);
  process.exitCode = 1;
} else {
  console.log(`\nsoak PASSED: ${checks.length} checks`);
}
