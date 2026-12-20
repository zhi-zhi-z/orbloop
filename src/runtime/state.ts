// =============================================================================
// Explicit runtime state — Phase 5c: domain-typed state + separate typed
// bootstrap services. Modules that were extracted in Phases 2–6 receive
// state/context explicitly; repl.ts remains the composition root that fills
// `runtimeState.services` in bootstrap().
//
// `runtimeState` is exposed as ReadyRuntimeState: after bootstrap() all required
// services are present. createRuntimeState() produces an unready state for
// tests/fresh instances (services null) — the single `as` cast lives at the
// live-instance boundary below, no `undefined as any` defaults remain.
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
import type { OuroborosConfig } from "../types/config.js";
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

export interface ActiveAgent {
  id: string;
  type: string;
  task: string;
  startedAt: number;
  tokens: number;
}

export type AutonomyRunner = (input: string, opts?: { source?: "user" | "autonomous" }) => void;
export type PermissionDelegate = (toolName: string, args: Record<string, unknown>) => Promise<boolean | "session" | "all">;
export type AskUserDelegate = (questions: any[], context?: string) => Promise<any>;

export interface PersistentUsageState {
  cumulative: (TokenUsage & { cacheHitTokens?: number; cacheMissTokens?: number }) | null;
  last: (TokenUsage & { cacheHitTokens?: number; cacheMissTokens?: number }) | null;
}

// ---- state domains (non-service mutable state) ----

export interface ConversationState {
  conversationHistory: FormattedMessage[];
  userInputs: string[];
  todoList: PlanItem[];
  activeGoal: string;
  activeGoalSession: string;
  goalRow: FormattedMessage | null;
  lastPrefixHash: string;
  activeAgentList: ActiveAgent[];
}

export interface LoopControlState {
  pendingWakePeers: WakePeer[];
  pendingGroupFinalize: boolean;
  groupReportCalledThisTurn: boolean;
  abortCurrent: (() => void) | null;
  toolAbortGlobal: (() => void) | null;
  globalLoopAborted: boolean;
  mainQueryActive: boolean;
  _queryQueue: Promise<unknown>;
}

export interface PermissionState {
  permissionMode: "ask" | "accept-edits" | "bypass";
  permissionCache: Set<string>;
  _permChain: Promise<unknown>;
}

export interface AccountingState {
  activeAgents: number;
  tokenRate: number;
  ctxUsage: number;
  coordTemp: number;
  coordMaxTok: number;
  coordThinking: string;
  coordCtxWin: number;
  lastCompressionEvents: CompressionEvent[];
  compressionEnabled: boolean;
  autoLearnEnabled: boolean;
  sessionAutoLearnEnabled: boolean;
  persistentRole: string | undefined;
  persistentUsage: PersistentUsageState;
  _askChain: Promise<unknown>;
}

export interface RuntimeIdentity {
  model: string;
  sessionId: string;
  instanceName: string;
  isExiting: boolean;
}

// ---- bootstrap services / config / connectors ----

export interface RuntimeServices {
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
  config: OuroborosConfig | null;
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
}

/** Services that bootstrap() guarantees before any query/slash/tool execution. */
export interface ReadyRuntimeServices extends Omit<RuntimeServices,
  "autoVerifyFn" | "config" | "provider" | "bus" | "transcript" | "memoryStorage" | "memoryExtractor"
  | "projectIndexer" | "checkpointManager" | "skillRegistry" | "workflowRegistry" | "toolRegistry"
  | "toolExecutor" | "lifecycle" | "agentRegistry" | "slashParser" | "skillInstaller"
  | "hookRegistry" | "jitPermissions" | "taskRegistry" | "promptHistory" | "bashSandbox" | "virtualFS" | "compactionCache"> {
  autoVerifyFn: typeof autoVerify;
  config: OuroborosConfig;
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
    activeAgentList: [],

    pendingWakePeers: [],
    pendingGroupFinalize: false,
    groupReportCalledThisTurn: false,
    abortCurrent: null,
    toolAbortGlobal: null,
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
    compressionEnabled: true,
    autoLearnEnabled: true,
    sessionAutoLearnEnabled: true,
    persistentRole: undefined,
    persistentUsage: { cumulative: null, last: null },
    _askChain: Promise.resolve(),

    model: "",
    sessionId: "",
    instanceName: "",
    isExiting: false,

    services: createRuntimeServices(),
  };
}

/** Live state for the current repl process. bootstrap() fills `services`;
 *  this boundary cast mirrors that composition-root invariant (previously it
 *  was 22 `undefined as any` defaults that hid missing init from TS). */
export const runtimeState: ReadyRuntimeState = createRuntimeState() as unknown as ReadyRuntimeState;

/** Reset all fields to fresh defaults (tests / future multi-runtime bootstrap). */
export function resetRuntimeState(): RuntimeState {
  Object.assign(runtimeState, createRuntimeState());
  return runtimeState;
}
