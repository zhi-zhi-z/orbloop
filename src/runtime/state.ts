// =============================================================================
// Explicit runtime state — Phase 5c/8: domain-typed state + separate typed
// bootstrap services. This module is a PURE factory/type module: it no longer
// owns a live singleton or reset helper. repl.ts is the composition root that
// creates the live instance and fills `services` in bootstrap(); extracted
// modules receive state/context explicitly.
//
// createRuntimeState() produces an unready state (services null). The
// composition-root boundary cast lives in repl.ts, not here.
// =============================================================================

import { autoVerify } from "../verify/auto-verify.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolExecutor } from "../tools/executor.js";
import type { WorkflowRegistry } from "../workflows/registry.js";
import type { WorkflowEngine } from "../orchestration/workflow-engine.js";
import type { SubtaskRegistry } from "../orchestration/subtasks.js";
import type { PlanItem } from "../orchestration/task-tree.js";
import type { TaskRegistry } from "../orchestration/task-registry.js";
import type { SlashParser } from "../cli/slash-parser.js";
import type { SkillInstaller } from "../cli/skill-installer.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { JitPermissionManager } from "../security/jit-permissions.js";
import type { DebugServer } from "../observability/debug-server.js";
import type { Blackboard } from "../coordination/blackboard.js";
import type { Inbox } from "../coordination/inbox.js";
import type { Responder } from "../coordination/responder.js";
import type { WakePeer } from "../coordination/auto-receipt.js";
import type { AgentContract } from "../types/agents.js";
import type { OrbloopConfig } from "../types/config.js";
import type { FormattedMessage } from "../types/messages.js";
import type { TokenUsage } from "../types/session.js";
import type { LlmProvider } from "../llm/provider.js";
import type { EventBus } from "../bus/event-bus.js";
import type { TranscriptWriter } from "../session/transcript.js";
import type { MemoryStorage } from "../memory/storage.js";
import type { MemoryExtractor } from "../memory/extractor.js";
import type { ProjectIndexer, ProjectIndex } from "../project/indexer.js";
import type { CheckpointManager } from "../session/checkpoint.js";
import type { AgentLifecycleManager } from "../agents/lifecycle.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { GitIntegration } from "../project/git.js";
import type { HookRegistry } from "../hooks/registry.js";
import type { PromptHistory } from "../tui/history.js";
import type { BashSandbox } from "../virtualization/bash-sandbox.js";
import type { VirtualFileSystem } from "../virtualization/filesystem.js";
import type { CompactionCache } from "../context/compaction-cache.js";
import type { CompressionEvent } from "../context/compressor.js";
import type { CostState } from "./cost.js";
import type * as groups from "../coordination/groups.js";
import type { Interface as ReadlineInterface } from "node:readline";

/** Per-turn control state shared by queryLoop and the tool-batch module. */
export interface TurnState {
  finishRequested: boolean;
  finishSummary: string;
  finishStatus: string;
  verifyFailures: number;
  verifyStepKey: string;
}

export function createTurnState(init?: Partial<TurnState>): TurnState {
  return {
    finishRequested: false,
    finishSummary: "",
    finishStatus: "done",
    verifyFailures: 0,
    verifyStepKey: "",
    ...(init ?? {}),
  };
}

interface ActiveAgent {
  id: string;
  type: string;
  task: string;
  startedAt: number;
  tokens: number;
}

type AutonomyRunner = (input: string, opts?: { source?: "user" | "autonomous" }) => void;
type PermissionDelegate = (toolName: string, args: Record<string, unknown>, caution?: string, explicitOnly?: boolean, confirmAll?: boolean) => Promise<boolean | "session" | "all">;
type AskUserDelegate = (questions: any[], context?: string) => Promise<any>;

interface PersistentUsageState {
  cumulative: (TokenUsage & { cacheHitTokens?: number; cacheMissTokens?: number }) | null;
  last: (TokenUsage & { cacheHitTokens?: number; cacheMissTokens?: number }) | null;
  cost: CostState;
}

// ---- state domains (non-service mutable state) ----

interface ConversationState {
  conversationHistory: FormattedMessage[];
  userInputs: string[];
  todoList: PlanItem[];
  activeGoal: string;
  activeGoalSession: string;
  goalRow: FormattedMessage | null;
  lastPrefixHash: string;
  /** Content hash of the environment-context message currently in history, so an
   *  unchanged permission boundary is not re-sent every turn. */
  lastEnvironmentHash: string;
  /** True only when this process restored a previous session; consumed by the
   *  first prompt build so an ordinary long conversation is not mislabeled. */
  resumeNoticePending: boolean;
  activeAgentList: ActiveAgent[];
}

interface LoopControlState {
  pendingWakePeers: WakePeer[];
  pendingGroupFinalize: boolean;
  groupReportCalledThisTurn: boolean;
  abortCurrent: (() => void) | null;
  toolAbortGlobal: (() => void) | null;
  /** Fingerprint of the tool call that hit `repetitive_hard_stop` last turn. */
  stuckToolFingerprint: string;
  /** Turns since that stop, 0 = unknown/cleared. A stuck fingerprint stops
   *  being treated as "the call I must block" after a couple of turns, so an
   *  old memory never becomes a permanent tool block. */
  stuckToolTurnsAgo: number;
  globalLoopAborted: boolean;
  mainQueryActive: boolean;
  _queryQueue: Promise<unknown>;
}

interface PermissionState {
  permissionMode: "ask" | "accept-edits" | "bypass";
  permissionCache: Set<string>;
  _permChain: Promise<unknown>;
}

interface AccountingState {
  activeAgents: number;
  tokenRate: number;
  ctxUsage: number;
  coordTemp: number;
  coordMaxTok: number;
  coordThinking: string;
  coordCtxWin: number;
  lastCompressionEvents: CompressionEvent[];
  /** Provider-reported `usage.prompt_tokens` from the most recent completed LLM
   *  call (0 = none yet). Used as a floor for the pre-call compression gate so
   *  local estimation is never the only input. Cleared after a compression
   *  pass, because the anchor then describes the pre-compression context. */
  lastPromptTokens: number;
  /** One-shot latch for the "prompt usage exceeds the model window" warning. */
  promptOverflowWarned: boolean;
  compressionEnabled: boolean;
  autoLearnEnabled: boolean;
  sessionAutoLearnEnabled: boolean;
  persistentRole: string | undefined;
  persistentUsage: PersistentUsageState;
  _askChain: Promise<unknown>;
}

interface RuntimeIdentity {
  model: string;
  /** Worker-tier model resolved at boot — /status names it; the banner does not. */
  workerModel: string;
  sessionId: string;
  instanceName: string;
  isExiting: boolean;
  /** `↑ v1.25.15` once a background check found a newer release; else null. */
  updateNotice: string | null;
}

// ---- bootstrap services / config / connectors ----

interface RuntimeServices {
  autoVerifyFn: typeof autoVerify | null;
  engineSink: ((ev: any) => void) | null;
  autonomyRunner: AutonomyRunner | null;
  backgroundTaskBusy: boolean;
  autonomyTimer: ReturnType<typeof setInterval> | null;
  lastAutoAt: number;
  lastPatrolAt: number;
  lastChangeFp: string;
  lastMessageWakeAt: number;
  autonomyTurnTimes: number[];
  permissionDelegate: PermissionDelegate | null;
  askUserDelegate: AskUserDelegate | null;
  config: OrbloopConfig | null;
  provider: LlmProvider | null;
  bus: EventBus | null;
  transcript: TranscriptWriter | null;
  memoryStorage: MemoryStorage | null;
  memoryExtractor: MemoryExtractor | null;
  projectIndexer: ProjectIndexer | null;
  checkpointManager: CheckpointManager | null;
  skillRegistry: SkillRegistry | null;
  workflowRegistry: WorkflowRegistry | null;
  toolRegistry: ToolRegistry | null;
  toolExecutor: ToolExecutor | null;
  subtaskRegistry: SubtaskRegistry | null;
  workflowEngine: WorkflowEngine | null;
  lifecycle: AgentLifecycleManager | null;
  agentRegistry: AgentRegistry | null;
  allContracts: AgentContract[];
  slashParser: SlashParser | null;
  skillInstaller: SkillInstaller | null;
  projectIndex: ProjectIndex | null;
  _mainRl: ReadlineInterface | null;
  git: GitIntegration | null;
  debugServer: DebugServer | null;
  blackboard: Blackboard | null;
  inbox: Inbox | null;
  responder: Responder | null;
  myGroupContext: groups.Membership | null;
  hookRegistry: HookRegistry | null;
  jitPermissions: JitPermissionManager | null;
  taskRegistry: TaskRegistry | null;
  promptHistory: PromptHistory | null;
  bashSandbox: BashSandbox | null;
  virtualFS: VirtualFileSystem | null;
  compactionCache: CompactionCache | null;
  /** Issue #3: a user message typed while a turn is running is parked here
   *  and surfaced to the model before its next call. */
  userInterrupt: import("./user-interrupt.js").UserInterruptState;
}

/** Services that bootstrap() guarantees before any query/slash/tool execution. */
interface ReadyRuntimeServices extends Omit<RuntimeServices,
  "autoVerifyFn" | "config" | "provider" | "bus" | "transcript" | "memoryStorage" | "memoryExtractor"
  | "projectIndexer" | "checkpointManager" | "skillRegistry" | "workflowRegistry" | "toolRegistry"
  | "toolExecutor" | "lifecycle" | "agentRegistry" | "slashParser" | "skillInstaller"
  | "hookRegistry" | "jitPermissions" | "taskRegistry" | "promptHistory" | "bashSandbox" | "virtualFS" | "compactionCache" | "userInterrupt"> {
  autoVerifyFn: typeof autoVerify;
  config: OrbloopConfig;
  provider: LlmProvider;
  bus: EventBus;
  transcript: TranscriptWriter;
  memoryStorage: MemoryStorage;
  memoryExtractor: MemoryExtractor;
  projectIndexer: ProjectIndexer;
  checkpointManager: CheckpointManager;
  skillRegistry: SkillRegistry;
  workflowRegistry: WorkflowRegistry;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  lifecycle: AgentLifecycleManager;
  agentRegistry: AgentRegistry;
  slashParser: SlashParser;
  skillInstaller: SkillInstaller;
  hookRegistry: HookRegistry;
  jitPermissions: JitPermissionManager;
  taskRegistry: TaskRegistry;
  promptHistory: PromptHistory;
  bashSandbox: BashSandbox;
  virtualFS: VirtualFileSystem;
  compactionCache: CompactionCache;
  userInterrupt: import("./user-interrupt.js").UserInterruptState;
}

export interface RuntimeState extends ConversationState, LoopControlState, PermissionState, AccountingState, RuntimeIdentity {
  services: RuntimeServices;
}

/** The live singleton after bootstrap(). */
export type ReadyRuntimeState = Omit<RuntimeState, "services"> & { services: ReadyRuntimeServices };

function createRuntimeServices(): RuntimeServices {
  return {
    autoVerifyFn: autoVerify,
    engineSink: null,
    autonomyRunner: null,
    backgroundTaskBusy: false,
    autonomyTimer: null,
    lastAutoAt: 0,
    lastPatrolAt: 0,
    lastChangeFp: "",
    lastMessageWakeAt: 0,
    autonomyTurnTimes: [],
    permissionDelegate: null,
    askUserDelegate: null,
    config: null,
    provider: null,
    bus: null,
    transcript: null,
    memoryStorage: null,
    memoryExtractor: null,
    projectIndexer: null,
    checkpointManager: null,
    skillRegistry: null,
    workflowRegistry: null,
    toolRegistry: null,
    toolExecutor: null,
    subtaskRegistry: null,
    workflowEngine: null,
    lifecycle: null,
    agentRegistry: null,
    allContracts: [],
    slashParser: null,
    skillInstaller: null,
    projectIndex: null,
    _mainRl: null,
    git: null,
    debugServer: null,
    blackboard: null,
    inbox: null,
    responder: null,
    myGroupContext: null,
    hookRegistry: null,
    jitPermissions: null,
    taskRegistry: null,
    promptHistory: null,
    bashSandbox: null,
    virtualFS: null,
    compactionCache: null,
    userInterrupt: { pending: null, extra: [] },
  };
}

export function createRuntimeState(): RuntimeState {
  return {
    conversationHistory: [],
    userInputs: [],
    todoList: [],
    activeGoal: "",
    activeGoalSession: "",
    goalRow: null,
    lastPrefixHash: "",
    lastEnvironmentHash: "",
    resumeNoticePending: false,
    activeAgentList: [],

    pendingWakePeers: [],
    pendingGroupFinalize: false,
    groupReportCalledThisTurn: false,
    abortCurrent: null,
    toolAbortGlobal: null,
    stuckToolFingerprint: "",
    stuckToolTurnsAgo: 0,
    globalLoopAborted: false,
    mainQueryActive: false,
    _queryQueue: Promise.resolve(),

    permissionMode: "ask",
    permissionCache: new Set<string>(),
    _permChain: Promise.resolve(),

    activeAgents: 0,
    tokenRate: 0,
    ctxUsage: 0,
    coordTemp: 0.3,
    coordMaxTok: 8192,
    coordThinking: "auto",
    coordCtxWin: 0,
    lastCompressionEvents: [],
    lastPromptTokens: 0,
    promptOverflowWarned: false,
    compressionEnabled: true,
    autoLearnEnabled: true,
    sessionAutoLearnEnabled: true,
    persistentRole: undefined,
    persistentUsage: { cumulative: null, last: null, cost: { dayKey: "", dayUsd: 0, sessionUsd: 0 } },
    _askChain: Promise.resolve(),

    model: "",
    workerModel: "",
    sessionId: "",
    instanceName: "",
    isExiting: false,
    updateNotice: null,

    services: createRuntimeServices(),
  };
}
