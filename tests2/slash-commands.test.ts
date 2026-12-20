// =============================================================================
// Phase 6 slash-command handler tests (pure handler/ctx level, no readline).
// Covers the domain modules extracted from repl.ts.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeState } from "../src/runtime/state.js";
import { dispatchSlash } from "../src/cli/slash/index.js";
import type { SlashContext } from "../src/cli/slash/context.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-slash-"));
process.env.OUROBOROS_DATA_HOME = HOME;

function makeCtx(overrides: Record<string, any> = {}): { ctx: SlashContext; out: string[]; state: any; calls: any[] } {
  const out: string[] = [];
  const calls: any[] = [];
  const state: any = createRuntimeState();
  state.services.slashParser = {
    renderHelp: (cmd: string) => `help for ${cmd}`,
    parse: () => null,
  };
  const ctx: SlashContext = {
    log: (s: string) => out.push(s),
    A: { R: "", B: "", D: "", r: "", g: "", y: "", bl: "", m: "", c: "", w: "", dim: "" },
    state,
    telemetry: { getMetrics: () => ({
      uptimeMs: 5000,
      llm: { calls: 2, p50LatencyMs: 10, p95LatencyMs: 20 },
      tokens: { total: 100, prompt: 60, completion: 40, cacheHitRate: 0.5, cacheHit: 5, cacheMiss: 5 },
      tools: { calls: 3, successRate: 2 / 3, failures: 1, p50LatencyMs: 5 },
      compression: { triggers: 0, layers: 0 },
      errors: { count: 0 },
      memory: { heapUsedMB: 12 },
      audit: { buffered: 1, capacity: 50 },
    }) },
    saveSessionState: () => calls.push("saveSessionState"),
    saveSessionAndExit: async () => { calls.push("saveSessionAndExit"); },
    syncGroupContext: () => ({ name: "Team", role: "lead", groupId: "g1" }),
    writeForkTranscript: (...args: any[]) => calls.push(["writeForkTranscript", ...args]),
    ...overrides,
  };
  return { ctx, out, state, calls };
}

async function run(cmd: string, ctx: SlashContext): Promise<boolean> {
  const parsed = {
    command: cmd.split(" ")[0],
    args: cmd.split(" ").slice(1),
    flags: {},
    raw: cmd,
  };
  return dispatchSlash(parsed, ctx);
}

test("help + clear + exit dispatch", async () => {
  const { ctx, out, calls } = makeCtx();
  assert.equal(await run("/help", ctx), true);
  assert.ok(out.some((l) => l.includes("Commands")));
  assert.ok(out.some((l) => l.includes("/memory")));
  assert.ok(out.some((l) => l.includes("/recipe")));

  const helpTopic = makeCtx();
  await run("/help memory", helpTopic.ctx);
  assert.ok(helpTopic.out.some((l) => l.includes("help for memory")));

  await run("/exit", ctx);
  assert.ok(calls.includes("saveSessionAndExit"));
});

test("/memory count/list/migrate and /skills /install", async () => {
  const { ctx, out, state } = makeCtx();
  const queries: string[] = [];
  state.services.memoryStorage = {
    counts: () => ({ working: 2, longterm: 3 }),
    query: (q: string) => { queries.push(q); return [{ category: "pref", confidence: "user_confirmed", fact: "likes tea" }]; },
    migrateLegacy: (apply: boolean) => ({ legacyFacts: 4, skippedShared: 1, migrated: apply ? 3 : 0, alreadyMigrated: 0, bySession: { s1: 2 }, backupPath: "/bak" }),
    rollbackLegacyMigration: () => ({ restored: true, backupPath: "/bak", removedSessionFacts: 2, clearedTombstones: 1 }),
  };
  await run("/memory count", ctx);
  assert.ok(out.some((l) => l.includes("Working: 2 | Long-term: 3")));
  out.length = 0;
  await run("/memory list tea", ctx);
  assert.deepEqual(queries, ["tea"]);
  assert.ok(out.some((l) => l.includes("likes tea")));
  out.length = 0;
  await run("/memory migrate --apply", ctx);
  assert.ok(out.some((l) => l.includes("Memory migration")));
  assert.ok(out.some((l) => l.includes("by session")));
  assert.ok(out.some((l) => l.includes("backup: /bak")));
  out.length = 0;
  await run("/memory migrate --rollback /bak", ctx);
  assert.ok(out.some((l) => l.includes("Rolled back memory migration")));

  state.services.skillInstaller = {
    loadReport: () => ({ installed: [{ name: "docx", description: "d" }], invalid: [{ name: "bad", reason: "r", path: "/p" }] }),
    installFromGitHub: (name: string) => (name === "docx" ? { name: "docx", description: "Word docs" } : null),
  };
  out.length = 0;
  await run("/skills", ctx);
  assert.ok(out.some((l) => l.includes("Skills (1)")));
  assert.ok(out.some((l) => l.includes("1 invalid skill directory")));
  out.length = 0;
  await run("/install docx", ctx);
  assert.ok(out.some((l) => l.includes("docx — Word docs")));
  out.length = 0;
  await run("/install missing", ctx);
  assert.ok(out.some((l) => l.includes("Failed")));
});

test("/sessions /session /checkpoint /tasks /history", async () => {
  const { ctx, out, state } = makeCtx();
  state.services.checkpointManager = {
    create: () => ({ checkpointId: "cp-1" }),
    list: () => [{ id: "cp-1", label: "first" }],
  };
  state.conversationHistory = [{ role: "user", content: "hi" }];
  state.services.taskRegistry = { getAllTasks: () => [{ taskId: "t1", status: "completed", description: "do" }] };
  state.services.promptHistory = { entries: [{ input: "/help" }] };

  await run("/checkpoint", ctx);
  assert.ok(out.some((l) => l.includes("Checkpoint: cp-1")));
  out.length = 0;
  await run("/tasks", ctx);
  assert.ok(out.some((l) => l.includes("Task Tree (1)")));
  assert.ok(out.some((l) => l.includes("t1 | completed")));
  out.length = 0;
  await run("/history", ctx);
  assert.ok(out.some((l) => l.includes("History (last 15)")));
  assert.ok(out.some((l) => l.includes("/help")));
  out.length = 0;
  await run("/rewind", ctx);
  assert.ok(out.some((l) => l.includes("Checkpoints (use /rewind")));
  out.length = 0;
  await run("/sessions", ctx);
  assert.ok(out.some((l) => l.includes("No sessions found")));
  out.length = 0;
  mkdirSync(join(HOME, "sessions"), { recursive: true });
  await run("/session target", ctx);
  assert.ok(out.some((l) => l.includes("In-process session switching is disabled")));
  assert.ok(out.some((l) => l.includes("ourob continue target")));
});

test("/instances /groups /group-sync /send", async () => {
  const { ctx, out, state } = makeCtx();
  state.services.blackboard = {
    me: () => ({ name: "Me", sessionId: "self-session", device: "pc", state: "reasoning", currentTask: "work", pid: 1, ports: { engine: 1 }, heartbeat: Date.now() }),
    list: () => [{ name: "Other", sessionId: "other-session", device: "pc", state: "idle", pid: 2, ports: {}, heartbeat: Date.now() }],
  };
  await run("/instances", ctx);
  assert.ok(out.some((l) => l.includes("Instances (2)")));
  assert.ok(out.some((l) => l.includes("Me")));
  assert.ok(out.some((l) => l.includes("Other")));

  out.length = 0;
  await run("/groups", ctx);
  assert.ok(out.some((l) => l.includes("No agent groups exist yet")));

  out.length = 0;
  await run("/group-sync", ctx);
  assert.ok(out.some((l) => l.includes("Synced — you are lead of Team")));

  state.services.inbox = {
    send: (to: string, text: string) => (to === "bad" ? { ok: false, error: "nope" } : { ok: true }),
  };
  out.length = 0;
  await run("/send peer hello there", ctx);
  assert.ok(out.some((l) => l.includes("Sent to peer")));
  out.length = 0;
  await run("/send", ctx);
  assert.ok(out.some((l) => l.includes("Usage: /send")));
  out.length = 0;
  await run("/send bad hi", ctx);
  assert.ok(out.some((l) => l.includes("nope")));
});

test("/sandbox /metrics /diff /debug reuse", async () => {
  const { ctx, out, state } = makeCtx();
  state.services.bashSandbox = { dangerousRuleCount: () => 7 };
  state.services.git = { getDiff: () => "DIFF-BODY" };
  state.services.debugServer = { getPort: () => 9877, getAuthToken: () => "tok" };
  await run("/sandbox", ctx);
  assert.ok(out.some((l) => l.includes("7 dangerous patterns")));
  out.length = 0;
  await run("/metrics", ctx);
  assert.ok(out.some((l) => l.includes("LLM calls: 2")));
  assert.ok(out.some((l) => l.includes("cache hit 50.0%")));
  out.length = 0;
  await run("/diff", ctx);
  assert.ok(out.some((l) => l.includes("DIFF-BODY")));
  out.length = 0;
  await run("/debug", ctx);
  assert.ok(out.some((l) => l.includes("Debug server already running")));
  assert.ok(out.some((l) => l.includes("token=tok")));
});

test("/recipe list/run + workflow fallback + unknown suggestion", async () => {
  const { ctx, out, state } = makeCtx();
  const wf = {
    path: "/tmp/r.yaml",
    warnings: [],
    definition: { trigger: "/ship", name: "Ship", description: "ship it", steps: [{}, {}], type: "workflow" },
  };
  state.services.workflowRegistry = {
    listAll: () => [wf],
    getByTrigger: (t: string) => (t === "/ship" || t === "/recipe-ship" ? wf : null),
    suggestCorrection: (c: string) => (c === "/shp" ? "/ship" : null),
    reload: () => {},
  };
  state.services.workflowEngine = { getState: () => null, invoke: async () => ({ status: "completed", steps: [] }) };

  await run("/recipe list", ctx);
  assert.ok(out.some((l) => l.includes("Recipes (1)")));
  assert.ok(out.some((l) => l.includes("/ship")));
  out.length = 0;
  await run("/recipe run ship", ctx);
  assert.ok(out.some((l) => l.includes("Recipe: Ship")));
  assert.ok(out.some((l) => l.includes("Recipe completed")));
  out.length = 0;
  await run("/ship", ctx);
  assert.ok(out.some((l) => l.includes("Workflow: Ship")));
  assert.ok(out.some((l) => l.includes("Workflow completed")));
  out.length = 0;
  await run("/shp", ctx);
  assert.ok(out.some((l) => l.includes("Unknown: /shp")));
  assert.ok(out.some((l) => l.includes("Did you mean: /ship?")));
  out.length = 0;
  await run("/resume no-such", ctx);
  assert.ok(out.some((l) => l.includes("To resume, restart with")));
});
