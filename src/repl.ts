import { reportError } from "./util/error-report.js";

// =============================================================================
// OrbLoop REPL — ReAct Engine (Reason → Act → Review)
// Claude Code-style queryLoop with 5 gates + step tracing
// =============================================================================

import * as readline from "node:readline";
import { writeFileSync, readFileSync, existsSync as fexists, mkdirSync as mkdirSyncFS, statSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, resolve as resolvePath } from "node:path";
import { hostname } from "node:os";
import { dataPath } from "./data-home.js";
import { randomUUID } from "node:crypto";
import { scrubProxyEnv } from "./security/proxy-env.js";
import { loadConfig } from "./config/loader.js";
import { isNoProviderError, missingProviderKeyEnvs, resolveModel } from "./llm/factory.js";
import { initSession } from "./session/lifecycle.js";
import { detectCapabilities } from "./terminal/detector.js";
import { SkillRegistry } from "./skills/registry.js";
import { WorkflowRegistry } from "./workflows/registry.js";
import { ToolRegistry } from "./tools/registry.js";
import { ToolExecutor } from "./tools/executor.js";
import { AgentLifecycleManager } from "./agents/lifecycle.js";
import { AgentRegistry } from "./agents/registry.js";
import { EventBus } from "./bus/event-bus.js";
import { TranscriptWriter } from "./session/transcript.js";
import { MemoryStorage } from "./memory/storage.js";
import { MemoryExtractor } from "./memory/extractor.js";
import { ProjectIndexer } from "./project/indexer.js";
import { CheckpointManager } from "./session/checkpoint.js";
import { SlashParser } from "./cli/slash-parser.js";
import { SkillInstaller } from "./cli/skill-installer.js";
import { createEofExitGuard } from "./cli/stdin-eof.js";
import { WorkflowEngine } from "./orchestration/workflow-engine.js";
import { SubtaskRegistry } from "./orchestration/subtasks.js";
import { buildSessionTranscript, learnFromSession, SESSION_SUMMARY_SYSTEM } from "./recipes/session-learn.js";
import { builtinTools, setBashClassifier, classifyBashCommand, configureBashRuntime } from "./tools/builtin-tools.js";
import { resolveToolAlias } from "./tools/namespaces.js";
import { McpClient } from "./mcp/client.js";
import { mcpToolDangerous, mcpServerTrustLabel, sanitizeMcpDescription } from "./mcp/policy.js";
import { McpResultStore, formatMcpResultForTool, readMcpResultPage, MCP_READ_RESULT_FQN, MCP_READ_RESULT_DESCRIPTION, MCP_READ_RESULT_PARAMETERS } from "./mcp/output.js";
import { startConfigWatching } from "./config/watcher.js";
// ---- Previously dead modules, now wired in ----
import { HookRegistry } from "./hooks/registry.js";
import { PluginLoader } from "./hooks/plugin-loader.js";
import { JitPermissionManager } from "./security/jit-permissions.js";
import { normalizePermissionMode } from "./security/permission-mode.js";
import { VERSION } from "./version.js";
import { setSecurityPathsConfig, setSelectedWorkspace, getSelectedWorkspace, getWorkspaceRoot, isInsideWorkspace, isAllowedOutsideWrite, isSystemWriteBlocked } from "./security/paths.js";
import { setInjectionMode } from "./security/injection-guard.js";
import { isHeadlessToolAllowed, isReadOnlyToolsetLocked, enableReadOnlyToolset } from "./security/headless-policy.js";
import { A, agentBadge, renderAgentPanel as renderAgentPanelFor, renderToolInBox, renderToolOutBox, renderTodoPanel, renderStatusBar } from "./tui/render.js";
import { createProgressLine, progressLineEnabled, reclaimProgressLine, releaseProgressLine } from "./tui/progress-line.js";
import { answerMark, answerStreamChunk, answerStreamEnd, createAnswerStream } from "./tui/answer-mark.js";
import { noteScreenBlock, systemLine } from "./tui/system-line.js";
import { sanitizeToolOutput } from "./tools/output.js";
import { createPermissionAsker, type PermissionDecision } from "./security/permission-ask.js";
import { wildcardGrantCovers } from "./security/grant-scope.js";
import { createToolHandlers } from "./runtime/tool-handlers.js";
import { createSessionControl } from "./session/control.js";
import { resolveInstanceName } from "./instance-name.js";
export type { PermissionDecision };
import { writeForkTranscript, stampOwnerMeta as persistStampOwnerMeta, loadPersistentRole as loadPersistentRoleFrom, stampRoleMeta as persistStampRoleMeta, loadPersistentUsage as loadPersistentUsageFrom, persistUsageMeta as persistUsageMetaToDisk, saveSessionState as persistSessionState, applyRunState as applyRunStatePersist } from "./session/persist.js";
import { TaskRegistry } from "./orchestration/task-registry.js";
import {
  subtaskToNode,
} from "./orchestration/task-tree.js";
import { PromptHistory } from "./tui/history.js";
import { BashSandbox } from "./virtualization/bash-sandbox.js";
import { createAutonomyController, AUTONOMOUS_TOOL_FQNS, AUTONOMOUS_TOOL_NAMES, type AutonomyRunner } from "./runtime/autonomy.js";
import { configureEngineApi, type EngineHandle } from "./engine/api.js";
import { VirtualFileSystem } from "./virtualization/filesystem.js";
import { CompactionCache } from "./context/compaction-cache.js";
import { compressContextPipeline } from "./context/compressor.js";
import { trimHistoryByTokens } from "./session/history-budget.js";
import type { ThinkingMode } from "./llm/types.js";
import { estimateTokenCount, shouldCompress } from "./llm/token-counter.js";
import { slicePairSafe } from "./llm/sanitize.js";
import { convertTools } from "./llm/tool-converter.js";
import { autoVerify } from "./verify/auto-verify.js";
import { resumeSession } from "./session/resume.js";
import { resolveContinueTarget } from "./session/continue-target.js";
import { sessionBelongsToWorkspace } from "./session/workspace-scope.js";
import { isValidSessionId } from "../bin/session-id.js";
import { sanitizeMessages } from "./session/message-sanitize.js";
import { prepareTurnPrompt, TRUST_DATA_RULE } from "./runtime/prompt.js";
import { buildEnvironmentContext, ENVIRONMENT_CONTEXT_OPEN } from "./runtime/environment-context.js";
import { runPostTurn } from "./runtime/post-turn.js";
import { runModelCall, type ModelCallResult } from "./runtime/model-call.js";
import {
  isEmptyCompletion,
  describeEmptyCompletion,
  recoveryMaxTokens,
  emptyRecoveryPrompt,
  emptyAbortNotice,
  EMPTY_TURN_ABORT_THRESHOLD,
} from "./runtime/empty-completion.js";
import { recoverFromModelError } from "./runtime/model-recovery.js";
import { modelEndpointContext } from "./llm/error-guidance.js";
import {
  bannerLines,
  bannerSuppressed,
  glyphTier,
  providerLabel,
  statusLine,
  trySuggestionLine,
  workspaceDangerHint,
  nonInteractiveTerminalNotice,
  missingApiKeyHint,
  missingProviderHint,
} from "./runtime/startup-guidance.js";
import { checkLatestRelease, updateCheckEnabled } from "./runtime/update-check.js";
import { runToolBatch } from "./runtime/tool-batch.js";
import { getTurnLimits, turnLimitReason, normalizePendingToolName, turnStopNotice, turnStopReason } from "./runtime/turn-limits.js";
import { chargeTurnTokens, createTurnBudgetState, tokenBudgetNote } from "./runtime/turn-budget.js";
import { repetitiveBlockedNotice, repetitiveRecoveryPrompt, repetitiveStopNotice } from "./runtime/turn-limits-extra.js";
import {
  firstLineOf,
  noBodyTurnNotice,
  shouldAnnounceSilentStep,
  silentStepNotice,
  silentStepThreshold,
  type LastToolResult,
  type TurnExitKind,
} from "./runtime/turn-output.js";
import {
  drainUserInterrupt,
  hasUserInterrupt,
  parkUserInterrupt,
  userInterruptContinuedNotice,
  userInterruptContinuedNotices,
  userInterruptDroppedNotices,
  userInterruptNotice,
  userInterruptNotices,
  userInterruptPrompt,
  userInterruptPrompts,
} from "./runtime/user-interrupt.js";
import { getCostLimits, costLimitReason, estimateCostUsd, rollCostDay } from "./runtime/cost.js";
import { readDailyCostRecovering, addDailyCost } from "./runtime/daily-cost.js";
import { createRuntimeState, createTurnState, type ReadyRuntimeState } from "./runtime/state.js";
import { effectiveCoordCtxWin as effectiveCoordCtxWinFor } from "./runtime/coord-window.js";
import { createBashSandboxFor } from "./runtime/bash-sandbox-factory.js";
import { dispatchSlash } from "./cli/slash/index.js";
import {
  scanSessionTranscript,
} from "./session/file-index.js";
import { readTranscriptSummary } from "./session/transcript-summary.js";
import { GitIntegration } from "./project/git.js";
import { TelemetryCollector } from "./observability/telemetry.js";
import { pruneStaleMetrics } from "./observability/metrics-registry.js";
import { installUiLog, setUiLogSession, flushUiLog } from "./observability/ui-log.js";
import { Blackboard } from "./coordination/blackboard.js";
import { Inbox, noteKind, type InboxKind } from "./coordination/inbox.js";
import { Responder } from "./coordination/responder.js";
import * as groups from "./coordination/groups.js";
import { recordGroupSpend, compactGroupLedger } from "./coordination/group-budget.js";
import {
  createAskTurnBudget,
  resetAskTurnBudget,
  MAX_ASKS_PER_TURN,
  MAX_ASKS_PER_TARGET_PER_TURN,
} from "./coordination/ask-dedupe.js";


/** Engine mode (ORBLOOP_ENGINE=1): stdout is reserved for the JSONL engine
 *  protocol (see src/engine.ts); all human/CLI rendering goes to stderr. */
export const ENGINE_MODE = process.env.ORBLOOP_ENGINE === "1";
// Hard path for unattended / untrusted-input runs: schema + central executor
// allowlist only (no bash/write/edit/rm/mkdir/docker/delegation). Even bypass
// permission mode cannot execute a non-allowlisted tool.
if (process.env.ORBLOOP_READ_ONLY === "1") enableReadOnlyToolset();
/** The bare stream write: the progress line's own frames go here, so they must
 *  not release the line they are drawing on. */
function raw(s:string){(ENGINE_MODE?process.stderr:process.stdout).write(s)}
// Every other writer takes the line away from the progress indicator first
// (erase, so no half-frame is left above the text) and gives it back when it
// finished on a line boundary. Without this, an OUT box printed mid-batch would
// be repainted over by the next spinner frame.
function p(s:string){ releaseProgressLine(); raw(s); if(s.endsWith("\n")) reclaimProgressLine(); }
function ln(s:string){ releaseProgressLine(); raw(s+"\n"); reclaimProgressLine(); }

/** Process-wide real telemetry: LLM/tool/compression metrics + bounded audit ring. */
const telemetry = new TelemetryCollector();
/** Live runtime state, owned by this composition root (Phase 8: no state-module singleton). */
export const runtimeState: ReadyRuntimeState = createRuntimeState() as unknown as ReadyRuntimeState;
// Engine API reads runtimeState + persistence/sandbox helpers through this
// injected context (api.ts has no import back into repl).
configureEngineApi({
  state: runtimeState,
  saveSessionState: () => saveSessionState(),
  effectiveCoordCtxWin: () => effectiveCoordCtxWin(),
  createBashSandbox: () => createBashSandbox(),
});
/** Auto-verify implementation; overridable from the test seam. */
/** Hard cap for the dynamic context block (chars). Env override for tests/tuning. */
const DYNAMIC_PROMPT_BUDGET_CHARS = (() => {
  const n = parseInt(process.env["ORBLOOP_DYNAMIC_PROMPT_BUDGET"] ?? "6000", 10);
  return Number.isFinite(n) && n >= 500 ? n : 6000;
})();
/** Latest N unread inbox messages surfaced in one prompt; older ones are marked read and reported as omitted. */

/** Append an event to the session transcript (no-op if not initialized). Never throws. */
function logEvent(type: string, payload: any): void {
  try { telemetry.recordEvent(type, payload); } catch  (__orbloopErr) { reportError("repl", __orbloopErr);  /* telemetry must never break the loop */ }
  if (!runtimeState.services.transcript) return;
  try {
    runtimeState.services.transcript.append({ eventId: randomUUID(), type: type as any, timestamp: performance.now(), sessionId: runtimeState.sessionId, causalChainId: randomUUID(), payload } as any);
  } catch  (__orbloopErr) { reportError("repl", __orbloopErr);  /* transcript must never break the loop */ }
}

// ===========================================================================
// Engine protocol (desktop client) — optional structured events over a sink.
// CLI behavior is byte-identical: the sink defaults to no-op and is only
// attached by src/engine.ts. Hooks sit at existing render points in queryLoop.
// ===========================================================================

/** Streaming events emitted by queryLoop at existing render points. */
export type EngineEvent =
  | { type: "text_delta"; delta: string }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_stop"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; toolCallId: string; fqn: string; name: string; success: boolean; output: string; error?: string }
  /** A file this session just wrote/edited/read — the desktop upserts it into the
   *  conversation's file index (chat chips + "files in this conversation"). */
  | { type: "file_written"; sessionId: string; path: string; name: string; size: number; mtimeMs: number; op: "write" | "edit" | "read" | "delete"; kind: "image" | "text" | "binary"; toolCallId?: string }
  | { type: "usage"; totalTokens: number; promptTokens?: number; completionTokens?: number; cacheHitTokens?: number; cacheMissTokens?: number; ctxUsage?: number; ctxWin?: number }
  /** Post-compression context-window occupancy (0..1) + window size — lets the
   *  desktop token ring drop immediately when a pre-call compression fires. */
  | { type: "context"; ctxUsage: number; ctxWin: number }
  /** Full todo snapshot after every plan_tasks / update_todo mutation. */
  | { type: "todo"; todos: import("./orchestration/task-tree.js").PlanItem[] }
  /** Full subtask snapshot after every delegate / poll / subtasks mutation. */
  | { type: "subtask"; subtasks: import("./orchestration/task-tree.js").SubtaskNode[] }
  /** A group peer message (in = surfaced from my inbox, out = sent by me).
   *  `kind` lets a group UI fold status/result into background activity instead
   *  of interleaving every member reply into the main timeline. */
  | { type: "peer_message"; direction: "in" | "out"; peerName: string; peerSessionId: string; text: string; kind?: InboxKind; isReply?: boolean; final?: boolean; noteId?: string }
  /** The lead's explicit end-of-round report (only the lead can emit it). */
  | { type: "group_report"; text: string }
  | { type: "notify"; message: string }
  | { type: "error"; message: string };

/** Attach a streaming event sink (used by the desktop engine child). null = CLI no-op. */
export function setEngineSink(sink: ((ev: EngineEvent) => void) | null): void {
  runtimeState.services.engineSink = sink;
}
function emitEngine(ev: EngineEvent): void {
  runtimeState.services.engineSink?.(ev);
}

/** Surface an engine-side failure to the desktop chat as an ⚠ system message
 *  (rendered small, borderless). CLI has no sink → no-op; stderr diagnostics
 *  already ran, so desktop behavior is the only thing this adds. Never throws. */
function errToChat(msg: string): void {
  try { emitEngine({ type: "error", message: msg }); } catch  (e){ /* never break */  reportError("repl", e); }
}

// ---- autonomy controller (runtime/autonomy.ts) ------------------------------
// Thin shims keep the exported seam signatures used by engine.ts/tests.
const autonomy = createAutonomyController({ state: runtimeState, engineMode: ENGINE_MODE, groups });
export function setAutonomyRunner(runner: AutonomyRunner | null): void { autonomy.setRunner(runner); }
export function setBackgroundBusy(b: boolean): void { autonomy.setBackgroundBusy(b); }
export function startAutonomyController(): void { autonomy.start(); }
// `orbloop:ask` loop-guard state (not autonomy) — stays in repl.
const recentAsks = new Map<string, number>(); // target+question → last ask time (loop guard)
const askBudget = createAskTurnBudget(); // per-turn ask count/target cap (reset at queryLoop start)

/** Decision returned by the permission delegate; mirrors the CLI y/a/A/n prompt. */
/** Attach a decision callback for dangerous-tool prompts (desktop engine child).
 *  Without a delegate, the existing "non-interactive stdin → deny" fallback applies. */
export function setPermissionDelegate(delegate: ((toolName: string, args: any, caution?: string, explicitOnly?: boolean, confirmAll?: boolean) => Promise<PermissionDecision>) | null): void {
  runtimeState.services.permissionDelegate = delegate;
}

// ---- ask_user: blocking "ask the user a question" seam ----
// Wired by src/engine.ts: a real callback emits an ask_request over the engine
// protocol and BLOCKS until the desktop answers. No delegate (plain CLI) → the
// patched tool returns a graceful "not available here" error and the model
// proceeds on its own. Calls are serialized so two ask_user calls in one turn
// surface one dialog at a time instead of interleaving dialogs.
export type AskUserQuestion = { id: string; question: string; options?: string[] };
export type AskUserAnswer = { id: string; answer: string; optionIndex?: number | null };
export type AskOutcome =
  | { status: "answered"; answers: AskUserAnswer[] }
  | { status: "cancelled"; reason: "user_cancel" | "timeout" };

const MAX_ASK_QUESTIONS = 4;
export function setAskUserDelegate(fn: ((questions: AskUserQuestion[], context?: string) => Promise<AskOutcome>) | null): void {
  runtimeState.services.askUserDelegate = fn;
}

/** Accept {questions:[...]}, a bare array, or a single question object → normalized
 *  list (ids auto-filled q1.., options default [], capped at 8). Throws with a
 *  Chinese usage message on empty / too-many / malformed input. */
function normalizeAskQuestions(input: unknown): AskUserQuestion[] {
  let raw: unknown = input;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const maybe = (raw as { questions?: unknown }).questions;
    if (maybe !== undefined) raw = maybe; // unwrap {questions:[...]} / {questions:{...}}
  }
  const arr = Array.isArray(raw) ? raw : [raw];
  if (arr.length === 0) throw new Error("ask_user 需要至少 1 个问题");
  if (arr.length > MAX_ASK_QUESTIONS) throw new Error(`ask_user 一次最多 ${MAX_ASK_QUESTIONS} 个问题`);
  const out: AskUserQuestion[] = [];
  for (let i = 0; i < arr.length; i++) {
    const qRaw = arr[i];
    if (!qRaw || typeof qRaw !== "object" || typeof (qRaw as any).question !== "string" || !(qRaw as any).question.trim()) {
      throw new Error(`ask_user 问题 #${i + 1} 缺少 question 文本`);
    }
    const options = Array.isArray((qRaw as any).options)
      ? ((qRaw as any).options as unknown[]).filter((o) => typeof o === "string" && o.trim()).map((o) => o as string).slice(0, 8)
      : [];
    out.push({
      id: typeof (qRaw as any).id === "string" && (qRaw as any).id.trim() ? (qRaw as any).id.trim() : `q${i + 1}`,
      question: (qRaw as any).question.trim(),
      options,
    });
  }
  return out;
}

/** Serialize ask_user delegate calls (concurrent asks → sequential dialogs). */
function askUserSerial(questions: AskUserQuestion[], context?: string): Promise<AskOutcome> {
  const run = runtimeState._askChain.then(() => runtimeState.services.askUserDelegate!(questions, context));
  runtimeState._askChain = run.then(() => {}, () => {});
  return run;
}

/** Sync this instance's cross-process blackboard entry (multi-open awareness). */
export function setInstanceState(state: string, currentTask?: string): void {
  runtimeState.services.blackboard?.sync({ state: state as any, currentTask: currentTask ?? "" } as any);
}

/** Re-derive group membership from group.yaml and push it to the blackboard.
 *  Used by the engine's `group_sync` so a member assigned AFTER boot (desktop
 *  spawn → addMember → groupSync) picks up Group Context + the cross-group gate
 *  without a restart. Returns the current membership (null = ungrouped). */
export function syncGroupContext(): groups.Membership | null {
  runtimeState.services.myGroupContext = groups.getMembershipBySessionId(runtimeState.sessionId);
  // Adopt the ROSTER name as this instance's blackboard identity — the roster is
  // the single source of truth for grouped agents. Without this, a member whose
  // launch-time instance name drifted from its roster entry would be listed under
  // the wrong name in other agents' orbloop:instances / /instances view while
  // Group Context calls it by its roster name.
  const patch: Record<string, unknown> = { groupId: runtimeState.services.myGroupContext?.groupId, role: runtimeState.services.myGroupContext?.role };
  if (runtimeState.services.myGroupContext) patch.name = runtimeState.services.myGroupContext.name;
  runtimeState.services.blackboard?.sync(patch as any);
  return runtimeState.services.myGroupContext;
}

/** Current cross-group policy for THIS instance (base-config toggles, default
 *  open). Read defensively — a corrupt/missing group must not break callers.
 *  The orbloop:instances tool uses this so the group-visibility gate that the
 *  old injected "Active Instances" list enforced still holds now that the roster
 *  is fetched on demand. */
function currentGroupPolicy(): { allowViewOthers: boolean; allowMessageOthers: boolean } {
  try {
    if (runtimeState.services.myGroupContext) {
      const g0 = groups.getGroup(runtimeState.services.myGroupContext.groupId);
      if (g0) return groups.groupPolicy(g0);
    }
  } catch  (e){ /* keep open defaults */  reportError("repl", e); }
  return { allowViewOthers: true, allowMessageOthers: true };
}

// ---- meta/usage persistence wrappers (implementation: session/persist.ts) ----
function stampOwnerMeta(): void { persistStampOwnerMeta(runtimeState); }
function loadPersistentRole(): void { loadPersistentRoleFrom(runtimeState); }
function stampRoleMeta(): void { persistStampRoleMeta(runtimeState); }
function loadPersistentUsage(): void { loadPersistentUsageFrom(runtimeState); }
function persistUsageMeta(): void { persistUsageMetaToDisk(runtimeState); }

// Session lifecycle control lives in session/control.ts; callbacks are injected.
const sessionControl = createSessionControl({
  state: runtimeState, telemetry, logEvent, write: ln,
  saveSessionState: () => saveSessionState(),
  syncSubtasks, syncGroupContext, stampOwnerMeta,
});
function setInstanceName(name: string): void { sessionControl.setInstanceName(name); }
function writeCurrentMetrics(stateOverride?: string): void { sessionControl.writeCurrentMetrics(stateOverride); }
function sessionGcTick(reason: string): void { sessionControl.sessionGcTick(reason); }

export async function finalizeQuery(input: string, loopResult: string): Promise<void> { return sessionControl.finalizeQuery(input, loopResult); }

// ---- State ----
 // this instance's display name (ORBLOOP_INSTANCE_NAME; runtime-renameable)
/** The coordinator model's REAL context window (tokens) — resolved from config at
 *  boot (`modelOverrides[…].contextWindow` / `model.contextWindow`). The token
 *  ring and the pre-call auto-compaction gate divide by this, NOT by maxTokens×2.
 *  0 = not yet resolved (unit-test seam) → fall back to the legacy basis. */
export function effectiveCoordCtxWin(): number {
  return effectiveCoordCtxWinFor(runtimeState);
}
/** Mirror the shared cross-session daily bucket into this session's cost state
 *  (enforcement + dashboard); failure keeps the last known in-memory total. */
function syncDailyCost(costState: { dayKey: string; dayUsd: number }, maxDailyUsd: number): void {
  try {
    const daily = readDailyCostRecovering(Date.now(), { maxDailyUsd, seedUsd: costState.dayUsd });
    if (daily.recoveredFromCorrupt) {
      reportError("repl", new Error(`daily cost store was corrupt; recovered from ${daily.recoverySource ?? "seed"} (maxDailyUsd=${maxDailyUsd || "disabled"}${daily.quarantinePath ? `, quarantined to ${daily.quarantinePath}` : ""})`), {
        scope: "daily-cost", recoverySource: daily.recoverySource, maxDailyUsd,
      });
    }
    if (costState.dayKey !== daily.dayKey) {
      costState.dayKey = daily.dayKey;
      costState.dayUsd = daily.dayUsd;
    } else {
      costState.dayUsd = Math.max(costState.dayUsd, daily.dayUsd);
    }
  } catch (e) { reportError("repl", e); /* keep current in-memory daily total */ }
}
/** Model-call lifecycle registers/clears the REASON-phase Ctrl+C hook via this seam. */
function setAbortCurrentHook(fn: (()=>void)|null): void { runtimeState.abortCurrent = fn; }
 // Tool abort (separate from LLM abort)
/** Tool-batch lifecycle registers/clears the ACT-phase Ctrl+C hook via this seam. */
function setToolAbortGlobalHook(fn: (()=>void)|null): void { runtimeState.toolAbortGlobal = fn; }
/** Compression layers that fired on the most recent pre-call gate — surfaced
 *  through the test seam so online wiring (L1-L5) can be asserted. */
/** Test-only kill switch for both compression paths; production default stays on. */
/** Consecutive identical tool+args calls after which the loop hard-stops. */
const REPEATED_TOOL_CALL_LIMIT = 5;
 // Cached project index for system prompt
 // git integration (lazy init)
 // HTTP observability server (/debug)
 // cross-instance status (multi-open awareness)
 // cross-instance messaging
/** This instance's agent-group membership (coordination/groups.ts), null = ungrouped. */
// Newly wired modules
/** JIT tokens issued per granted tool (keyed by fqn, or "*" for allow-all). */
const jitTokenByTool = new Map<string, import("./security/jit-permissions.js").JitToken>();
 // recipes.autoLearn — set from config in main()
 // recipes.sessionAutoLearn — set from config in main()
 // guard: session-end summary must not run twice

// ---- Agent Visualization ----
function agentLifecycle(icon:string, agentId:string, agentType:string, detail:string):void{
  const badge=agentBadge(agentId,agentType);
  ln(`  ${icon} ${badge} ${A.D}${detail}${A.R}`);
}
function renderAgentPanel():string{ return renderAgentPanelFor(runtimeState.activeAgentList, Date.now()); }

// ---- Write Safety ----
// Claude Code style: allow writes anywhere in the project, block only system paths.
// See SAFE_GUARD in main() for the actual guard logic patched into write/mkdir tools.

// ---- Permission System ----
/** From config.permissions.defaultMode / ORBLOOP_PERMISSION_MODE. */

/** Issue a signed JIT token for a granted tool (mirrors the CLI prompt's grant). */
// Permission prompt / delegate resolution lives in security/permission-ask.ts.
// jitTokenByTool (JIT enforcement) is retained here and injected into the asker.
const permissionAsker = createPermissionAsker({ state: runtimeState, jitTokens: jitTokenByTool, write: ln });
const askPermission = permissionAsker.ask;
const askPermissionLocked = permissionAsker.askLocked;
const askExplicitLocked = permissionAsker.askExplicitLocked;

// ---- Parallel Tool Execution (P1-A) ----
const MAX_CONCURRENT_TOOLS = 6;

function resolveToolFqn(name: string): string {
  name = resolveToolAlias(name, runtimeState.services.config?.toolAliases);
  if (runtimeState.services.toolRegistry.resolve(name)) return name;
  const alt = name.replace(/:/g, "_");
  if (runtimeState.services.toolRegistry.resolve(alt)) return alt;
  const fuzzy = runtimeState.services.toolRegistry.listAll().find(t => t.fqn.replace(/:/g, "_") === alt);
  return fuzzy ? fuzzy.fqn : name;
}

// ---- Background worker tool shapes (P1-B) ----
// Workers get the read-only toolset by default; coordination/session tools are excluded.
const WORKER_EXCLUDED_TOOLS = new Set([
  "orbloop:delegate", "orbloop:subtasks", "orbloop:poll", "orbloop:run_recipe",
  // Background delegated workers bypass the main-loop permission pre-pass, so they
  // must not be able to message other instances at all (cross-group or otherwise),
  // and must never block on a question aimed at the user.
  "orbloop:ask", "orbloop:send_message", "orbloop:ask_user",
  // finish_task is a coordinator control tool, not a worker capability.
  "orbloop:finish_task",
]);
function workerToolDefs(): any[] {
  return (runtimeState.services.toolRegistry?.listAll() ?? [])
    .filter(t => t.fqn.startsWith("orbloop:") && !t.dangerous && !WORKER_EXCLUDED_TOOLS.has(t.fqn))
    .map(t => {
      const props: Record<string, any> = {};
      for (const pr of t.parameters) props[pr.name] = { type: pr.type === "number" ? "number" : pr.type === "boolean" ? "boolean" : "string", description: pr.description };
      return { name: t.fqn.replace(/:/g, "_"), description: t.description, parameters: { type: "object", properties: props, required: t.parameters.filter(p => p.required).map(p => p.name) } };
    });
}

function workerSystemPrompt(task: string): string {
  return `You are an independent sub-agent of OrbLoop. Complete this task autonomously and return a concise summary.
Environment: cwd=${process.cwd()} | platform=${process.platform}.
TASK:
${task}

RULES:
- Do NOT ask the user anything.
- Use only the tools listed, with their exact schema names. Default tools are read-only.
- NEVER write outside the workspace — if that's required, say so in your summary instead.
- ${TRUST_DATA_RULE}
- When finished, reply with a concise summary of what you did and found (under 500 words).`;
}

// ---- Recipe delegation (P1-C): real onDelegate — runs each step as an isolated
// background worker via the SubtaskRegistry, polling until it finishes. ----
async function realOnDelegate(
  agentId: string,
  task: string,
  tools: string[],
  _budget?: any,
): Promise<{ summary: string; confidence: string; success: boolean; tokensUsed?: number }> {
  if (!runtimeState.services.subtaskRegistry) return { summary: "Delegation unavailable (subtasks not initialized).", confidence: "low", success: false };
  const wrapped = `[Recipe step agent: ${agentId}]\n\n${task}`;
  const ticket = runtimeState.services.subtaskRegistry.spawn(wrapped, tools);
  if (!ticket) return { summary: "Delegation rejected (worker concurrency cap reached).", confidence: "low", success: false };
  let state = runtimeState.services.subtaskRegistry.poll(ticket);
  while (state && state.status === "running") {
    await new Promise((r) => setTimeout(r, 400));
    state = runtimeState.services.subtaskRegistry.poll(ticket);
  }
  if (!state) return { summary: "(worker lost)", confidence: "low", success: false };
  if (state.status === "failed") return { summary: state.error || "step failed", confidence: "low", success: false, tokensUsed: state.tokensUsed };
  return { summary: state.result || "", confidence: state.tokensUsed > 400 ? "high" : "medium", success: true, tokensUsed: state.tokensUsed };
}

/** Synchronous sleep — used by git retry backoff (execSync is sync, so consistent). */
function syncSleepMs(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch  (e){ /* ignore */  reportError("repl", e); }
}

/** Run a git command, retrying transient index.lock contention between instances. */
function gitExecRetry(cmd: string, tries = 5): string {
  for (let i = 0; i < tries; i++) {
    try {
      return execSync(cmd, { encoding: "utf-8", timeout: 10000, shell: true as any, env: scrubProxyEnv() });
    } catch (e: any) {
      const msg = String(e?.stderr || e?.message || "");
      if (msg.includes("index.lock") || msg.includes("Unable to create")) {
        syncSleepMs(250 * (i + 1));
        continue;
      }
      throw e;
    }
  }
  throw new Error("git lock retry exhausted");
}

/** Publish current running subtasks to the blackboard. Never throws. */
function syncSubtasks(): void {
  try {
    const running = runtimeState.services.subtaskRegistry?.listRunning() ?? [];
    runtimeState.services.blackboard?.sync({ activeSubtasks: running.map((s: any) => ({ ticketId: s.ticketId, task: String(s.task || "").slice(0, 80) })) });
  } catch  (e){ /* best-effort */  reportError("repl", e); }
}

// Box rendering — wrappers around pure renderers (tui/render.ts)
function printInBox(fqn: string, args: unknown): void {
  for (const line of renderToolInBox(fqn, args)) ln(line);
  // A box is its own block: system output after it owes a blank line. The box
  // lines themselves are untouched (copyable as-is).
  noteScreenBlock("box");
}
function printOutBox(fqn: string, r: { success?: boolean; output?: string; error?: string }): void {
  for (const line of renderToolOutBox(fqn, r)) ln(line);
  noteScreenBlock("box");
}

// ---- Todo System ----
type TodoItem={id:number; content:string; status:"pending"|"in_progress"|"completed"|"cancelled"};
/** The current task's goal — pinned into the prompt and never compressed away. */
/** Session that owns `activeGoal`; a session switch must not inherit a goal. */
/** The history row carrying `activeGoal` (kept by trimHistory's `pin`). */
/** SHA-256 prefix of the last assembled system prompt (cache-stability probe). */
function renderTodos():string{ return renderTodoPanel(runtimeState.todoList); }

// ---- Status Bar ----
function status(state:string):void{
  if (state === "idle" || state === "reasoning") runtimeState.services.blackboard?.sync({ state: state as any });
  if (state !== "idle") return;
  // The update notice rides here, on a line drawn at idle — never in the
  // middle of a prompt or a running turn.
  ln(renderStatusBar(runtimeState.ctxUsage, undefined, runtimeState.updateNotice ?? undefined));
}

// ---- Ephemeral conversation memory (session-level, survives across queries) ----

// ---- stdin EOF (Ctrl+D / piped input exhausted) → graceful exit ----
// Quits through the same path as /exit once no turn is running; see
// src/cli/stdin-eof.ts. Wired to readline's "close" event in runRepl().
const eofGuard = createEofExitGuard(() => saveSessionAndExit());

// ---- Query Mutex: serialize queryLoop calls from REPL and WeChat ----
 // true while any query (REPL or WeChat) is running or queued
type EnqueueQueryResult =
  | { status: "parked" }
  | { status: "completed"; text: string };

function enqueueQuery(input: string, source: "user" | "autonomous" = "user"): Promise<EnqueueQueryResult> {
  // Issue #3: a user message that arrives while a turn is running must reach
  // the model BEFORE its next call, not after the whole turn ends.
  // Parking it here keeps the queueing behaviour for autonomous turns.
  if (source === "user" && runtimeState.mainQueryActive && parkUserInterrupt(runtimeState.services.userInterrupt, input)) {
    // The caller must not treat this as a finished turn: no save, status=idle
    // or prompt may happen while the active turn is still running.
    return Promise.resolve({ status: "parked" });
  }
  const prev = runtimeState._queryQueue;
  let resolve!: (v: EnqueueQueryResult) => void;
  const next = new Promise<EnqueueQueryResult>(r => { resolve = r; });
  runtimeState._queryQueue = next;
  eofGuard.beginTurn();
  prev.then(async () => {
    runtimeState.mainQueryActive = true;
    const outputs: string[] = [];
    let nextInput: string | null = input;
    let nextSource: "user" | "autonomous" = source;
    let failure: string | null = null;
    try {
      while (nextInput !== null) {
        // Each iteration is its OWN queryLoop call, so every continued round
        // gets a complete fresh budget: the step counter, `turnStartedAt` and
        // `turnTokensSpent` are locals of queryLoop, not accumulated across the
        // rounds stitched together here. One `enqueueQuery` can therefore burn
        // several full budgets — deliberate, because each late message is a new
        // user instruction, and it is bounded by how often the user types.
        outputs.push(await queryLoop(nextInput, { source: nextSource }));
        if (runtimeState.isExiting) break;
        // Ctrl+C (or a desktop stop) ended that turn on purpose, so it must also
        // end the continuation: queryLoop clears globalLoopAborted on entry, so
        // resuming here would quietly undo the stop the user just asked for.
        // Everything still parked belongs to the killed turn → drop it, once,
        // out loud. Trade-off: a message typed a split second before Ctrl+C is
        // lost instead of being run — re-sending costs one keystroke, whereas a
        // turn that restarts itself after "stop" is the bug being fixed here.
        if (runtimeState.globalLoopAborted) {
          const dropped = drainUserInterrupt(runtimeState.services.userInterrupt);
          if (dropped.length > 0) {
            const droppedNotice = userInterruptDroppedNotices(dropped.map((p) => p.text));
            ln(systemLine(droppedNotice, "warn"));
            errToChat(droppedNotice);
          }
          break;
        }
        // A message can arrive while the final answer is streaming, after the
        // last model call has already started. It is too late for the current
        // turn, but it must not be lost: run everything still parked, in
        // arrival order, as the next user turn before finishing this enqueue.
        const late = drainUserInterrupt(runtimeState.services.userInterrupt);
        if (late.length === 0) break;
        const lateTexts = late.map((p) => p.text);
        // Say it out loud: otherwise pressing Enter during the previous answer
        // produced no output at all until the next round started. Same text on
        // both surfaces (#93/#97): the terminal line and the desktop chat.
        const continuedNotice = lateTexts.length === 1
          ? userInterruptContinuedNotice(lateTexts[0])
          : userInterruptContinuedNotices(lateTexts);
        ln(systemLine(continuedNotice, "warn"));
        errToChat(continuedNotice);
        nextInput = lateTexts.join("\n");
        // Only user messages are parked, so a follow-up for late input is a
        // user turn even if the turn they arrived during was autonomous.
        nextSource = "user";
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      runtimeState.mainQueryActive = false;
      eofGuard.endTurn();
    }
    resolve({ status: "completed", text: failure ?? outputs.filter(Boolean).join("\n") });
  }).catch((e) => {
    // `prev` is always resolved by enqueueQuery; defensive only.
    runtimeState.mainQueryActive = false;
    resolve({ status: "completed", text: e instanceof Error ? e.message : String(e) });
  });
  return next;
}

// ---- The REPL's per-line user turn -----------------------------------------
// Everything that closes a turn runs through `turnClose`, because the parked
// branch below must do NONE of it: saving, the idle status bar and the prompt
// belong to the turn that still owns the input (pinned by
// tests2/user-interrupt.test.ts). Production wiring is the real three calls.
interface TurnClose {
  save(): void;
  status(state: string): void;
  prompt(): void;
}
const defaultTurnClose: TurnClose = {
  save: () => saveSessionState(),
  status: (state) => status(state),
  prompt: () => { if (!eofGuard.eofSeen()) runtimeState.services._mainRl?.prompt(); },
};
let turnClose: TurnClose = defaultTurnClose;

/** Drop whatever the user had half-typed: the turn (or the parked branch) is
 *  done with the line it came from. No readline in tests → no-op. */
function resetDraftLine(): void {
  const rl = runtimeState.services._mainRl as any;
  if (!rl) return;
  rl.line = ""; rl.cursor = 0;
}

/**
 * Does this directory clearly say it is not a git repository?
 *
 * Only this answer is swallowed. Anything else (git not on PATH, dubious
 * ownership, the 3s timeout, a corrupt .git) may well mean a real repository
 * whose commits just stopped, so it is reported once instead of vanishing — a
 * stripped PATH is exactly what GitIntegration's shell-harness exists for
 * (src/project/git.ts), and silence there would hide the same failure.
 */
function notARepoFailure(err: unknown): boolean {
  const said = String((err as { stderr?: unknown } | null)?.stderr ?? "");
  return /not a git repository|not a git work tree/i.test(said);
}

/**
 * Is the working directory inside a git work tree?
 *
 * Asked BEFORE any auto-commit command runs: a directory that is not a
 * repository is the normal shape of a trial run (orbloop started in a scratch
 * folder), not a failure, so that answer reports nothing. git's stderr is piped
 * into the thrown error instead of the console — otherwise "fatal: not a git
 * repository" would reach the terminal on its own.
 */
function inGitWorkTree(): boolean {
  try {
    return execSync("git rev-parse --is-inside-work-tree", { encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"], env: scrubProxyEnv() }).trim() === "true";
  } catch (e) {
    // A plain non-repo directory: nothing to commit, nothing to say.
    if (!notARepoFailure(e)) reportError("repl", e); // probe failed for another reason — say it once
    return false;
  }
}

/**
 * Track turn progress in git: commit the working tree with a one-line summary.
 *
 * The repo is checked first and a non-repo directory is skipped in silence.
 * The old code ran `git add -A` in any directory and reported the failure
 * afterwards, so a trial folder got a `[orbloop:error] repl: Command failed:
 * git add -A` line after every turn (right below `Saved`) — #113. Real failures
 * inside a real repository still surface: they are rare and actionable.
 */
function autoCommitTurnProgress(input: string): void {
  if (!inGitWorkTree()) return;
  try {
    const nullDev = process.platform === "win32" ? "2>nul" : "2>/dev/null";
    const status = execSync(`git status --porcelain ${nullDev}`, { encoding: "utf-8", timeout: 5000, shell: true as any, env: scrubProxyEnv() }).trim();
    if (!status) return; // clean tree — nothing to record
    const summary = input.slice(0, 60).replace(/"/g, "'");
    // add/commit retry on index.lock — two instances committing in the same
    // instant otherwise silently drops one of the commits.
    gitExecRetry(`git add -A ${nullDev}`);
    // Capture staged diff for the commit report (commit would clear it)
    let statText = "", diffText = "";
    try {
      statText = execSync(`git diff --cached --stat ${nullDev}`, { encoding: "utf-8", timeout: 5000, shell: true as any, env: scrubProxyEnv() }).trim();
      diffText = execSync(`git diff --cached ${nullDev}`, { encoding: "utf-8", timeout: 5000, shell: true as any, env: scrubProxyEnv() }).trim();
    } catch  (e){ /* empty diff */  reportError("repl", e); }
    gitExecRetry(`git commit -m "[orbloop] ${summary}" ${nullDev}`);
    ln(systemLine(`git: committed [orbloop] ${summary}`, "success"));
    // Change report: file list + colored +/- sample lines
    const statLines = statText.split("\n").filter(l => /^\S.*\|\s+\d+/.test(l));
    for (const sl of statLines.slice(0, 6)) {
      const f = sl.split("|")[0]?.trim() || sl;
      const n = sl.match(/\|\s+(\d+)/)?.[1] || "";
      ln(`  ${A.D}· ${f}${A.R} ${A.w}${n}${A.R}`);
    }
    const diffLines = diffText.split("\n");
    const colored: string[] = [];
    for (const l of diffLines) {
      if (l.startsWith("+") && !l.startsWith("+++")) colored.push(`    ${A.g}+ ${l.slice(1).slice(0, 90)}${A.R}`);
      else if (l.startsWith("-") && !l.startsWith("---")) colored.push(`    ${A.r}- ${l.slice(1).slice(0, 90)}${A.R}`);
      if (colored.length >= 10) break;
    }
    for (const cl of colored) ln(cl);
    const totalChanged = diffLines.filter(l => l.startsWith("+") && !l.startsWith("+++") || l.startsWith("-") && !l.startsWith("---")).length;
    if (totalChanged > colored.length) ln(`  ${A.D}… ${totalChanged - colored.length} more changed lines${A.R}`);
  } catch  (e){ /* a real repo failure: worth one line */  reportError("repl", e); }
}

/**
 * One accepted (non-slash) user line → one user turn.
 *
 * Module-level rather than inline in runRepl so the parked branch is reachable
 * from tests: a message that arrives while another turn is running is parked
 * and returns WITHOUT closing the turn.
 */
async function runUserTurn(input: string): Promise<void> {
  runtimeState.services.promptHistory.add(input, runtimeState.sessionId);
  // Auto-title: first user input becomes session title
  if (runtimeState.userInputs.length === 0) {
    try {
      const metaPath = dataPath("sessions", runtimeState.sessionId, "meta.json");
      if (fexists(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
        meta.title = input.slice(0, 80);
        writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf-8");
      }
    } catch  (e){ reportError("repl", e); }
  }
  runtimeState.userInputs.push(input);
  // queryLoop owns conversationHistory now: it appends this input exactly
  // once at the end of the turn. Pre-pushing here made the CLI send the
  // current message twice and store it twice.

  status("reasoning");
  runtimeState.services.blackboard?.sync({ state: "reasoning", currentTask: input.slice(0, 120) });
  const outcome = await enqueueQuery(input);
  if (outcome.status === "parked") {
    // The active turn owns this input now. Its completion path will do the
    // save/status/prompt work; doing it here would mark the session idle and
    // show a prompt while that turn is still running.
    resetDraftLine();
    return;
  }
  const loopResult = outcome.text;
  resetDraftLine();
  // Auto-extract memories only after substantial tasks (not casual chat)
  if (loopResult && loopResult.length > 100) {
    runtimeState.services.memoryExtractor?.extract({taskDescription:input,userInput:input,workerResult:loopResult,agentId:"coordinator",sessionId: runtimeState.sessionId});
    runtimeState.services.memoryStorage?.flushToDisk();
    autoCommitTurnProgress(input);
  }
  turnClose.save(); // Auto-save after each completed task
  // Keep a durable record of what we just did — others answer "对方刚才干了什么" from this.
  runtimeState.services.blackboard?.sync({ state: "idle", currentTask: "", lastTask: input.slice(0, 120), lastResult: String(loopResult ?? "").slice(0, 300) });
  syncSubtasks();
  turnClose.status("idle");
  turnClose.prompt();
}

// Sanitize messages: fix orphaned tool messages and incomplete tool_calls
// (shared with transcript resume via session/message-sanitize.ts).
function sanitizeConversationHistory(){runtimeState.conversationHistory.splice(0,runtimeState.conversationHistory.length,...sanitizeMessages(runtimeState.conversationHistory));}

// Helper: ensure no user message follows an assistant with unresolved tool_calls
function safePushUserMsg(messages:any[], content:string){
  const last = messages[messages.length-1];
  if(last?.role==="assistant" && last.toolCalls?.length>0){
    // Strip tool_calls — results won't come, so prevent 400 error
    messages[messages.length-1] = {role:"assistant",content:last.content||" "};
  }
  messages.push({role:"user",content});
}

// ---- queryLoop: ReAct Engine (no step cap, intelligent termination) ----
/** Append the token-budget breakdown to a stop notice (#94: a stop has to say
 *  why it fired). Only token stops get it — `(312450/300000)` alone could not
 *  tell the user whether the number was context or output, and it looked like a
 *  bug while the counter re-billed the whole prompt every call. Step / wall-clock
 *  / cost stops already explain themselves in their own reason. */
function withTokenBudgetNote(notice: string, reason: string, p: { spent: number; maxTokens: number; calls: number; lastPromptTokens: number }): string {
  if (!reason.startsWith("token budget exceeded")) return notice;
  return notice + tokenBudgetNote({ spent: p.spent, max: p.maxTokens, calls: p.calls, lastPromptTokens: p.lastPromptTokens });
}

async function queryLoop(input: string, opts?: { source?: "user" | "autonomous" }): Promise<string>{
  const isAutonomous = opts?.source === "autonomous";
  // A user turn starts a new round: stale auto-receipt peers/finalize state must
  // not leak into it. Autonomous turns keep the peers that woke them.
  if (!isAutonomous) { runtimeState.pendingWakePeers = []; runtimeState.pendingGroupFinalize = false; }
  // Per-turn ask budget: reset for every turn (user or autonomous).
  resetAskTurnBudget(askBudget);
  let autonomousTokens = 0;
  // Issue #2: age the "stuck fingerprint" memory once per turn. A fingerprint
  // from an older turn stops being treated as the call to block, so an old
  // memory can never become a permanent tool block; the counter caps at 2.
  if (runtimeState.stuckToolFingerprint) runtimeState.stuckToolTurnsAgo = Math.min(2, runtimeState.stuckToolTurnsAgo + 1);
  const allTools=runtimeState.services.toolRegistry?.listAll()??[];
  // Autonomous turns expose ONLY the restricted read-only + messaging set — the
  // LLM cannot even see (let alone call) write/edit/bash/delegate tools.
  const mkTools=()=>{
    let tools=allTools.filter(t=>isHeadlessToolAllowed(t.fqn)&&(t.defaultVisibility!=="Coordinator"||t.source==="builtin"));
    if(isAutonomous) tools=tools.filter(t=>AUTONOMOUS_TOOL_FQNS.has(t.fqn));
    return convertTools(tools);
  };
  // Prompt/context preparation (Phase 2 extraction): pure-ish builder in
  // src/runtime/prompt.ts; side effects (inbox stamps, peer events, history
  // sanitization) and goal-anchor state are preserved.
  // Environment context: the live permission boundary, generated from the same
  // functions the guards use. It is its own history message (NOT part of the
  // system prompt — that is the cached prefix) and is replaced only when the
  // rendered facts change, so an unchanged boundary costs nothing per turn.
  const envContext = buildEnvironmentContext(runtimeState.permissionMode);
  const envIdx = runtimeState.conversationHistory.findIndex(
    (m) => m.role === "system" && typeof m.content === "string" && m.content.startsWith(ENVIRONMENT_CONTEXT_OPEN),
  );
  if (envIdx < 0) {
    runtimeState.conversationHistory.push({ role: "system", content: envContext.text });
  } else if (envContext.hash !== runtimeState.lastEnvironmentHash) {
    runtimeState.conversationHistory[envIdx] = { ...runtimeState.conversationHistory[envIdx], content: envContext.text };
  }
  runtimeState.lastEnvironmentHash = envContext.hash;
  // The recipe index is dynamic data (manifests are user/auto-written YAML), so
  // the model sees trigger + one-line description instead of guessing at a list.
  let recipeDefs: Array<{ trigger: string; description?: string }> = [];
  try {
    recipeDefs = (runtimeState.services.workflowRegistry?.listAll() ?? []).map((wf) => ({
      trigger: wf.definition.trigger,
      description: wf.definition.description,
    }));
  } catch (e) { reportError("repl", e); }
  const prepared = prepareTurnPrompt({
    input,
    isAutonomous,
    sessionId: runtimeState.sessionId,
    envRole: process.env["ORBLOOP_ROLE"] || "",
    persistentRole: runtimeState.persistentRole ?? "",
    config: runtimeState.services.config,
    activeGoal: runtimeState.activeGoal,
    activeGoalSession: runtimeState.activeGoalSession,
    goalRow: runtimeState.goalRow,
    todoList: runtimeState.todoList,
    conversationHistory: runtimeState.conversationHistory,
    askEnabled: runtimeState.services.askUserDelegate !== null,
    memoryStorage: runtimeState.services.memoryStorage,
    skillInstaller: runtimeState.services.skillInstaller,
    subtaskRegistry: runtimeState.services.subtaskRegistry,
    inbox: runtimeState.services.inbox,
    blackboard: runtimeState.services.blackboard,
    myGroupContext: runtimeState.services.myGroupContext,
    groups,
    groupPolicy: currentGroupPolicy(),
    autonomousToolNames: AUTONOMOUS_TOOL_NAMES,
    dynamicBudgetChars: DYNAMIC_PROMPT_BUDGET_CHARS,
    recipeDefs,
    wasResumed: runtimeState.resumeNoticePending,
    readOnly: isReadOnlyToolsetLocked(),
    emitEngine: (ev) => emitEngine(ev as EngineEvent),
  });
  runtimeState.activeGoal = prepared.activeGoal;
  runtimeState.activeGoalSession = prepared.activeGoalSession;
  runtimeState.goalRow = prepared.goalRow;
  const { inputMsg, messages, systemPrompt, dynamicBlock, prefixHash, turnStartIdx } = prepared;
  runtimeState.lastPrefixHash = prefixHash;
  // The resume note is a one-shot orientation for the first turn after restore.
  runtimeState.resumeNoticePending = false;
  logEvent("PREFIX_HASH", { hash: prefixHash, length: prepared.prefixLength, dynamicLength: prepared.dynamicLength });
  logEvent("USER_INPUT", { text: input, raw: input });
  let finalText="",stepNum=0;
  // Solid mark in front of a reply, the counterpart of the hollow `◇ You >`
  // prompt line. Resolved once per turn from the console's glyph tier; empty in
  // engine mode, where stdout is the JSONL protocol and the desktop draws its
  // own bubbles. See src/tui/answer-mark.ts.
  const replyMark = answerMark({ engineMode: ENGINE_MODE });
  // The prompt line the user just typed is the block above this turn.
  noteScreenBlock("user");
  // `steps` alone reads as an unexplained number (issue #58: "steps 19" next to
  // 17 model replies). These make the stop notice self-explanatory.
  let llmCalls = 0; // model replies this turn
  let toolCallCount = 0; // individual tool invocations that actually ran
  // Issue #99: a turn may spend every step on tools and never say a word. These
  // track that from the OUTPUT side only — nothing here changes #57's gate.
  let silentSteps = 0; // consecutive model replies with no body text
  const silentStepEvery = silentStepThreshold(); // ORBLOOP_SILENT_STEP_NOTICE, 0 = off
  let lastToolResult: LastToolResult | null = null; // last ACT result (close-out line)
  let turnExit: TurnExitKind = "completed"; // why the loop stopped (close-out line)
  let turnLimitStop: string | null = null; // the hard-limit reason, when that is why
  let consecutiveEmptyTurns = 0; // Loop escape detection (issue #57)
  // Output cap for the NEXT call only; set by the empty-completion recovery.
  // Deliberately turn-local: writing runtimeState.coordMaxTok here would leak a
  // degraded cap across turns and clobber a /model change made mid-turn.
  let maxTokensOverride: number | null = null;
  let cleanExit = false; // P2: only learn from clean task completions
  let continuationNudges = 0; // bounded "you still have pending work" pushes
  const turn = createTurnState(); // finish_task + auto-verify control state

  const ap=renderAgentPanel();if(ap)ln(ap);
  const hasActive=runtimeState.todoList.some(t=>t.status!=="completed");
  if(hasActive){const td=renderTodos();if(td)ln(td);}

  // ---- Enhanced Recovery System ----
  const recentToolFingerprints: string[] = [];
  // Has this turn executed a tool batch yet? Deliberately NOT derived from
  // recentToolFingerprints: a mid-turn user message clears that array (#103/#109)
  // so the model can answer from a clean slate, and `length === 0` would then be
  // true again in the SAME turn — which would re-arm the cross-turn interception
  // below for an action that is no longer this turn's first one.
  let actRanThisTurn = false;
  // Two ledgers (D1 of #89): same-request retries and shape recoveries
  // (413 compress / 400 switch) are counted and reported separately.
  let sameRequestRetries = 0;
  let shapeRecoveries = 0;
  let failedStrategies: string[] = []; // Failure memory for this turn
  let turnCheckpoint: any[] = []; // Checkpoint before each step for rollback
  let lastToolErrors: string[] = []; // Track errors for root cause analysis
  const turnLimits = getTurnLimits();
  const turnStartedAt = Date.now();
  // Issue #1: the old counter did `turnTokensSpent += usage.totalTokens`, i.e.
  // it re-billed the whole 65k prompt on every call. Charge what the turn
  // ADDED instead — the re-sent prefix is already paid for.
  const turnBudget = createTurnBudgetState();
  let turnTokensSpent = 0;
  const costLimits = getCostLimits(runtimeState.services.config?.cost);
  const costState = rollCostDay(runtimeState.persistentUsage.cost);
  syncDailyCost(costState, costLimits.maxDailyUsd);
  let turnCostUsd = 0;

  runtimeState.globalLoopAborted = false;
  while(true){
    if(runtimeState.globalLoopAborted){ln(systemLine("Loop aborted by user", "warn"));turnExit = "interrupted";break;}
    // Issue #3: the user typed something while this turn was running.
    // Surface it BEFORE the next model call: the model must answer the user
    // first instead of replaying its last tool call.
    if (hasUserInterrupt(runtimeState.services.userInterrupt)) {
      const pending = drainUserInterrupt(runtimeState.services.userInterrupt);
      if (pending.length > 0) {
        const texts = pending.map((p) => p.text);
        for (const p of pending) {
          logEvent("USER_INTERRUPT", { text: p.text.slice(0, 500), step: stepNum, llmCalls, batchSize: pending.length });
        }
        // Every parked message reaches the model, in arrival order. One
        // combined notice gives the user the same order (and says which one
        // is the latest instruction).
        const notice = texts.length === 1 ? userInterruptNotice(texts[0]) : userInterruptNotices(texts);
        ln(systemLine(notice, "warn"));
        errToChat(notice);
        safePushUserMsg(messages, texts.length === 1 ? userInterruptPrompt(texts[0]) : userInterruptPrompts(texts));
        // Let the model answer the user from a clean slate, not from a tool
        // call that is about to be replayed.
        recentToolFingerprints.length = 0;
      }
    }
    // Hard turn bounds: unlike the soft empty/repeat/recovery detectors below,
    // these cannot be dodged by changing tools/arguments every step.
    syncDailyCost(costState, costLimits.maxDailyUsd); // another engine may have spent since our last check
    const preLimit = turnLimitReason(turnLimits, { steps: stepNum, elapsedMs: Date.now() - turnStartedAt, tokens: turnTokensSpent }) || costLimitReason(costLimits, costState, turnCostUsd);
    if (preLimit) {
      // stepNum is still the count of finished steps here: this step never ran.
      const stopReason = turnStopReason(preLimit, stepNum, turnLimits.maxSteps);
      // One composed notice, two surfaces: the terminal and the desktop chat.
      // Printing only the bare reason here made the step counter / phase note /
      // counts invisible wherever errToChat is a no-op (the CLI: no engine sink).
      const stopNotice = withTokenBudgetNote(
        turnStopNotice({ reason: preLimit, steps: stepNum, maxSteps: turnLimits.maxSteps, phase: "pre", llmCalls, toolCalls: toolCallCount }),
        preLimit,
        { spent: turnTokensSpent, maxTokens: turnLimits.maxTokens, calls: turnBudget.calls, lastPromptTokens: turnBudget.lastPromptTokens },
      );
      ln(systemLine(stopNotice, "error"));
      logEvent("TURN_LIMIT_EXCEEDED", { reason: stopReason, steps: stepNum, llmCalls, toolCalls: toolCallCount, pendingToolCalls: 0, elapsedMs: Date.now() - turnStartedAt, tokens: turnTokensSpent, costUsd: turnCostUsd, phase: "pre" });
      errToChat(stopNotice);
      turnExit = "limit"; turnLimitStop = preLimit;
      break;
    }
    stepNum++;
    // Empty replies are handled where they are detected (see the exit gate
    // below), not here: recovery has to change the request shape on the FIRST
    // empty reply, and one counter now both budgets recoveries and interrupts.
    // Repetitive pattern detection → hard stop. This used to be gated on
    // the retry counter, but a productive turn reset that counter to 0 (L1365),
    // so the same tool+args could repeat forever. Consecutive identical calls
    // are now counted independently and terminate the turn.
    const lastFp = recentToolFingerprints.filter(Boolean).slice(-1)[0] || "";
    let sameFp = 0;
    for (let i = recentToolFingerprints.length - 1; i >= 0 && lastFp && recentToolFingerprints[i] === lastFp; i--) sameFp++;
    if (lastFp && sameFp >= REPEATED_TOOL_CALL_LIMIT) {
      logEvent("AGENT_STUCK", { agentId: "coordinator", reason: "repetitive_hard_stop", turnCount: sameFp, detail: slicePairSafe(lastFp, 0, 80) });
      // Issue #95: detector is turn-local; remember the fingerprint across turns
      // and tell the model in-context why the repeat cannot help.
      const repeatedInPreviousTurn = runtimeState.stuckToolFingerprint === lastFp;
      runtimeState.stuckToolFingerprint = lastFp;
      runtimeState.stuckToolTurnsAgo = 0;
      logEvent("REPETITIVE_RECOVERY", { fingerprint: slicePairSafe(lastFp, 0, 120), repeatCount: sameFp, repeatedInPreviousTurn });
      safePushUserMsg(messages, repetitiveRecoveryPrompt({ fingerprint: lastFp, repeatCount: sameFp, repeatedInPreviousTurn }));
      // One composed notice, two surfaces — same rule as the turn-limit stops
      // above. The short English line printed here while the Chinese
      // explanation went only to errToChat(), which is a no-op in the CLI.
      const stopNotice = repetitiveStopNotice({ repeatCount: sameFp, fingerprint: lastFp, repeatLimit: REPEATED_TOOL_CALL_LIMIT, repeatedInPreviousTurn });
      ln(systemLine(stopNotice, "error"));
      errToChat(stopNotice);
      turnExit = "loop_detected";
      break;
    }
    // Smart compaction: truncate old tool outputs when context is tight
    if(runtimeState.compressionEnabled && runtimeState.ctxUsage>0.8){
      ln(`  ${A.dim}compacting (${Math.floor(runtimeState.ctxUsage*100)}% ctx)...${A.R}`);
      for(let i=1;i<messages.length-4;i++){
        if(messages[i].role==="tool"){
          const content = messages[i].content || "";
          // Keep recent tool results intact, aggressively truncate old ones
          if (i < messages.length - 8) {
            messages[i].content = slicePairSafe(content, 0, 200) + "...[truncated]" ;
          } else if (content.length > 1000) {
            messages[i].content = slicePairSafe(content, 0, 500) + `\n...[${content.length-1000}B truncated]...\n` + slicePairSafe(content, content.length - 200);
          }
        }
      }
    }
    // NOTE: sameRequestRetries / shapeRecoveries are NOT reset here — they used
    // to be reset whenever consecutiveEmptyTurns === 0, but errors never bump
    // that counter, so a persistently-erroring provider would loop forever past
    // the budget gate. Both ledgers only clear on a productive turn (~L685).
    // === Checkpoint: save state before this step for rollback ===
    turnCheckpoint = messages.map((m: any) => ({ ...m, toolCalls: m.toolCalls ? [...m.toolCalls] : undefined }));

    // === REASON phase ===

    try{
      const tools=mkTools();
      // Sanitize messages before LLM call to prevent 400 format errors
      messages.splice(0,messages.length,...sanitizeMessages(messages));
      // Pre-call context gate: estimate tokens, compress if near the model limit,
      // and broadcast the estimate as CURRENT occupancy (see below) so the desktop
      // ring fills as the conversation grows and drops right after compression.
      const ctxWin = effectiveCoordCtxWin();
      try {
        const estTokens = estimateTokenCount(messages, systemPrompt, tools);
        // The provider's own `usage.prompt_tokens` from the previous call is a
        // hard floor for this decision: the heuristic only sees what we can
        // serialize, while the provider bills what it actually received. Taking
        // the larger of the two means a blind spot in the estimator can no
        // longer postpone compaction (2026-12-28: a 700KB tool call estimated
        // as 1 token while the real prompt was ~266k).
        const gateTokens = Math.max(estTokens, runtimeState.lastPromptTokens);
        // Broadcast the CURRENT estimated occupancy at the start of every turn —
        // a resumed conversation shows its true (possibly high) usage the moment
        // the user sends a message, instead of the ring leaping gray → full. Skip
        // sub-0.5% estimates so a brand-new one-line chat stays gray (no paint dot).
        const preCtx = gateTokens / ctxWin;
        if (preCtx >= 0.005) {
          runtimeState.ctxUsage = Math.min(1, preCtx);
          emitEngine({ type: "context", ctxUsage: runtimeState.ctxUsage, ctxWin });
        }
        runtimeState.lastCompressionEvents = [];
        if (runtimeState.compressionEnabled && shouldCompress(gateTokens, ctxWin, 0.85)) {
          if (runtimeState.services.compactionCache) {
            runtimeState.services.compactionCache.mark(0, "system_prompt");
            for (let i = Math.max(0, messages.length - 6); i < messages.length; i++) runtimeState.services.compactionCache.mark(i, "recent_messages");
          }
          // Escalating pipeline: L1 truncate → L2 snip → L3 microcompact →
          // L4 episode collapse → L5 model summary. Each layer only runs when
          // the previous ones leave the context above its own threshold.
          const res = await compressContextPipeline(messages as any, {
            ctxWin,
            estimatedTokens: gateTokens,
            taskDescription: input,
            provider: runtimeState.services.provider,
          });
          runtimeState.lastCompressionEvents = res.events;
          if (res.compressed) {
            // The anchor described the context we just shrank; keeping it would
            // re-trigger the gate on every remaining step of this turn.
            runtimeState.lastPromptTokens = 0;
            messages.splice(0, messages.length, ...res.messages as any[]);
            telemetry.recordCompression(res.events.length);
            for (const ev of res.events) ln(systemLine(`pre-call compressed [${ev.layer}]: ${ev.detail}`, "info"));
            logEvent("CONTEXT_COMPRESSED", { events: res.events, description: res.description });
            // Desktop token ring = CURRENT context occupancy. Push the shrunken
            // occupancy now so the ring drops right after compression — even if the
            // call that follows errors before emitting its own usage chunk.
            try {
              const postEst = estimateTokenCount(messages, systemPrompt, tools);
              runtimeState.ctxUsage = Math.min(1, postEst / ctxWin);
              emitEngine({ type: "context", ctxUsage: runtimeState.ctxUsage, ctxWin });
            } catch  (e){ /* compression must never break the loop */  reportError("repl", e); }
          }
        }
      } catch  (e){ /* compression must never break the loop */  reportError("repl", e); }
      if (stepNum > 1) ln(""); // visually separate each turn's LLM output block
      // Effective output cap for THIS call. A recovery override only ever
      // lowers the cap the user configured, so a mid-turn /model change keeps
      // winning; the override itself is cleared in `finally` below.
      const callMaxTokens = maxTokensOverride === null
        ? runtimeState.coordMaxTok
        : Math.min(maxTokensOverride, runtimeState.coordMaxTok);
      let model!: ModelCallResult;
      // One mark per model call: a step that only calls tools has no body, so
      // its stream never prints one. Leading whitespace waits here until the
      // first visible byte, so the mark can never sit alone over a blank line.
      const answerStream = createAnswerStream();
      try {
        model = await runModelCall({
          provider: runtimeState.services.provider,
          messages,
          systemPrompt,
          temperature: runtimeState.coordTemp,
          maxTokens: callMaxTokens,
          thinking: runtimeState.coordThinking,
          tools: tools.length > 0 ? tools : undefined,
          toolChoice: "auto",
          prefixHash,
          isAutonomous,
          autonomousTokens,
          setAbortCurrent: setAbortCurrentHook,
          isGlobalAborted: () => runtimeState.globalLoopAborted,
          callbacks: {
            // Held whitespace goes out first: it is part of the reply's bytes,
            // not of the mark.
            onStreamComplete: () => p(answerStreamEnd(answerStream) + "\n"),
            onTextDelta: (d) => {
              // The reply is its own block from its first written byte on; system
              // output after it (stats, errors, Saved) then separates itself.
              // answerStreamChunk() returns "" while the chunk is still only
              // whitespace (src/tui/answer-mark.ts holds it back), so the block
              // is noted from the bytes that really reach the screen — not from
              // the delta arriving: a whitespace-only reply must not be recorded
              // as the model block.
              const out = answerStreamChunk(answerStream, d, replyMark);
              if (out) { noteScreenBlock("model"); p(out); }
              runtimeState.tokenRate++; emitEngine({ type: "text_delta", delta: d });
            },
            onToolUseStart: (id, name) => { p(`\n  ${A.y}${A.B}▸${A.R} ${A.w}${name}${A.R} ${A.y}⟳${A.R}`); emitEngine({ type: "tool_use_start", id, name }); },
            onToolUseStop: (id, name, args) => { emitEngine({ type: "tool_use_stop", id, name, args }); },
            onUsage: (u) => {
              const ctxWin = effectiveCoordCtxWin();
              // Remember what the provider actually charged for this prompt: the
              // next pre-call gate anchors on it (see gateTokens above), so local
              // estimation is never the only input to the compaction decision.
              if (u.promptTokens > 0) runtimeState.lastPromptTokens = u.promptTokens;
              runtimeState.ctxUsage = Math.min(1, u.totalTokens / ctxWin);
              // Over-window prompts used to be clamped to 1 and nothing else: the
              // turn kept growing while every surface showed a comfortable 100%.
              // Report it once, with both numbers, so the cause is visible.
              if (u.promptTokens > ctxWin && !runtimeState.promptOverflowWarned) {
                runtimeState.promptOverflowWarned = true;
                logEvent("CONTEXT_PROMPT_OVER_WINDOW", {
                  promptTokens: u.promptTokens, ctxWin, totalTokens: u.totalTokens, model: runtimeState.model,
                });
                ln(`  ${A.y}⚠ prompt usage ${u.promptTokens} tokens exceeds the ${ctxWin}-token window (${runtimeState.model || "unknown model"}) — compaction cannot shrink a prompt the estimator never saw; check provider usage accounting.${A.R}`);
              }
              emitEngine({ type: "usage", totalTokens: u.totalTokens, promptTokens: u.promptTokens, completionTokens: u.completionTokens, ...(u.cacheHitTokens > 0 ? { cacheHitTokens: u.cacheHitTokens } : {}), ...(u.cacheMissTokens > 0 ? { cacheMissTokens: u.cacheMissTokens } : {}), ctxUsage: runtimeState.ctxUsage, ctxWin });
            },
            onTokenSummary: (tokens) => ln(systemLine(`turn: ${tokens} tokens`, "info")),
            onCacheSummary: (hit, miss) => {
              const denom = hit + miss;
              const pct = denom > 0 ? Math.round((hit / denom) * 100) : 0;
              ln(systemLine(`prefix cache: ${hit}/${denom} (${pct}%)`, "info"));
            },
          },
          logEvent,
          telemetry,
          persistentUsage: runtimeState.persistentUsage,
          persistUsageMeta,
          timeoutMs: turnLimits.llmCallTimeoutMs,
        });
      } finally {
        // Converge here even when the call throws: a throw must not leave the
        // reduced cap armed for the next call / next iteration.
        maxTokensOverride = null;
      }
      // An interrupted stream never reached onStreamComplete, so it still owes
      // the bytes held before its first visible character.
      const heldTail = answerStreamEnd(answerStream);
      if (heldTail) p(heldTail);
      if (model.aborted) { ln(systemLine("Interrupted", "warn")); turnExit = "interrupted"; break; }
      llmCalls++;
      const { turnText, toolCalls, turnUsage } = model;
      finalText += turnText;
      autonomousTokens = model.autonomousTokens;
      // Issue #1: charge only what this call ADDED to the turn.
      turnTokensSpent += chargeTurnTokens(turnBudget, turnUsage ?? {}).added;
      if (turnUsage) {
        const cost = estimateCostUsd(runtimeState.model, turnUsage, costLimits);
        turnCostUsd += cost.usd;
        costState.sessionUsd += cost.usd;
        try {
          const daily = addDailyCost(cost.usd, Date.now(), { maxDailyUsd: costLimits.maxDailyUsd, seedUsd: costState.dayUsd });
          if (daily.recoveredFromCorrupt) {
            reportError("repl", new Error(`daily cost store was corrupt during add; recovered from ${daily.recoverySource ?? "seed"} (maxDailyUsd=${costLimits.maxDailyUsd || "disabled"}${daily.quarantinePath ? `, quarantined to ${daily.quarantinePath}` : ""})`), {
              scope: "daily-cost", recoverySource: daily.recoverySource, maxDailyUsd: costLimits.maxDailyUsd,
            });
          }
          costState.dayKey = daily.dayKey;
          costState.dayUsd = daily.dayUsd;
        } catch (e) {
          reportError("repl", e);
          costState.dayUsd += cost.usd; // global store unavailable → fail closed locally
        }
        try { persistUsageMeta(); } catch  (e){ /* cost display/persistence best-effort; limit still applies */  reportError("repl", e); }
      }
      const postLimit = turnLimitReason(turnLimits, { steps: stepNum, elapsedMs: Date.now() - turnStartedAt, tokens: turnTokensSpent }) || costLimitReason(costLimits, costState, turnCostUsd);

      const tcForMsg=toolCalls.map((tc:any)=>({id:tc.id,type:"function"as const,function:{name:tc.name.replace(/:/g,"_"),arguments:JSON.stringify(tc.args)}}));
      messages.push(tcForMsg.length>0?{role:"assistant",content:turnText||"",toolCalls:tcForMsg,...(turnUsage?{usage:turnUsage}:{})}:{role:"assistant",content:turnText||" ",...(turnUsage?{usage:turnUsage}:{})});

      if (postLimit) {
        // The model reply is here, but this fires before the ACT phase: the
        // tool calls it asked for never ran, and no result reached the user.
        const stopReason = turnStopReason(postLimit, stepNum, turnLimits.maxSteps);
        const pendingTools = toolCalls.map((tc) => normalizePendingToolName(tc.name));
        const stopNotice = withTokenBudgetNote(
          turnStopNotice({ reason: postLimit, steps: stepNum, maxSteps: turnLimits.maxSteps, phase: "post", llmCalls, toolCalls: toolCallCount, pendingTools }),
          postLimit,
          { spent: turnTokensSpent, maxTokens: turnLimits.maxTokens, calls: turnBudget.calls, lastPromptTokens: turnBudget.lastPromptTokens },
        );
        ln(systemLine(stopNotice, "error"));
        logEvent("TURN_LIMIT_EXCEEDED", { reason: stopReason, steps: stepNum, llmCalls, toolCalls: toolCallCount, pendingToolCalls: pendingTools.length, elapsedMs: Date.now() - turnStartedAt, tokens: turnTokensSpent, costUsd: turnCostUsd, phase: "post" });
        errToChat(stopNotice);
        turnExit = "limit"; turnLimitStop = postLimit;
        break;
      }

      // Exit Gate: no tools → the model either finished speaking or said
      // nothing at all. An empty reply (no text, no tool call) is a
      // protocol-level failure, not a finished turn: providers can report
      // finishReason "stop" while billing a full max_tokens of invisible
      // reasoning, and the turn must not just log that and spin again (#57).
      // A plan with pending items is NOT complete: nudge the model back to work
      // instead of returning a half-finished answer to the user.
      if(toolCalls.length===0){
        const pending = runtimeState.todoList.filter(t => t.status !== "completed" && t.status !== "cancelled");
        if (isEmptyCompletion(turnText, toolCalls)) {
          consecutiveEmptyTurns++;
          const diag = describeEmptyCompletion({
            turnText, toolCalls, finishReason: model.finishReason, usage: turnUsage, maxTokens: callMaxTokens,
          });
          logEvent("EMPTY_COMPLETION", { ...diag, streak: consecutiveEmptyTurns, prefixHash });
          ln(systemLine(`Empty completion ${consecutiveEmptyTurns}/${EMPTY_TURN_ABORT_THRESHOLD} (finish=${diag.finishReason}, completion=${diag.completionTokens ?? "n/a"}/${diag.maxTokens || "n/a"}${diag.nearLimit ? ", at cap" : ""}, prompt=${diag.promptTokens ?? "n/a"})`, "warn"));
          if (consecutiveEmptyTurns >= EMPTY_TURN_ABORT_THRESHOLD) {
            // Real stuck loop: stop instead of logging AGENT_STUCK and idling on.
            logEvent("AGENT_STUCK", { agentId: "coordinator", reason: "empty_turns", turnCount: consecutiveEmptyTurns, finishReason: diag.finishReason, completionTokens: diag.completionTokens, maxTokens: diag.maxTokens });
            // Same string on both surfaces; the bare `Stopped: N consecutive
            // empty replies` line said what happened but not what to do next.
            const abortNotice = emptyAbortNotice({ streak: consecutiveEmptyTurns, diagnostics: diag });
            ln(systemLine(abortNotice, "error"));
            errToChat(abortNotice);
            turnExit = "empty_completion";
            break;
          }
          // Recovery starts on the FIRST empty reply: this retry gets a smaller
          // output cap (turn-local, see callMaxTokens) plus one concrete
          // instruction, instead of waiting three rounds for a generic hint.
          maxTokensOverride = recoveryMaxTokens(callMaxTokens);
          safePushUserMsg(messages, emptyRecoveryPrompt({
            streak: consecutiveEmptyTurns,
            diagnostics: diag,
            nextMaxTokens: maxTokensOverride,
            failedStrategies,
          }));
          continue;
        }
        // A visible reply breaks the empty streak even when the plan is still
        // unfinished: the nudge below is progress, not another empty turn.
        consecutiveEmptyTurns = 0;
        if (pending.length > 0 && continuationNudges < 3) {
          const list = pending.map(t => `${t.id}. ${t.content}`).join("; ");
          ln(systemLine(`${pending.length} task(s) still pending — continuing...`, "warn"));
          messages.push({ role: "user", content: `[CONTINUE] The task is not complete. Pending: ${list}. Continue with the next step; do not give the final answer until every task is completed.` });
          continuationNudges++;
          continue;
        }
        cleanExit = pending.length === 0; // incomplete plans are not "clean"
        if (pending.length > 0) {
          errToChat(`模型多次停止，但仍有 ${pending.length} 个未完成任务：${pending.map(t => t.content).join("；")}`);
        }
        break;
      }
      consecutiveEmptyTurns = 0; sameRequestRetries = 0; shapeRecoveries = 0; continuationNudges = 0; // Reset on productive turn

      // Issue #99: a step that only calls tools prints nothing of its own (text
      // reaches the screen through onTextDelta alone). Every N consecutive silent
      // steps, say what is running (tool + its target), which todo it serves, and
      // what the previous result was — a local line, no model call, nothing added
      // to the prompt. A step that DID speak resets the count, so a narrating
      // model never sees this.
      silentSteps = turnText.trim().length > 0 ? 0 : silentSteps + 1;
      if (shouldAnnounceSilentStep(silentSteps, silentStepEvery)) {
        const liveTodos = runtimeState.todoList ?? [];
        const currentTodo = liveTodos.find((t) => t.status === "in_progress") ?? liveTodos.find((t) => t.status === "pending");
        const notice = silentStepNotice({
          step: stepNum,
          silentSteps,
          calls: toolCalls.map((tc: any) => ({ name: String(tc.name ?? ""), args: tc.args })),
          todo: currentTodo?.content ?? null,
          lastResult: lastToolResult,
        });
        ln(systemLine(notice, "info"));
        errToChat(notice);
        logEvent("SILENT_STEP", { step: stepNum, silentSteps, threshold: silentStepEvery, calls: toolCalls.map((tc: any) => String(tc.name ?? "")), todo: currentTodo?.content ?? "", llmCalls, toolCalls: toolCallCount, notice });
      }

      // === ACT phase ===
      const firstFp = toolCalls.map((tc:any)=>`${tc.name}:${JSON.stringify(tc.args)}`).join("|");
      // Issue #95: the detector is turn-local, so "继续" gave the model a fresh
      // quota and the same command ran again (14 more times in the report).
      // On the FIRST turn after the stop, an identical first action is not
      // executed: the reason goes back into the model's CONTEXT instead.
      // One turn only — older memory must not become a permanent tool block —
      // and only that turn's FIRST ACT call (`actRanThisTurn`, not
      // `recentToolFingerprints.length`: an interrupt clears that array mid-turn
      // and must not re-arm this interception). Once the model has tried
      // something else, a later repeat is the in-turn 5x detector's job.
      if (
        runtimeState.stuckToolFingerprint
        && runtimeState.stuckToolTurnsAgo <= 1
        && !actRanThisTurn
        && firstFp === runtimeState.stuckToolFingerprint
      ) {
        logEvent("REPETITIVE_BLOCKED", { fingerprint: slicePairSafe(firstFp, 0, 120), phase: "act", turnsAgo: runtimeState.stuckToolTurnsAgo });
        safePushUserMsg(messages, repetitiveRecoveryPrompt({ fingerprint: firstFp, repeatCount: REPEATED_TOOL_CALL_LIMIT, repeatedInPreviousTurn: true }));
        // The model did not change course after being told once: stop for
        // real instead of spending the rest of the turn budget on repeats.
        // Same composed notice on both surfaces (the yellow ✕ one-liner never
        // reached the desktop and said nothing actionable in the terminal).
        const blockedNotice = repetitiveBlockedNotice({ fingerprint: firstFp, repeatLimit: REPEATED_TOOL_CALL_LIMIT });
        ln(systemLine(blockedNotice, "error"));
        errToChat(blockedNotice);
        turnExit = "loop_detected";
        break;
      }
      recentToolFingerprints.push(firstFp);
      actRanThisTurn = true;
      if(recentToolFingerprints.length > 10) recentToolFingerprints.shift();
      const batch = await runToolBatch({
        toolCalls,
        isAutonomous,
        sessionId: runtimeState.sessionId,
        myGroupContext: runtimeState.services.myGroupContext,
        groups,
        toolRegistry: runtimeState.services.toolRegistry,
        toolExecutor: runtimeState.services.toolExecutor,
        autonomousToolFqns: AUTONOMOUS_TOOL_FQNS,
        resolveToolFqn,
        askPermission: (toolName, args, caution) => askPermission(toolName, args, runtimeState.services._mainRl!, caution),
        askPermissionLocked: (toolName, args, caution) => runtimeState.services._mainRl ? askPermissionLocked(toolName, args, runtimeState.services._mainRl, caution) : Promise.resolve(false),
        // Protected deletes (node_modules): one explicit, uncached question that no
        // [a]/[A]/session grant can answer — see security/permission-ask.ts.
        askProtectedDelete: (path, verdict) => runtimeState.services._mainRl
          ? askExplicitLocked("delete_protected_path", { path }, runtimeState.services._mainRl, `${verdict.reason}\n删除后该目录整棵消失；这次确认只对本次删除生效`)
          : Promise.resolve(false),
        classifyBash: (cmd, cwd) => classifyBashCommand(cmd, cwd),
        onCaution: (reason, args) => {
          ln(systemLine(`Command caution: ${reason}`, "warn"));
          logEvent("BASH_CAUTION", { reason, command: String(args?.command ?? "").slice(0, 200) });
        },
        printInBox,
        printOutBox,
        sanitizeToolOutput,
        startSpinner: () => {
          // One line, repainted in place — and nothing at all when there is no
          // screen (redirected stdout, TERM=dumb, engine mode). See
          // src/tui/progress-line.ts for why the old "\n"-prefixed tick printed
          // one line per 80ms instead of animating.
          const line = createProgressLine({ write: raw, enabled: progressLineEnabled() });
          line.start();
          return () => line.stop();
        },
        setToolAbortGlobal: setToolAbortGlobalHook,
        isGlobalAborted: () => runtimeState.globalLoopAborted,
        autoVerify: runtimeState.services.autoVerifyFn,
        onVerifyFail: (vres) => {
          ln(systemLine(vres.summary ?? "", "warn"));
          (vres.errors ?? []).slice(0, 6).forEach((e: string) => ln(`  ${A.D}${e.slice(0, 140)}${A.R}`));
        },
        onVerifyPass: (vres) => { ln(systemLine(vres.summary ?? "", "success")); },
        logEvent,
        emitEngine,
        telemetry,
        messages,
        cwd: process.cwd(),
        bashCwd: getSelectedWorkspace() ?? getWorkspaceRoot(),
        maxConcurrentTools: MAX_CONCURRENT_TOOLS,
        taskRegistry: runtimeState.services.taskRegistry ?? undefined,
        getTodoList: () => runtimeState.todoList,
        setTodoList: (list) => { runtimeState.todoList = list; },
        setActiveGoal: (goal) => { runtimeState.activeGoal = goal; },
        setGoalRow: (row) => { runtimeState.goalRow = row; },
        turn,
        saveSessionState,
      });
      toolCallCount += toolCalls.length;
      // Issue #99: the close-out and silent-step lines quote what the last tool
      // actually said — its name, whether it worked, and the first line of the
      // result (of the error when it failed). The text goes through the SAME
      // sanitizer the tool box uses (control bytes, ANSI escapes, binary and
      // truncation markers), so an external page's colour codes or garbage can
      // never end up inside a line orbloop writes in its own voice.
      const lastRun = batch.results[batch.results.length - 1];
      if (lastRun) {
        const lastAsked = toolCalls[toolCalls.length - 1];
        const lastFqn = resolveToolFqn(String(lastAsked?.name ?? ""));
        const raw = lastRun.success ? lastRun.output : lastRun.error ?? lastRun.output;
        // ANSI sequences go out whole first (ESC + CSI/OSC), so a colour code
        // leaves no "[31m" fragment behind; the shared sanitizer then handles
        // control bytes, binary detection and truncation as it does for the box.
        const noAnsi = String(raw ?? "")
          .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
          .replace(/\x1b\][^\x07]*\x07/g, "");
        lastToolResult = {
          name: normalizePendingToolName(String(lastAsked?.name ?? "")),
          success: !!lastRun.success,
          firstLine: firstLineOf(sanitizeToolOutput(noAnsi, lastFqn, { args: lastAsked?.args })),
        };
      }
      // Explicit completion: the model called orbloop:finish_task. End the
      // turn now instead of spending another LLM call guessing from text.
      if (turn.finishRequested) {
        cleanExit = true;
        if (turn.finishSummary) finalText = finalText || turn.finishSummary;
        break;
      }

	    } catch(e:any){
	      setToolAbortGlobalHook(null); reportError("repl", e);
	      const recovery = await recoverFromModelError({
	        error: e,
	        sameRequestRetries,
	        shapeRecoveries,
	        failedStrategies,
	        turnCheckpoint,
	        messages,
	        colors: A,
	        log: ln,
	        logEvent,
	        errToChat,
	        telemetry,
	        memoryStorage: runtimeState.services.memoryStorage,
	        sessionId: runtimeState.sessionId,
	        // Endpoint + model actually in use: a 404 hint must name both so the
	        // user knows which of the two values to change.
	        modelContext: modelEndpointContext(
	          runtimeState.services.config,
	          runtimeState.services.provider?.name,
	          runtimeState.model,
	        ),
	        pushRecoveryMessage: (content) => safePushUserMsg(messages, content),
	      });
	      sameRequestRetries = recovery.sameRequestRetries;
	      shapeRecoveries = recovery.shapeRecoveries;
	      if (recovery.action === "continue") continue;
	      // A user interrupt that surfaced as a provider error is not a failure
	      // recovery giving up — the close-out must not tell the user otherwise.
	      turnExit = recovery.aborted ? "interrupted" : "error";
	      break;
	    }
	  }
  // ---- Turn close-out (issue #99) -----------------------------------------
  // Every way this loop can end is a `break` above (normal end, step/budget
  // stop, empty-reply hard stop, give-up after error recovery, interrupt, loop
  // stop), so this is the ONE closing point they all share. Exceptions thrown
  // inside the body land in the `catch` above (it always breaks or continues),
  // so a throwing tool cannot skip this line either; an exception thrown in the
  // loop header before that `try` is a crash of the turn, not a turn ending.
  // A turn with no body byte still gets one fixed line carrying its own numbers,
  // so `Saved · orbloop continue …` never arrives as the first thing said.
  // Local text: no model call, nothing appended to the conversation, so a silent
  // turn cannot spend again just to explain itself.
  if (finalText.trim().length === 0) {
    const notice = noBodyTurnNotice({
      steps: stepNum,
      llmCalls,
      toolCalls: toolCallCount,
      lastResult: lastToolResult,
      exit: turnExit,
      limitReason: turnLimitStop,
    });
    ln(systemLine(notice, "warn"));
    errToChat(notice);
    logEvent("TURN_NO_BODY", {
      exit: turnExit, steps: stepNum, llmCalls, toolCalls: toolCallCount,
      lastTool: lastToolResult?.name ?? "", lastOk: lastToolResult?.success ?? null,
      lastFirstLine: lastToolResult?.firstLine ?? "", limitReason: turnLimitStop,
      // The sentence itself, not just the fields it was built from: "写进会话
      // 记录，用户下一轮还能指回来" means the transcript can be read back, not
      // recomputed by whoever remembers the format.
      notice,
    });
  }
  // Persist ONLY this turn's new messages. `messages` starts with the whole
  // history, so pushing it wholesale duplicated the conversation every turn.
  // Find the input by reference because compression may shift indices.
  const inputIdx = messages.lastIndexOf(inputMsg);
  const persistedTurn = inputIdx >= 0 ? messages.slice(inputIdx) : messages.slice(turnStartIdx);
  runtimeState.conversationHistory.push(...persistedTurn);
  sanitizeConversationHistory(); // Prevent orphaned tool messages
  // Keep a token-bounded, pinned window instead of a hard row FIFO: summary /
  // goal rows are never dropped, and the tail stays contiguous. 50% of the
  // window leaves room for the system prompt, tool schemas, and the reply.
  const historyBudgetTokens = Math.max(8_000, Math.min(120_000, Math.floor(effectiveCoordCtxWin() * 0.5)));
  const { rows } = trimHistoryByTokens(runtimeState.conversationHistory, historyBudgetTokens, (m: any) => estimateTokenCount([m] as any));
  runtimeState.conversationHistory.splice(0, runtimeState.conversationHistory.length, ...rows);
  sanitizeConversationHistory();

  // Post-turn side effects (Phase 2 extraction): auto-learn, todo clear,
  // auto-receipt/CC, group spend — order preserved inside runPostTurn.
  const post = runPostTurn({
    isAutonomous,
    input,
    finalText,
    finishSummary: turn.finishSummary,
    cleanExit,
    persistedTurn,
    autoLearnEnabled: runtimeState.autoLearnEnabled,
    workflowRegistry: runtimeState.services.workflowRegistry,
    pendingWakePeers: runtimeState.pendingWakePeers,
    sessionId: runtimeState.sessionId,
    myGroupContext: runtimeState.services.myGroupContext,
    groups,
    inbox: runtimeState.services.inbox,
    emitEngine,
    todoList: runtimeState.todoList,
    renderTodos,
    autonomousTokens,
    recordGroupSpend,
    logRecipe: (info) => ln(systemLine(`${info.action === "update" ? "updated" : "learned"} recipe: ${info.trigger} (${info.steps} steps)`, "info")),
    logTodos: (text) => ln(text),
  });
  runtimeState.pendingWakePeers = post.pendingWakePeers;
  runtimeState.todoList = post.todoList;
  ln("");
  return finalText;
}

// ---- Session Save ----
// Track user inputs for conversation context

// ---- Session Save / run-state wrappers (implementation: session/persist.ts) ----
export function saveSessionState(quiet = false){
  persistSessionState(runtimeState);
  // The save line already carries its own `·` separator (a pinned, user-facing
  // hint), so it takes the indent + dim form of a system line and skips the
  // severity marker instead of doubling the dot.
  if (!quiet) ln(systemLine(`Saved · orbloop continue ${runtimeState.sessionId}`, "info", { marker: false }) + "\n");
}

function applyRunState(sid: string): void {
  applyRunStatePersist(runtimeState, sid);
  if (runtimeState.todoList.length > 0) {
    const td = renderTodos();
    if (td) ln(td);
  }
}

// Tool command handlers live in runtime/tool-handlers.ts; state/budget/emit injected.
const toolHandlers = createToolHandlers({ state: runtimeState, askBudget, recentAsks, emitEngine });
function handleLoadSkill(a: any, installer?: any) { return toolHandlers.loadSkill(a, installer); }
const handleAskTool = toolHandlers.ask;
const handleGroupReport = toolHandlers.groupReport;

/** Best-effort session-end summary (P3): ask the LLM to extract reusable workflows from the whole conversation. */
async function summarizeSessionForRecipes(): Promise<void> {
  if (!runtimeState.services.provider || !runtimeState.services.workflowRegistry) return;
  const transcript = buildSessionTranscript(runtimeState.conversationHistory);
  if (!transcript) return;
  ln(systemLine("Summarizing session to learn reusable recipes...", "info"));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 45_000);
  let text = "";
  try {
    const stream = runtimeState.services.provider.call({
      messages: [{ role: "user", content: transcript }],
      systemPrompt: SESSION_SUMMARY_SYSTEM,
      temperature: 0.2,
      maxTokens: 4000,
      signal: ac.signal,
    });
    for await (const c of stream) {
      if (c.type === "text_delta") text += (c as any).delta ?? "";
    }
  } catch  (e){ /* abort or network error → best-effort */  reportError("repl", e); }
  finally { clearTimeout(timer); }
  if (!text.trim()) return;
  const learned = learnFromSession(runtimeState.services.workflowRegistry.listAll(), text, process.cwd());
  for (const r of learned) {
    ln(systemLine(`${r.action === "update" ? "updated" : "learned"} recipe: ${r.trigger} (${r.steps} steps)`, "info"));
  }
  if (learned.length) runtimeState.services.workflowRegistry.reload(process.cwd());
}

async function saveSessionAndExit(): Promise<void> {
  if (runtimeState.isExiting) return;
  runtimeState.isExiting = true;
  if (runtimeState.sessionAutoLearnEnabled) {
    try { await summarizeSessionForRecipes(); } catch  (e){ /* never block exit */  reportError("repl", e); }
  }
  saveSessionState();
  drainAndExit();
}

/**
 * Intervals that deliberately keep an interactive CLI alive (everything else is
 * `.unref()`'d). Cleared on shutdown so the event loop can drain by itself.
 */
const keepAliveTimers: Array<ReturnType<typeof setInterval>> = [];

/**
 * End the CLI by draining the event loop instead of calling `process.exit()`.
 *
 * Why not `process.exit(0)`: the exit is requested from readline's `close`
 * handler, where an async stdin read (an `FSReqCallback` for a file, a pipe read
 * for `echo "" | orbloop`) can still be in flight. On Windows, exiting with that
 * request outstanding makes libuv signal threadpool completion on a loop
 * handle that is already closing and the process aborts with
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c:76`
 * (exit code 0xC0000409) — a crash tail after a *successful* save, and a
 * different exit code on every run depending on timing.
 *
 * Clearing the ref'd timers and closing readline leaves nothing holding the
 * loop open, so Node exits on its own with `process.exitCode` 0 and still runs
 * the `process.on("exit")` hook (final metrics snapshot + `markExited`).
 * Everything else that could keep it alive is already `unref()`'d (config
 * watcher, responder, autonomy, metrics/prune ticks).
 */
function drainAndExit(): void {
  for (const t of keepAliveTimers) { try { clearInterval(t); } catch  (e){ reportError("repl", e); } }
  keepAliveTimers.length = 0;
  try { runtimeState.services._mainRl?.close(); } catch  (e){ reportError("repl", e); }
  // Last screen bytes written by the drain above must reach the ui log whole.
  flushUiLog();
  process.exitCode = 0;
}

// ---- Slash Commands ----
async function slash(input:string):Promise<boolean>{
  const parsed=runtimeState.services.slashParser.parse(input);if(!parsed)return false;
  // Parsing/dispatch stays in repl; handlers live in src/cli/slash/* domain modules.
  return dispatchSlash(parsed, {
    log: ln,
    A,
    state: runtimeState,
    telemetry,
    saveSessionState,
    saveSessionAndExit,
    syncGroupContext,
    writeForkTranscript,
  });
}

// ---- Main ----
async function main():Promise<void>{
  // UI tee first: everything below prints, and runRepl() hands the stream to
  // readline — after that createInterface the prompt/echo would be missed.
  // No-op unless ORBLOOP_UI_LOG=1 (see observability/ui-log.ts).
  installUiLog({ stdout: !ENGINE_MODE });
  // Fast CLI commands — no REPL startup needed
  const cliArg=process.argv[2];
  if(cliArg==="sessions"){
    const dir=dataPath("sessions");
    if(fexists(dir)){const{readdirSync:ls}=await import("node:fs");const items=ls(dir).filter((d:any)=>fexists(join(dir,d,"meta.json")) && sessionBelongsToWorkspace(join(dir,d))).sort().reverse().slice(0,20);
      console.log(`\n  Recent sessions (${items.length}):\n`);
      for(const s of items){try{const m=JSON.parse(readFileSync(join(dir,s,"meta.json"),"utf-8"));const hasState=fexists(join(dir,s,"session-state.json"));console.log(`  ${s}  │  ${m.createdAt?.slice(0,19)||"?"}  │  ${hasState?"💾 resumable":"📄 transcript"}`);}catch{console.log(`  ${s}`);}}
      console.log(`\n  Continue: orbloop continue <session-id>   (same session: transcript + memory + goal)`);
      console.log(`  Reopen:   orbloop resume <session-id>     (history in a new session)\n`);
    }else{console.log("  No sessions found.");}
    process.exit(0);
  }
  if(cliArg==="instances"){
    const dir=dataPath("instances");
    if(fexists(dir)){
      const {readdirSync:ls}=await import("node:fs");
      const files=ls(dir).filter((f:string)=>f.endsWith(".json")).sort();
      const now=Date.now();
      if(files.length===0) console.log("  No instances running.");
      for(const f of files){
        try{
          const i=JSON.parse(readFileSync(join(dir,f),"utf-8"));
          const age=Math.round((now-(i.heartbeat||0))/1000);
          const last=i.state!=="reasoning"&&i.lastTask?` last="${String(i.lastTask).slice(0,40)}"${i.lastResult?` → ${String(i.lastResult).slice(0,60)}`:""}`:"";
          console.log(`  ${i.state==="exited"?"✕":i.state==="reasoning"?"⟳":"●"} ${i.name||i.sessionId}  │  ${i.sessionId}@${i.device||"?"}  │  ${i.state}${i.currentTask?` "${String(i.currentTask).slice(0,40)}"`:""}${last}  │  pid=${i.pid}  │  ${age}s ago`);
        }catch (e){ reportError("repl", e); }
      }
    }else{console.log("  No instances running.");}
    process.exit(0);
  }
  if(cliArg==="send"&&process.argv[3]&&process.argv[4]){
    const target=process.argv[3];
    const text=process.argv.slice(4).join(" ");
    const name=process.env["ORBLOOP_INSTANCE_NAME"]||"cli";
    const dev=process.env["ORBLOOP_DEVICE"]||hostname();
    const ib=new Inbox({sessionId:"orbloop-cli",name,device:dev});
    const r=ib.send(target,text);
    if(r.ok) console.log(`  ✓ Sent to ${target}`);
    else console.log(`  ✕ ${r.error}`);
    process.exit(0);
  }

  if(cliArg==="continue"){
    const r=resolveContinueTarget(process.argv[3]??"",dataPath("sessions"),dataPath("instances"));
    if(!r.ok||!r.id){console.error(`  ✕ ${r.error||"Cannot continue session"}`);process.exit(1);}
    if(!sessionBelongsToWorkspace(join(dataPath("sessions"),r.id))){console.error(`  ✕ Session ${r.id} belongs to another workspace. Run from its workspace, or use 'orbloop resume ${r.id}' to open its history in a new session.`);process.exit(1);}
    process.env.ORBLOOP_SESSION_ID=r.id;
    console.log(`  Continuing session ${r.id} (same id/transcript/memory/plan)`);
  }

  // Boot the full engine (shared wiring — the CLI and the desktop engine child
  // both go through bootstrap()), then serve the REPL loop.
  await bootstrap();
  runRepl();
}

export function createBashSandbox(): BashSandbox {
  return createBashSandboxFor(getSelectedWorkspace() ?? getWorkspaceRoot(), runtimeState.services.config.permissions?.dangerousCommands ?? []);
}

/**
 * Startup guidance for the human REPL — never in engine mode: the desktop
 * child's stdout is the JSONL protocol, so not one byte may be added there.
 *
 * The first screen is fixed: banner (≤ 4 lines, suppressed by
 * ORBLOOP_NO_BANNER=1), blank line, one dim status line
 * (`当前工作区：<path> · <Provider> · <model>`), one 「试试」 line, blank line.
 * The dangerous-workspace warning and the "stdin is not a real terminal"
 * reminder come between the status line and the suggestion, only when they
 * apply, and none of them blocks startup: each ends with a command to retype.
 * All wording comes from src/runtime/startup-guidance.ts.
 */
function printStartupGuidance(): void {
  if (ENGINE_MODE) return;
  const workspace = getSelectedWorkspace() ?? process.cwd();
  ln(statusLine(workspace, providerLabel(runtimeState.services.provider?.name ?? ""), runtimeState.model));
  for (const line of workspaceDangerHint(workspace)) ln(line);
  if (!process.stdin.isTTY) for (const line of nonInteractiveTerminalNotice()) ln(line);
  // Exactly one thing to try, chosen from what the directory holds — the
  // first-run-only gate is gone: the line is one dim row of the first screen.
  ln(trySuggestionLine(workspace));
  ln("");
}

export async function bootstrap(): Promise<EngineHandle> {
  // Same tee as main(): the desktop engine child enters here directly. Engine
  // mode keeps stdout as the JSONL protocol, so only stderr is recorded there.
  installUiLog({ stdout: !ENGINE_MODE });
  if (!ENGINE_MODE && !bannerSuppressed()) {
    // Two lines, not the old six-line figlet block: wordmark with the version
    // dimmed behind it, plus the tagline. A legacy console gets `◆`/plain text
    // from glyphTier() automatically — no variable for the user to set.
    for (const line of bannerLines(VERSION, glyphTier())) ln(line);
    ln("");
  }

  runtimeState.services.config=loadConfig();
  // Desktop selection is the engine child's cwd (desktop/bridge.mjs sets this
  // flag). A project/user `security.workspaceRoot` must not silently redirect
  // reads, writes, bash or session metadata away from that picked workspace.
  const desktopWorkspaceFromCwd = process.env.ORBLOOP_DESKTOP_WORKSPACE_CWD === "1";
  if (desktopWorkspaceFromCwd) {
    runtimeState.services.config.security = { ...(runtimeState.services.config.security ?? {}), workspaceRoot: process.cwd() };
  }
  runtimeState.permissionMode = normalizePermissionMode(runtimeState.services.config.permissions?.defaultMode);
  // P1-D: wire security config into the tool-level guards (workspace root, injection mode)
  setSecurityPathsConfig(runtimeState.services.config.security ?? {});
  // The CLI's default workspace IS its project root — select it explicitly so
  // the new "no selection → writes denied" default never silently breaks the
  // normal flow. Desktop always uses its cwd; there is no runtime workspace_set.
  setSelectedWorkspace(desktopWorkspaceFromCwd ? process.cwd() : (runtimeState.services.config.security?.workspaceRoot ?? getWorkspaceRoot()));
  setInjectionMode(runtimeState.services.config.security?.promptInjection ?? "tag");
  // P2: auto-learn recipes after complex tasks (default on)
  runtimeState.autoLearnEnabled = runtimeState.services.config.recipes?.autoLearn ?? true;
  runtimeState.sessionAutoLearnEnabled = runtimeState.services.config.recipes?.sessionAutoLearn ?? true;
  // Load .env — all variables (not just API key)
  try { const dotenv = readFileSync(".env", "utf-8"); for (const l of dotenv.split("\n")) { const m = l.match(/^\s*(\w+)\s*=\s*(.+)/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim(); } } catch  (e){ reportError("repl", e); }
  // Resolve model per agent type: Coordinator → pro, Worker → flash.
  // "No usable provider" (nothing in providers survived + no key for the legacy
  // model block) is the one failure this gate claims: resolveModel() throws
  // before any provider exists, so catch exactly that error, print the Chinese
  // three-part hint and stop. Every other failure keeps its stack (the
  // exception itself stays as the fallback for other callers).
  let coordModel: ReturnType<typeof resolveModel>;
  let workerModel: ReturnType<typeof resolveModel>;
  try {
    coordModel = resolveModel(runtimeState.services.config, "builtin:coordinator", "Coordinator");
    workerModel = resolveModel(runtimeState.services.config, "worker", "Worker");
  } catch (err) {
    if (!isNoProviderError(err)) throw err;
    // No usable provider can mean either "a configured provider's key env is
    // unset" or "providers are missing/empty". The old unconditional
    // DEEPSEEK_API_KEY gate wrongly blocked valid OpenAI/Anthropic/etc configs
    // (and told OpenAI users to set the DeepSeek var); pick the hint from what
    // is actually missing, and let resolveModel() decide whether a provider is
    // usable.
    const missingEnvs = missingProviderKeyEnvs(runtimeState.services.config);
    const legacyKeyMissing =
      runtimeState.services.config.providers.length === 0 && !process.env["DEEPSEEK_API_KEY"];
    const hint = missingEnvs.length > 0 || legacyKeyMissing
      ? missingApiKeyHint(missingEnvs[0] ?? "DEEPSEEK_API_KEY")
      : missingProviderHint();
    ln(`\x1b[31;1m${hint[0]}\x1b[0m`);
    for (const line of hint.slice(1)) ln(`\x1b[2m${line}\x1b[0m`);
    ln("");
    process.exit(1);
  }
  runtimeState.services.provider=coordModel.provider;runtimeState.model=coordModel.model;
  runtimeState.workerModel=workerModel.model;
  runtimeState.coordTemp=coordModel.temperature;runtimeState.coordMaxTok=coordModel.maxTokens;runtimeState.coordThinking=coordModel.thinking ?? "auto";
  runtimeState.coordCtxWin = coordModel.contextWindow && coordModel.contextWindow > 0 ? coordModel.contextWindow : 0;
  // First screen: banner was already drawn above; the status line knows the
  // workspace and the model only now, so it (plus 试试) is printed here.
  printStartupGuidance();
  const caps=detectCapabilities();const sess=initSession(runtimeState.services.config,caps,process.cwd());runtimeState.sessionId=sess.meta.sessionId;
  // Now there is a session to name the file after (data/logs/ui-<id>.log); the
  // banner and first screen printed before this line are still pending in the
  // tee and land here in order.
  setUiLogSession(runtimeState.sessionId);
  // ---- Multi-instance coordination (blackboard + inbox) ----
  // Never derive the name from the session id: its first 8 chars are the DATE.
  runtimeState.instanceName = resolveInstanceName(process.env["ORBLOOP_INSTANCE_NAME"], (runtimeState.services.config as any).coordination?.name);
  // Owner identity: persist which desktop agent owns this session (agentId + its
  // display name) into meta.json — see stampOwnerMeta().
  stampOwnerMeta();
  // Durable role copy: stamp the desktop-passed role into meta.json, then load it
  // back so persona falls back to it even when ORBLOOP_ROLE is absent (CLI /
  // reopen-from-history) — see stampRoleMeta() / loadPersistentRole().
  stampRoleMeta();
  loadPersistentRole();
  // Restore this session's cumulative token spend so the budget dashboard's
  // cumulative column survives app restarts (see loadPersistentUsage).
  loadPersistentUsage();
  const deviceName = process.env["ORBLOOP_DEVICE"] || hostname();
  runtimeState.services.blackboard = new Blackboard(runtimeState.sessionId, { name: runtimeState.instanceName, device: deviceName });
  runtimeState.services.inbox = new Inbox({ sessionId: runtimeState.sessionId, name: runtimeState.instanceName, device: deviceName });
  try { runtimeState.services.inbox.pruneRead(); } catch  (e){ /* retention is best-effort */  reportError("repl", e); }
  runtimeState.services.blackboard.setExtras({ model: runtimeState.model });
  // Agent-group membership: derive from group.yaml (by this sessionId) so the
  // system prompt can inject Group Context and the cross-group gate can apply.
  syncGroupContext();
  // Exit hook: publish final metrics, then mark exited so peers stop treating us as live.
  process.on("exit", () => { try { writeCurrentMetrics("exited"); } catch  (e){ reportError("repl", e); } try { runtimeState.services.blackboard?.markExited(); } catch  (e){ reportError("repl", e); } try { runtimeState.services.responder?.stop(); } catch  (e){ reportError("repl", e); } });
  runtimeState.services.transcript=new TranscriptWriter(sess.paths.transcriptPath);runtimeState.services.bus=new EventBus(runtimeState.sessionId);
  runtimeState.services.memoryStorage=new MemoryStorage(process.cwd(), runtimeState.sessionId);runtimeState.services.memoryExtractor=new MemoryExtractor(runtimeState.services.memoryStorage,runtimeState.sessionId);
  // Periodically consolidate similar working memories into long-term
  keepAliveTimers.push(setInterval(() => { try { runtimeState.services.memoryStorage.consolidate(); } catch  (e){ reportError("repl", e); } }, 600_000));
  // Inbox retention: read messages older than 7 days are pruned hourly; unread stay.
  setInterval(() => { try { runtimeState.services.inbox?.pruneRead(); } catch  (e){ reportError("repl", e); } }, 60 * 60 * 1000).unref?.();
  // Group budget ledger: drop records older than the rolling hour.
  setInterval(() => { try { if (runtimeState.services.myGroupContext) compactGroupLedger(runtimeState.services.myGroupContext.groupId); } catch  (e){ reportError("repl", e); } }, 60 * 60 * 1000).unref?.();
  // Heartbeat: keep the blackboard record fresh so other instances see us alive
  keepAliveTimers.push(setInterval(() => runtimeState.services.blackboard?.touch(), 30_000));
  // Metrics snapshot for the cross-instance /api/metrics view: periodic, turn-end
  // (finalizeQuery) and exit; stale/dead snapshots are pruned hourly.
  try { pruneStaleMetrics(dataPath("instances")); } catch  (e){ /* retention is best-effort */  reportError("repl", e); }
  writeCurrentMetrics();
  setInterval(() => writeCurrentMetrics(), 10_000).unref?.();
  setInterval(() => { try { pruneStaleMetrics(dataPath("instances")); } catch  (e){ reportError("repl", e); } }, 60 * 60 * 1000).unref?.();
  // Session retention/checkpoint pruning/size warnings: startup + configurable sweep.
  sessionGcTick("startup");
  setInterval(() => sessionGcTick("interval"), Math.max(1, runtimeState.services.config.garbageCollection.sweepIntervalMinutes || 60) * 60_000).unref?.();
  runtimeState.services.projectIndexer=new ProjectIndexer(process.cwd());runtimeState.services.projectIndex=runtimeState.services.projectIndexer.scan();
  runtimeState.services.checkpointManager=new CheckpointManager(sess.paths.sessionDir);

  runtimeState.services.toolRegistry=new ToolRegistry();
  // Register all built-in tools (~20 tools from src/tools/builtin-tools.ts)
  runtimeState.services.toolRegistry.registerAll(builtinTools);
  // Register claude-code namespace aliases for ecosystem compatibility
  for(const t of builtinTools){
    if(t.fqn.startsWith("orbloop:")) runtimeState.services.toolRegistry.register({...t,fqn:t.fqn.replace("orbloop:","claude-code:"),source:"skill"as any});
  }
  // Patch placeholder tools (defined in builtin-tools.ts) with REPL state
  const patchT=(fqn:string,fn:any)=>{const t=runtimeState.services.toolRegistry.resolve(fqn);if(t)(t as any).execute=fn;};
  patchT("orbloop:load_skill",async(a:any)=>handleLoadSkill(a));
  patchT("orbloop:memory",async(a:any)=>{const op=a.operation as string||"search";const r:string[]=[];if(op==="search"||op==="recall"){const m=runtimeState.services.memoryStorage?.query((a.query as string)||"",(a.limit as number)||5)||[];r.push(...m.map((x:any)=>`[${x.confidence.replace(/_/g," ")}] ${x.fact}`));}if(op==="list"){const c=runtimeState.services.memoryStorage?.counts();r.push(`Working: ${c?.working||0}, Long-term: ${c?.longterm||0}`);}return{success:true,output:r.length>0?r.join("\n"):"No memories found."};});
  patchT("orbloop:plan_tasks",async(a:any)=>{const items=JSON.parse(a.tasks as string);runtimeState.todoList=items.map((t:any,i:number)=>({id:i+1,content:t.content||t,status:"pending"as const}));items.forEach((t:any,i:number)=>runtimeState.services.taskRegistry.createTask({taskId:String(i+1),description:t.content||t,expectedDeliverable:"summary" as any})); try{saveSessionState(true);}catch (e){ reportError("repl", e); }; try{emitEngine({type:"todo",todos:runtimeState.todoList.map(t=>({id:t.id,content:t.content,status:t.status}))});}catch (e){ reportError("repl", e); } return{success:true,output:`Plan: ${runtimeState.todoList.length} tasks.\n`+runtimeState.todoList.map(t=>`  ${t.id}. [ ] ${t.content}`).join("\n")};});
  patchT("orbloop:update_todo",async(a:any)=>{const id=a.id as number,st=a.status as string,t=runtimeState.todoList.find(x=>x.id===id);if(!t)return{success:false,output:"",error:`Task #${id} not found`};t.status=st as any;runtimeState.services.taskRegistry.updateStatus(String(id),st as any); try{saveSessionState(true);}catch (e){ reportError("repl", e); }; try{emitEngine({type:"todo",todos:runtimeState.todoList.map(tt=>({id:tt.id,content:tt.content,status:tt.status}))});}catch (e){ reportError("repl", e); } return{success:true,output:`${st==="completed"?"✓":"◉"} Task #${id}: ${t.content} → ${st}`};});
  patchT("orbloop:save_memory",async(a:any)=>{const s:any=(a.scope as string)||((a.category as string)==="user_preference"?"global":`project:${runtimeState.sessionId}`);const m=runtimeState.services.memoryStorage.write({fact:a.fact as string,category:(a.category as any)||"general",scope:s,source:{agentId:"coordinator",sessionId: runtimeState.sessionId},confidence:"auto_high"} as any);runtimeState.services.memoryStorage.flushToDisk();return{success:true,output:`Saved: [${m.category}] ${m.fact}`};});
  patchT("orbloop:correct_memory",async(a:any)=>{const n=runtimeState.services.memoryStorage.forget(a.old_pattern as string);runtimeState.services.memoryStorage.write({fact:a.corrected_fact as string,category:"correction",scope:`project:${runtimeState.sessionId}`,source:{agentId:"coordinator",sessionId: runtimeState.sessionId},confidence:"auto_high"} as any);runtimeState.services.memoryStorage.flushToDisk();return{success:true,output:`Corrected: removed ${n} old memories, saved new fact.`};});
  // Workspace write gate (P1-D): system paths hard-blocked; out-of-workspace → permission prompt.
  const writeGate = async (p: string): Promise<string | null> => {
    const sys = isSystemWriteBlocked(p);
    if (sys) return `Blocked: cannot write to ${sys}: ${p}`;
    if (isInsideWorkspace(p) || isAllowedOutsideWrite(p)) return null;
    const ok = runtimeState.services._mainRl ? await askPermissionLocked("write_outside_workspace", { path: p }, runtimeState.services._mainRl) : false;
    return ok ? null : `Denied: outside workspace — ${p}`;
  };
  patchT("orbloop:write", async (a: any) => {
    const block = await writeGate(a.path as string);
    if (block) return { success: false, output: "", error: block };
    try {
      const dir = resolvePath(a.path as string, "..");
      if (!fexists(dir)) mkdirSyncFS(dir, { recursive: true });
      writeFileSync(a.path as string, a.content as string, { encoding: "utf-8", flag: a.append ? "a" : "w" });
      const size = statSync(a.path as string).size;
      const preview = (a.content as string).split("\n").slice(0, 3).join("\n");
      return { success: true, output: `Written ${size}B to ${a.path}\nPreview:\n${preview}`, modifiedFiles: [a.path as string] };
    } catch (e: any) { return { success: false, output: "", error: e.message }; }
  });
  patchT("orbloop:mkdir", async (a: any) => {
    const block = await writeGate(a.path as string);
    if (block) return { success: false, output: "", error: block };
    try {
      mkdirSyncFS(a.path as string, { recursive: true });
      return { success: true, output: `Created: ${a.path}` };
    } catch (e: any) { return { success: false, output: "", error: e.message }; }
  });
  runtimeState.services.toolExecutor=new ToolExecutor(runtimeState.services.toolRegistry,runtimeState.services.bus,runtimeState.sessionId);
  // Background responder: auto-answer `ask` messages from other instances while idle.
  if ((runtimeState.services.config as any).coordination?.autoReply !== false) {
    runtimeState.services.responder = new Responder({
      inbox: runtimeState.services.inbox,
      blackboard: runtimeState.services.blackboard,
      provider: runtimeState.services.provider,
      model: runtimeState.model,
      name: runtimeState.instanceName,
      device: deviceName,
      isBusy: () => runtimeState.mainQueryActive || runtimeState.services.backgroundTaskBusy,
      // Live read of THIS instance's group membership at answer time — so a lead
      // whose roster changed (demoted/re-lead) answers role questions correctly.
      getGroupContext: () => {
        if (!runtimeState.services.myGroupContext) return null;
        const g = groups.getGroup(runtimeState.services.myGroupContext.groupId);
        if (!g) return null;
        const purpose = groups.groupPurpose(g).slice(0, 300);
        if (runtimeState.services.myGroupContext.role === "lead") return { groupName: g.name, role: "lead", purpose };
        const lead = g.members.find((m) => m.role === "lead");
        return { groupName: g.name, role: "member", purpose, leadName: lead?.name, leadSessionId: lead?.sessionId };
      },
      executeTool: (fqn, args) => runtimeState.services.toolExecutor.execute(fqn, args, { agentId: "responder", instanceId: "responder", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) }),
      toolDefs: runtimeState.services.toolRegistry.listAll(),
    });
    runtimeState.services.responder.start();
  }

  // ---- B-layer: SubtaskRegistry (delegate + ticket) ----
  runtimeState.services.subtaskRegistry = new SubtaskRegistry({
    provider: () => runtimeState.services.provider as any,
    buildWorkerTools: workerToolDefs,
    executeTool: async (fqn, args) => {
      const r = await runtimeState.services.toolExecutor.execute(fqn, args, { agentId: "worker", instanceId: "delegate", emit: () => {}, getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }) });
      return { success: !!r.success, output: r.output || "", error: r.error || "" };
    },
    systemPromptFor: workerSystemPrompt,
  });
  patchT("orbloop:delegate", async (a: any) => {
    const task = (a.task as string) || "";
    if (!task) return { success: false, output: "", error: "Provide a task." };
    const extra = ((a.tools as string) || "").split(",").map((s: string) => s.trim()).filter(Boolean);
    const ticketId = runtimeState.services.subtaskRegistry!.spawn(task, extra);
    syncSubtasks();
    try{emitEngine({type:"subtask",subtasks:runtimeState.services.subtaskRegistry!.listAll().map(subtaskToNode)});}catch (e){ reportError("repl", e); }
    return { success: true, output: `Delegated → ticket ${ticketId}\nContinue your main work; check back with orbloop_poll(ticketId="${ticketId}") or orbloop_subtasks.` };
  });
  patchT("orbloop:poll", async (a: any) => {
    const s = runtimeState.services.subtaskRegistry!.poll((a.ticketId as string) || "");
    if (!s) return { success: false, output: "", error: `Unknown ticket: ${a.ticketId}` };
    const secs = s.completedAt ? ((s.completedAt - s.startedAt) / 1000).toFixed(0) : Math.round((Date.now() - s.startedAt) / 1000);
    let out = `[${s.ticketId}] ${s.status} (${secs}s, ${s.tokensUsed} tokens)`;
    if (s.result) out += `\n${s.result.slice(0, 4000)}`;
    if (s.error) out += `\nError: ${s.error}`;
    try{emitEngine({type:"subtask",subtasks:runtimeState.services.subtaskRegistry!.listAll().map(subtaskToNode)});}catch (e){ reportError("repl", e); }
    return { success: true, output: out };
  });
  patchT("orbloop:subtasks", async () => {
    const running = runtimeState.services.subtaskRegistry!.listRunning();
    if (running.length === 0) return { success: true, output: "No running subtasks." };
    return { success: true, output: running.map(s => `- ${s.ticketId}: ${s.task.slice(0, 60)} (${Math.round((Date.now() - s.startedAt) / 1000)}s)`).join("\n") };
  });
  // Wrap orbloop:notify so urgent/autonomous alerts ALSO surface as an engine
  // event → the desktop shows a WeChat-style unread dot + chime. The original OS
  // toast (PowerShell/osascript/notify-send) is preserved untouched — this only
  // adds an event on top.
  {
    const notifyOrig = runtimeState.services.toolRegistry.resolve("orbloop:notify")?.execute as ((a: any) => Promise<any>) | undefined;
    patchT("orbloop:notify", async (a: any) => {
      const r = notifyOrig ? await notifyOrig(a) : { success: false, output: "", error: "notify unavailable" };
      try { emitEngine({ type: "notify", message: String(a?.message ?? "") }); } catch  (e){ /* notify must never break */  reportError("repl", e); }
      return r;
    });
  }
  patchT("orbloop:send_message", async (a: any) => {
    if (!runtimeState.services.inbox) return { success: false, output: "", error: "Coordination not initialized." };
    const target = String(a.target || "").trim();
    const message = String(a.message || "").trim();
    if (!target || !message) return { success: false, output: "", error: "Provide both target and message." };
    const kind = noteKind({ kind: a.kind });
    const r = runtimeState.services.inbox.send(target, message, kind);
    if (r.ok) {
      try { emitEngine({ type: "peer_message", direction: "out", peerName: target, peerSessionId: target, text: message, kind }); } catch  (e){ /* best-effort */  reportError("repl", e); }
      if (runtimeState.services.myGroupContext?.role === "lead" && kind === "task" && target !== runtimeState.sessionId) runtimeState.pendingGroupFinalize = true;
    }
    return r.ok ? { success: true, output: `Message sent to ${target} (${kind}).` } : { success: false, output: "", error: r.error || "send failed" };
  });
  patchT("orbloop:ask", handleAskTool);
  // ask_user: block until the human answers a modal question (desktop engine child).
  // The delegate is wired by engine.ts; no delegate (plain CLI / test seam without
  // an engine) → graceful error so the model proceeds on its own instead of hanging.
  // Both namespace aliases must be patched — the alias objects were spread from the
  // builtin definitions and never share this execute reference.
  const askUserToolExec = async (a: any): Promise<any> => {
    if (!runtimeState.services.askUserDelegate) {
        return { success: false, output: "", error: "当前环境无法向用户弹窗提问（ask_user 仅在桌面端可用）。请基于已有信息自行决策推进，必要时改用 orbloop_notify 提醒用户。" };
    }
    let questions: AskUserQuestion[];
    try { questions = normalizeAskQuestions(a?.questions ?? a); }
    catch (e: any) { return { success: false, output: "", error: String(e?.message ?? e) }; }
    const ctx = a?.context === undefined || a.context === null ? undefined
      : typeof a.context === "string" ? a.context
        : (() => { try { return JSON.stringify(a.context); } catch { return undefined; } })();
    let outcome: AskOutcome;
    try { outcome = await askUserSerial(questions, ctx); }
    catch { return { success: false, output: "", error: "提问被中断，请基于已有信息继续推进。" }; }
    if (outcome.status === "cancelled") {
      const why = outcome.reason === "timeout"
        ? "你的提问在 10 分钟内无人应答，已超时。请基于已有信息按最佳判断继续推进；如确需用户输入，可在之后更合适的时机重新提问，不要立刻重复同样的问题。"
        : "用户取消了本次提问。请基于当前已知信息继续推进；如果确实阻塞，可在后续更合适的时机重新组织语言提问一次。";
      return { success: false, output: "", error: why };
    }
    const lines = outcome.answers.map((ans: AskUserAnswer) => `- ${ans.id}: ${ans.answer}`).join("\n");
    return { success: true, output: `用户对提问的回答：\n${lines}\n\n请据此继续。` };
  };
  patchT("orbloop:ask_user", askUserToolExec);
  patchT("claude-code:ask_user", askUserToolExec);
  patchT("orbloop:instances", async () => {
    if (!runtimeState.services.blackboard) return { success: false, output: "", error: "Coordination not initialized." };
    // Same group-visibility gate the old injected Active Instances list enforced:
    // a restricted group agent only sees its own group's instances; ungrouped
    // instances carry no groupId → excluded for isolated groups.
    const policy = currentGroupPolicy();
    const others = runtimeState.services.blackboard.list().filter((i) => policy.allowViewOthers || i.groupId === runtimeState.services.myGroupContext?.groupId);
    if (others.length === 0) return { success: true, output: "No other instances running." };
    const now = Date.now();
    const lines = others.map((i) => {
      const age = Math.round((now - (i.heartbeat || 0)) / 1000);
      const task = i.currentTask ? `, task="${i.currentTask.slice(0, 60)}"` : "";
      const last = i.state !== "reasoning" && i.lastTask ? `, last="${i.lastTask.slice(0, 60)}"${i.lastResult ? ` → ${i.lastResult.slice(0, 100)}` : ""}` : "";
      return `${i.sessionId}: ${i.name}@${i.device} [${i.state}${task}${last}, ${age}s ago]`;
    });
    return { success: true, output: lines.join("\n") };
  });
  patchT("orbloop:group_report", async (a: any) => handleGroupReport(a));
  patchT("orbloop:groups", async () => {
    const all = groups.listGroups();
    if (all.length === 0) return { success: true, output: "No agent groups exist yet." };
    const me = runtimeState.services.myGroupContext;
    const lines = all.map((g) => {
      const role = me && me.groupId === g.id ? ` (you: ${me.role})` : "";
      return `- ${g.name} (id: ${g.id})${role}: ${g.members.length} members, autonomy ${groups.groupAutonomy(g).mode}`;
    });
    return { success: true, output: lines.join("\n") };
  });
  patchT("orbloop:group_inspect", async (a: any) => {
    const gid = String(a.groupId || "").trim();
    if (!groups.GROUP_ID_RE.test(gid)) return { success: false, output: "", error: `Invalid group id: "${gid}"` };
    const g = groups.getGroup(gid);
    if (!g) return { success: false, output: "", error: `Group not found: ${gid}` };
    const purpose = groups.groupPurpose(g);
    const me = runtimeState.services.blackboard?.me()?.sessionId;
    const memberLines = g.members.map((m) => {
      const online = m.sessionId === me ? " (you)" : runtimeState.services.blackboard?.list().some((o) => o.sessionId === m.sessionId) ? " (online)" : "";
      return `- ${m.name} (id: ${m.sessionId}, role: ${m.role})${online}`;
    });
    // Bounded transcript excerpts per member (title/preview/msgCount only) — the
    // "查阅对方聊天记录" channel, gated by this tool's dangerous flag → permission modal.
    const excerpts: string[] = [];
    for (const m of g.members) {
      const s = readTranscriptSummary(dataPath("sessions", m.sessionId, "transcript.jsonl"));
      if (s.title || s.preview || s.msgCount > 0) {
        excerpts.push(`- ${m.name}: "${s.title || "…"}" — "${s.preview || "…"}" (${s.msgCount} user turns)`);
      }
    }
    const output =
      `Manifest of group "${g.name}" (id: ${g.id})\n` +
      `Purpose: ${purpose || "(none)"}\n` +
      `Members:\n${memberLines.join("\n")}\n` +
      `Transcript excerpts:\n${excerpts.length > 0 ? excerpts.join("\n") : "(none)"}`;
    return { success: true, output };
  });

  // ---- C-layer: shared WorkflowEngine with a REAL onDelegate (isolated workers) ----
  runtimeState.services.workflowEngine = new WorkflowEngine(runtimeState.services.bus, runtimeState.sessionId, {
    onDelegate: realOnDelegate,
    onRender: (t) => { ln(`  ${A.D}${t}${A.R}`); },
  });
  patchT("orbloop:run_recipe", async (a: any) => {
    const trigger = (a.recipe as string) || "";
    // Reload so a workflow the user just built (desktop 自建) is runnable right away.
    try { runtimeState.services.workflowRegistry?.reload(process.cwd()); } catch  (e){ /* never break a run */  reportError("repl", e); }
    const wf = runtimeState.services.workflowRegistry?.getByTrigger(trigger.startsWith("/") ? trigger : `/${trigger}`);
    if (!wf || !runtimeState.services.workflowEngine) return { success: false, output: "", error: `Recipe not found: ${trigger}` };
    let flags: Record<string, string | boolean> = {};
    try { flags = (a.args as string) ? JSON.parse(a.args as string) : {}; } catch  (e){ /* ignore malformed args */  reportError("repl", e); }
    const parsed = { command: wf.definition.trigger, args: [], flags, raw: wf.definition.trigger };
    const r = await runtimeState.services.workflowEngine.invoke(wf.definition, parsed);
    const lines = r.steps.map((s, i) => `Step ${i + 1} [${s.status}] ${s.name}\n  ${(s.result?.summary || s.error || "").slice(0, 300)}`);
    const last = r.sharedState[`steps[${r.steps.length - 1}].output.summary`] as string | undefined;
    return {
      success: r.status === "completed",
      output: `Recipe ${wf.definition.name} → ${r.status}\n${lines.join("\n")}${last ? `\n\nFinal:\n${last.slice(0, 2000)}` : ""}`,
    };
  });

  // ---- Wire previously dead modules ----
  // 1. Hooks system — enables plugins and extensibility
  runtimeState.services.hookRegistry = new HookRegistry();
  try {
    const pl = new PluginLoader(runtimeState.services.hookRegistry);
    const loaded = pl.loadAll(runtimeState.services.config.plugins ?? []);
    if (loaded > 0) ln(`  ${A.m}🔌${A.R} ${loaded} plugin(s) loaded`);
  } catch (e: any) { process.stderr.write(`[PluginLoader] ${e?.message ?? e}\n`); }
  // 2. JIT Permissions — enhanced security tokens
  runtimeState.services.jitPermissions = new JitPermissionManager();
  // 3. Task Registry — tracks parent-child task relationships
  runtimeState.services.taskRegistry = new TaskRegistry();
  // 4. Prompt History — arrow-key navigation
  runtimeState.services.promptHistory = new PromptHistory();
  // 5. Bash Sandbox — safe command execution (workspace-aware; a workspace change restarts the engine)
  runtimeState.services.bashSandbox = createBashSandbox();
  setBashClassifier((cmd, cwd) => runtimeState.services.bashSandbox.classifyCommand(cmd, cwd));
  configureBashRuntime({
    enabled: runtimeState.services.config.virtualization?.bash?.enabled !== false,
    timeoutMs: runtimeState.services.config.virtualization?.bash?.timeoutMs,
  });
  // 6. Virtual Filesystem — workspace isolation
  runtimeState.services.virtualFS = new VirtualFileSystem(process.cwd());
  // 7. Compaction Cache — prompt caching optimization
  runtimeState.services.compactionCache = new CompactionCache();
  // 8. Hook invocation wrappers for tool execution
  const origExecute = runtimeState.services.toolExecutor.execute.bind(runtimeState.services.toolExecutor);
  runtimeState.services.toolExecutor.execute = async (fqn: string, args: any, ctx: any) => {
    await runtimeState.services.hookRegistry.run("pre-tool-execute", { fqn, args, agentId: ctx.agentId });
    if (fqn.includes(":bash")) await runtimeState.services.hookRegistry.run("pre-bash-execute", { command: args.command });
    if (fqn.includes(":write")) await runtimeState.services.hookRegistry.run("pre-file-write", { path: args.path });
    // JIT permission enforcement: tools granted via askPermission carry a signed token.
    // No token (never prompted, e.g. non-dangerous tools) → pass through unchanged.
    // A wildcard token only applies where its grant actually reaches (issue #59:
    // write/edit/rm/bash are excluded unless the token says otherwise).
    const wildcardToken = jitTokenByTool.get("*");
    const token = jitTokenByTool.get(fqn)
      || (wildcardToken && wildcardGrantCovers(fqn, wildcardToken.excludedTools) ? wildcardToken : undefined);
    if (token) {
      const v = runtimeState.services.jitPermissions.validate(token.tokenId, fqn);
      if (!v.valid) {
        jitTokenByTool.delete(fqn);
        return { success: false, output: "", error: `Permission denied: ${v.reason}` };
      }
    }
    const result = await origExecute(fqn, args, ctx);
    await runtimeState.services.hookRegistry.run("post-tool-result", { fqn, result, agentId: ctx.agentId });
    return result;
  };
  // MCP server connections
  const mcpConfigs = (runtimeState.services.config as any).mcpServers || [];
  const mcpResults = new McpResultStore();
  let mcpReaderRegistered = false;
  for (const sc of mcpConfigs) {
    try {
      const client = new McpClient(sc);
      await client.connect();
      if (!mcpReaderRegistered) {
        mcpReaderRegistered = true;
        runtimeState.services.toolRegistry.register({
          fqn: MCP_READ_RESULT_FQN,
          description: MCP_READ_RESULT_DESCRIPTION,
          parameters: MCP_READ_RESULT_PARAMETERS,
          defaultVisibility: "Worker", dangerous: false, source: "mcp",
          execute: async (args: any) => readMcpResultPage(mcpResults, args?.result_id, args?.offset),
        });
      }
      const tools = client.tools;
      for (const t of tools) {
        runtimeState.services.toolRegistry.register({
          fqn: `mcp:${sc.name}:${t.name}`,
          description: sanitizeMcpDescription(sc.name, t.description || `MCP tool: ${t.name}`),
          parameters: (t.inputSchema?.properties ? Object.entries(t.inputSchema.properties as Record<string,any>).map(([k,v]:[string,any]) => ({name:k,type:v.type||"string",description:v.description||"",required:(t.inputSchema?.required as string[])?.includes(k)||false})) : []),
          defaultVisibility: "Worker", dangerous: mcpToolDangerous(sc), source: "mcp",
          execute: async (args: any) => {
            try {
              const r = await client.callTool({ name: t.name, arguments: args });
              return { success: true, output: formatMcpResultForTool(sc.name, t.name, r, mcpResults) };
            } catch (e: any) {
              return { success: false, output: "", error: sanitizeMcpDescription(sc.name, String(e?.message ?? e)) };
            }
          },
        });
      }
      ln(`${A.g}MCP:${sc.name}${A.R} ${A.D}(${tools.length} tools, ${mcpServerTrustLabel(sc)})${A.R}`);
    } catch (e: any) { /* MCP server not available */  reportError("repl", e); }
  }
  runtimeState.services.skillInstaller=new SkillInstaller();

  runtimeState.services.lifecycle=new AgentLifecycleManager(runtimeState.services.bus,runtimeState.sessionId);runtimeState.services.agentRegistry=new AgentRegistry(runtimeState.services.bus,runtimeState.services.lifecycle,runtimeState.sessionId,runtimeState.services.transcript);
  runtimeState.services.skillRegistry=new SkillRegistry(runtimeState.services.bus,runtimeState.sessionId);await runtimeState.services.skillRegistry.discover(runtimeState.services.config,process.cwd());runtimeState.services.allContracts=runtimeState.services.skillRegistry.getAllContracts();
  for(const c of runtimeState.services.allContracts)runtimeState.services.agentRegistry.registerContract(c);
  runtimeState.services.blackboard?.setExtras({ skills: runtimeState.services.allContracts.map((c:any)=>c.identity.name) });
  runtimeState.services.workflowRegistry=new WorkflowRegistry(runtimeState.services.allContracts);runtimeState.services.workflowRegistry.discover(process.cwd());
  runtimeState.services.slashParser=new SlashParser(runtimeState.services.workflowRegistry);
  const coord=runtimeState.services.agentRegistry.spawn("builtin:coordinator:v1");if(coord){runtimeState.services.agentRegistry.activate(coord.instanceId);runtimeState.activeAgents=1;}

  // WeChat is deliberately NOT started inline here. The old path reused this
  // CLI's writable queryLoop without installing the one-way read-only latch, so
  // an external WeChat message could drive write/bash tools. WeChat now runs
  // only through the dedicated read-only entry: `npm run wechat`
  // (src/wechat-bot.ts -> createWechatSharedRuntime -> lockHeadlessToolset).
  if (!ENGINE_MODE && process.env["WECHAT_CORP_ID"] && process.env["WECHAT_TOKEN"]) {
    ln(`${A.y}WeChat credentials detected but not started: run \`npm run wechat\` (dedicated read-only entry).${A.R}`);
  }
  // The old "Coordinator: … | Worker: …" and "Tools: … | Skills: … | Project: …"
  // lines are gone from the first screen: the model pair is the dim status line
  // above, and all three counts live in /status.
  // Resume mode — supports partial ID matching
  const cliArgs = process.argv.slice(2);
  const isContinue = cliArgs[0] === "continue";
  const resumeIdArg = isContinue ? (process.env.ORBLOOP_SESSION_ID || cliArgs[1]) : cliArgs[1];
  if ((cliArgs[0] === "resume" || isContinue) && cliArgs[1] && isValidSessionId(resumeIdArg || "")) {
    let rid = String(resumeIdArg ?? "");
    const sessionsDir = dataPath("sessions");
    // If partial ID, find full match
    if (!fexists(join(sessionsDir, rid, "meta.json"))) {
      try {
        const matches = readdirSync(sessionsDir).filter(d => d.startsWith(rid) && fexists(join(sessionsDir, d, "meta.json"))).sort().reverse();
        if (matches.length > 1) {
          ln(`${A.y}⚠ Multiple sessions match "${rid}":${A.R}`);
          for (const m of matches.slice(0, 5)) ln(`  ${A.D}  ${m}${A.R}`);
          ln(`${A.y}Resuming newest: ${matches[0]}${A.R}`);
        }
        if (matches.length > 0) rid = matches[0];
      } catch  (e){ reportError("repl", e); }
    }
    // Prefer transcript replay (resumeSession) — rebuilds messages from the event log
    let resumed = false;
    try {
      const rr = resumeSession(rid, sessionsDir, process.cwd());
      if (rr.success) {
        runtimeState.conversationHistory.length = 0;
        runtimeState.conversationHistory.push(...rr.messages);
        sanitizeConversationHistory();
        applyRunState(rid);
        for (const w of rr.warnings) ln(`${A.y}⚠ ${w}${A.R}`);
        for (const f of rr.externalChanges.slice(0, 5)) ln(`  ${A.D}· ${f}${A.R}`);
        ln(`${A.g}✓ ${isContinue ? "Continued" : "Resumed"}: ${rid.slice(0, 20)} (transcript)${A.R}`);
        resumed = true;
        runtimeState.resumeNoticePending = runtimeState.conversationHistory.length > 0;
      }
    } catch  (e){ /* fall back below */  reportError("repl", e); }
    // Fallback: legacy session-state.json
    if (!resumed) {
      const sp = join(sessionsDir, rid, "session-state.json");
      if (fexists(sp)) {
        try {
          const s = JSON.parse(readFileSync(sp, "utf-8"));
          if (s.conversationHistory && s.conversationHistory.length > 0) {
            const lastMsgs = s.conversationHistory.slice(-5);
            if (lastMsgs.some((m: any) => m.role === "assistant" && m.toolCalls?.length > 0)) {
              ln(`${A.y}⚠ This session has unfinished work.${A.R}`);
            }
            runtimeState.conversationHistory.push(...s.conversationHistory);
          }
          if (s.userInputs) { for (const inp of s.userInputs) { runtimeState.userInputs.push(inp); runtimeState.conversationHistory.push({ role: "user", content: inp }); } }
          sanitizeConversationHistory();
          applyRunState(rid);
          ln(`${A.g}✓ ${isContinue ? "Continued" : "Resumed"}: ${rid.slice(0, 20)}${A.R}`);
          runtimeState.resumeNoticePending = runtimeState.conversationHistory.length > 0;
        } catch { ln(`${A.y}⚠ Could not restore${A.R}`); }
      } else { ln(`${A.y}⚠ Session not found${A.R}`); }
    }
  } else if ((cliArgs[0] === "resume" || isContinue) && cliArgs[1]) {
    ln(`${A.y}⚠ Invalid session id: ${resumeIdArg || ""}${A.R}`);
  }
  // After a resume/restore, estimate occupancy over the restored conversation so
  // the CLI status bar (and the boot context event the desktop emits) reflect the
  // real usage right away instead of reading 0 until the first LLM usage chunk.
  if (runtimeState.conversationHistory.length > 0) {
    const win = effectiveCoordCtxWin();
    runtimeState.ctxUsage = Math.min(1, estimateTokenCount(runtimeState.conversationHistory as any) / win);
  }
  // File-index warm-up: bind this session's transcript and consume it once, so
  // historical write/edit/read TOOL_CALLs seed the "files in this conversation"
  // list from byte 0 (an empty session costs one stat). Live tools keep it fresh.
  try { scanSessionTranscript(runtimeState.sessionId, sess.paths.transcriptPath); } catch  (e){ /* index is best-effort */  reportError("repl", e); }
  status("idle");

  // Hot-reload config
  startConfigWatching(() => {
    try {
      const newCfg = loadConfig();
      const newCoord = resolveModel(newCfg, "builtin:coordinator", "Coordinator");
      ln(`${A.g}⚡ Config changed on disk (restart to apply): ${newCoord.provider.name}/${newCoord.model}${A.R}`);
    } catch  (e){ /* keep old values */  reportError("repl", e); }
  }, process.cwd());
  // Auto-update check — fired in the background, never awaited: startup must not
  // sit on the network, and the answer is only ever shown on a line drawn at
  // idle (the status bar) or in /status, so it cannot land inside a prompt the
  // user is typing. Interactive terminals only: a piped/scripted run has nobody
  // watching a status bar, and an open socket would also hold the event loop
  // open after stdin hits EOF (see drainAndExit). ORBLOOP_SKIP_UPDATE_CHECK=1
  // skips the request entirely; the desktop ships its own updater, so engine
  // mode skips it too.
  if (!ENGINE_MODE && process.stdin.isTTY && updateCheckEnabled()) {
    void checkLatestRelease(VERSION)
      .then((tag) => { if (tag) runtimeState.updateNotice = `↑ ${tag}`; })
      .catch((e) => reportError("update-check", e));
  }

  return {
    sessionId: runtimeState.sessionId,
    config: runtimeState.services.config,
    query: async (input: string, source?: "user" | "autonomous") => {
      const outcome = await enqueueQuery(input, source ?? "user");
      return outcome.status === "completed" ? outcome.text : "";
    },
    completions: (prefix: string) => runtimeState.services.slashParser.getCompletions(prefix),
    abort: () => {
      // Mirror the REPL's Ctrl+C: stop the LLM call and any running tools.
      runtimeState.globalLoopAborted = true;
      try { runtimeState.abortCurrent?.(); } catch  (e){ reportError("repl", e); }
      try { runtimeState.toolAbortGlobal?.(); } catch  (e){ reportError("repl", e); }
      runtimeState.abortCurrent = null;
      runtimeState.toolAbortGlobal = null;
    },
    queryMemory: (q: string, limit = 5) => runtimeState.services.memoryStorage?.query(q, limit) ?? [],
    history: () =>
      runtimeState.conversationHistory
        .filter((m: any) => m && typeof m.content === "string" && m.content.length > 0)
        .map((m: any) => ({ role: m.role, content: m.content, toolCallId: m.toolCallId, name: m.name ?? m.toolName, fqn: m.fqn, success: m.success, usage: m.usage })),
    persistentUsage: () => ({ cumulative: runtimeState.persistentUsage.cumulative, last: runtimeState.persistentUsage.last }),
    syncGroupContext: () => syncGroupContext(),
    setInstanceName: (name: string) => setInstanceName(name),
    gitStatus: () => {
      if (!runtimeState.services.git) runtimeState.services.git = new GitIntegration(process.cwd());
      return runtimeState.services.git.getStatusStructured();
    },
    gitFileDiff: (file: string) => {
      if (!runtimeState.services.git) runtimeState.services.git = new GitIntegration(process.cwd());
      return runtimeState.services.git.getFileDiff(file);
    },
    gitCommit: (message: string) => {
      if (!runtimeState.services.git) runtimeState.services.git = new GitIntegration(process.cwd());
      return runtimeState.services.git.commitAll(message);
    },
    gitPush: () => {
      if (!runtimeState.services.git) runtimeState.services.git = new GitIntegration(process.cwd());
      return runtimeState.services.git.pushAll();
    },
    gitInit: () => {
      if (!runtimeState.services.git) runtimeState.services.git = new GitIntegration(process.cwd());
      return runtimeState.services.git.initRepo();
    },
  };
}

function runRepl(): void {
  const rl = readline.createInterface({
    input: process.stdin, output: process.stdout, terminal: true,
    history: runtimeState.userInputs.slice(-100), // persist across queries
    completer: (line: string) => {
      const hits: string[] = [];
      // Commands
      const cmds = ["/help","/memory","/sessions","/resume","/skills","/install","/checkpoint","/switch","/diff","/metrics","/debug","/instances","/groups","/group-sync","/send","/clear","/exit","/quit"];
      if (line.startsWith("/")) {
        for (const c of cmds) if (c.startsWith(line)) hits.push(c);
      }
      // Tool names
      const tools = runtimeState.services.toolRegistry?.listAll().map((t:any) => t.fqn.replace(/:/g,"_")) || [];
      for (const t of tools) if (t.startsWith(line)) hits.push(t);
      // File paths
      try {
        const dir = line.includes("/") || line.includes("\\") ? line.replace(/[/\\][^/\\]*$/, "") || "." : ".";
        const prefix = line.includes("/") || line.includes("\\") ? line.replace(/.*[/\\]/, "") : line;
        const entries = readdirSync(dir, { withFileTypes: true }).slice(0, 30);
        for (const e of entries) {
          if (e.name.startsWith(prefix) && !e.name.startsWith(".")) {
            hits.push((dir === "." ? "" : dir + (dir.endsWith("/")||dir.endsWith("\\")?"":"/")) + e.name + (e.isDirectory() ? "/" : ""));
          }
        }
      } catch  (e){ reportError("repl", e); }
      return [hits.slice(0, 20), line];
    },
  });
  runtimeState.services._mainRl = rl;
  rl.setPrompt(`${A.bl}${A.B}◇${A.R} ${A.D}You${A.R} ${A.B}>${A.R} `);
  // No prompt once stdin is gone — otherwise piped runs print a trailing "You >"
  // after the last answer.
  const prompt = () => { if (!eofGuard.eofSeen()) rl.prompt(); };
  prompt();
  // EOF (Ctrl+D in a TTY, or the pipe ending) surfaces as readline "close", not
  // as an input line. Without this the process lived on bootstrap's timers
  // (memory consolidation / heartbeat) and had to be killed by hand.
  rl.on("close", () => { eofGuard.onEof(); });
  rl.on("line",async(line:string)=>{

    if(runtimeState.isExiting)return; // session-end summary in progress → ignore further input
    const input=line.trim();
    if(!input){prompt();return;}
    if(input.startsWith("/")){runtimeState.services.promptHistory.add(input, runtimeState.sessionId);const h=await slash(input);status("idle");prompt();if(h)return;}
    await runUserTurn(input);
  });
  rl.on("SIGINT", ()=>{
    // Session-end summary in progress → second Ctrl+C exits immediately
    if(runtimeState.isExiting){process.exit(0);return;}
    // Priority 1: Abort running tool (bash, etc.)
    if(runtimeState.toolAbortGlobal){
      runtimeState.globalLoopAborted = true;
      ln(`\n  ${A.y}⟳ Killing running command...${A.R}`);
      runtimeState.toolAbortGlobal(); runtimeState.toolAbortGlobal=null;
      (rl as any).line="";(rl as any).cursor=0;process.stdout.write("\r\x1b[K");
      status("idle");rl.prompt();return;
    }
    // Priority 2: Abort LLM call
    if(runtimeState.abortCurrent){
      runtimeState.globalLoopAborted=true;
      ln(`\n  ${A.y}⟳ Interrupted — stopping...${A.R}`);
      runtimeState.abortCurrent();runtimeState.abortCurrent=null;
      (rl as any).line="";(rl as any).cursor=0;process.stdout.write("\r\x1b[K");
      status("idle");rl.prompt();return;
    }
    // If main readline is paused (waiting for permission), resume it — don't exit
    if (runtimeState.services._mainRl && (runtimeState.services._mainRl as any).paused) {
      runtimeState.services._mainRl.resume();
      process.stdout.write("\r\x1b[K");
      status("idle"); runtimeState.services._mainRl.prompt(); return;
    }
    // Nothing to abort → save and exit
    saveSessionAndExit();
  });
}
// Boot only when run directly. ORBLOOP_TEST also skips boot so tests can
// import this module and drive queryLoop through the seam below. Under
// ORBLOOP_ENGINE the desktop child entry (src/engine.ts) drives bootstrap
// itself — running repl.ts under ENGINE=1 is a mistake, so say so instead of
// silently hanging.
if (process.env.ORBLOOP_ENGINE === "1") {
  if (process.env.ORBLOOP_TEST !== "1" && process.env.ORBLOOP_EMBEDDED !== "1") {
    process.stderr.write("ORBLOOP_ENGINE=1: use 'npx tsx src/engine.ts' as the engine entry point\n");
  }
} else if (process.env.ORBLOOP_TEST !== "1" && process.env.ORBLOOP_NO_BOOT !== "1") {
  main().catch(e=>{console.error(A.r+"Fatal:"+A.R,e);process.exit(1);});
}

// ---- Test seam (ORBLOOP_TEST=1) ----
// Exposes the loop internals so tests/loop.test.ts can inject a fake provider
// + tools and drive the REAL queryLoop. Production behavior is unchanged.
if (process.env.ORBLOOP_TEST === "1") {
  (globalThis as any).__orbloopTest = {
    queryLoop,
    enqueueQuery,
    state() { return runtimeState; },
    resetRuntimeState() { Object.assign(runtimeState, createRuntimeState()); return runtimeState; },
    // Issue #3: drive the mid-turn user interrupt from a test.
    pushUserInterrupt(text: string) {
      return parkUserInterrupt(runtimeState.services.userInterrupt, text);
    },
    clearUserInterrupt() { drainUserInterrupt(runtimeState.services.userInterrupt); },
    // The REPL's per-line path, plus the turn-closing calls it uses, so a test
    // can count them (a parked message must close nothing).
    runUserTurn(input: string) { return runUserTurn(input); },
    // Issue #113: drive the turn's auto-commit directly — a non-repo directory
    // must commit nothing and print nothing; a repo keeps committing.
    autoCommitTurnProgress(input: string) { return autoCommitTurnProgress(input); },
    setTurnClose(hooks: { save(): void; status(state: string): void; prompt(): void } | null) {
      turnClose = hooks ?? defaultTurnClose;
    },
    setDeps(d: any) {
      if (d.provider !== undefined) runtimeState.services.provider = d.provider;
      if (d.toolRegistry !== undefined) runtimeState.services.toolRegistry = d.toolRegistry;
      if (d.toolExecutor !== undefined) runtimeState.services.toolExecutor = d.toolExecutor;
      if (d.memoryStorage !== undefined) runtimeState.services.memoryStorage = d.memoryStorage;
      if (d.workflowRegistry !== undefined) runtimeState.services.workflowRegistry = d.workflowRegistry;
      if (d.checkpointManager !== undefined) runtimeState.services.checkpointManager = d.checkpointManager;
      if (d.bus !== undefined) runtimeState.services.bus = d.bus;
    },
    resetHistory() { runtimeState.conversationHistory.length = 0; runtimeState.userInputs.length = 0; runtimeState.ctxUsage = 0; runtimeState.tokenRate = 0; runtimeState.globalLoopAborted = false; runtimeState.coordCtxWin = 0; runtimeState.lastCompressionEvents = []; runtimeState.lastPromptTokens = 0; runtimeState.promptOverflowWarned = false; runtimeState.activeGoal = ""; runtimeState.activeGoalSession = ""; runtimeState.goalRow = null; runtimeState.lastPrefixHash = ""; runtimeState.lastEnvironmentHash = ""; runtimeState.resumeNoticePending = false; },
    history() { return runtimeState.conversationHistory; },
    lastPrefixHash() { return runtimeState.lastPrefixHash; },
    lastCompressionEvents() { return runtimeState.lastCompressionEvents; },
    setCtxWin(n: number) { runtimeState.coordCtxWin = n; },
    setCompressionEnabled(v: boolean) { runtimeState.compressionEnabled = !!v; },
    setCoord(temp: number, maxTok: number) { runtimeState.coordTemp = temp; runtimeState.coordMaxTok = maxTok; },
    setThinking(mode: ThinkingMode) { runtimeState.coordThinking = mode; },
    setSessionId(id: string) { runtimeState.sessionId = id; },
    setInbox(ib: any) { runtimeState.services.inbox = ib; },
    setTranscript(t: any) { runtimeState.services.transcript = t; },
    setBlackboard(bb: any) { runtimeState.services.blackboard = bb; },
    setGroupContext(ctx: any) { runtimeState.services.myGroupContext = ctx; },
    setPendingWakePeers(peers: any[]) { runtimeState.pendingWakePeers = peers; },
    setPendingGroupFinalize(v: boolean) { runtimeState.pendingGroupFinalize = !!v; },
    pendingGroupFinalize() { return runtimeState.pendingGroupFinalize; },
    setAutonomyRunner(r: any) { autonomy.setRunner(r); },
    autonomyTick() { autonomy.tick(); },
    setAutoVerify(fn: any) { runtimeState.services.autoVerifyFn = typeof fn === "function" ? fn : autoVerify; },
    workerToolNames() { return workerToolDefs().map((t: any) => String(t.name)); },
    writeMetricsNow() { writeCurrentMetrics(); },
    interruptLLM() { runtimeState.abortCurrent?.(); },
    setPermissionMode(mode: any) {
      runtimeState.permissionMode = normalizePermissionMode(mode);
      runtimeState.permissionCache.clear();
      jitTokenByTool.clear();
    },
    permissionMode() { return runtimeState.permissionMode; },
    askTool(a: any) { return handleAskTool(a); },
    askBudget() {
      return {
        total: askBudget.total,
        byTarget: Object.fromEntries(askBudget.byTarget),
        max: MAX_ASKS_PER_TURN,
        perTarget: MAX_ASKS_PER_TARGET_PER_TURN,
      };
    },
    seedAskBudget(total: number, target?: string) {
      askBudget.total = total;
      askBudget.byTarget.clear();
      if (target) askBudget.byTarget.set(target, 1);
    },
    resetAskBudget() { resetAskTurnBudget(askBudget); },
    resetAskState() { recentAsks.clear(); resetAskTurnBudget(askBudget); },
    resetAutonomyState() {
      runtimeState.services.lastMessageWakeAt = 0;
      runtimeState.services.lastPatrolAt = 0;
      runtimeState.services.lastAutoAt = 0;
      runtimeState.services.autonomyTurnTimes = [];
      runtimeState.services.lastChangeFp = "";
      runtimeState.pendingWakePeers = [];
      runtimeState.pendingGroupFinalize = false;
      runtimeState.groupReportCalledThisTurn = false;
    },
    groupReport(a: any) { return handleGroupReport(a); },
    loadSkill(a: any, installer?: any) { return handleLoadSkill(a, installer); },
    sanitizeToolOutput(output: string, fqn?: string, opts?: { args?: Record<string, unknown> }) { return sanitizeToolOutput(output, fqn, opts); },
    applyRunState(sid: string) { applyRunState(sid); },
    activeGoal() { return runtimeState.activeGoal; },
    activeGoalSession() { return runtimeState.activeGoalSession; },
    todos() { return runtimeState.todoList; },
    slash(input: string) {
      if (!runtimeState.services.slashParser) runtimeState.services.slashParser = new SlashParser({} as any); // test seam only
      return slash(input);
    },
    saveSessionState() { saveSessionState(); },
    setTodos(list: any[]) { runtimeState.todoList = list; },
    telemetry() { return telemetry; },
  };
}
