// =============================================================================
// Explicit runtime state — Phase 5a extraction from repl.ts module globals.
//
// Holds conversation/turn/loop/permission/usage state that was previously a
// pile of top-level `let`s (and mutable array/set singletons) in repl.ts.
// Bootstrap services / tool registry / wiring remain in repl for Phase 5b.
//
// `runtimeState` is the live instance; `createRuntimeState()` gives fresh
// defaults (tests/reset), and all fields are explicit + typed here.
// =============================================================================

import { autoVerify } from "../verify/auto-verify.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolExecutor } from "../tools/executor.js";
import type { WorkflowRegistry } from "../workflows/registry.js";
import type { WorkflowEngine } from "../orchestration/workflow-engine.js";
import type { SubtaskRegistry } from "../orchestration/subtasks.js";
import type { SlashParser } from "../cli/slash-parser.js";
import type { SkillInstaller } from "../cli/skill-installer.js";
import type { JitPermissionManager } from "../security/jit-permissions.js";
import type { DebugServer } from "../observability/debug-server.js";
import type { Blackboard } from "../coordination/blackboard.js";
import type { AgentContract } from "../types/agents.js";
import type * as groups from "../coordination/groups.js";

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

export interface RuntimeState {
  // ---- conversation / turn ----
  conversationHistory: any[];
  userInputs: string[];
  todoList: any[];
  activeGoal: string;
  activeGoalSession: string;
  goalRow: any;
  lastPrefixHash: string;
  activeAgentList: any[];

  // ---- loop / coordination ----
  pendingWakePeers: any[];
  pendingGroupFinalize: boolean;
  groupReportCalledThisTurn: boolean;
  abortCurrent: (() => void) | null;
  toolAbortGlobal: (() => void) | null;
  globalLoopAborted: boolean;
  mainQueryActive: boolean;
  _queryQueue: Promise<any>;

  // ---- permissions ----
  permissionMode: "ask" | "accept-edits" | "bypass";
  permissionCache: Set<string>;
  _permChain: Promise<unknown>;

  // ---- per-turn / per-session accounting ----
  activeAgents: number;
  tokenRate: number;
  ctxUsage: number;
  coordTemp: number;
  coordMaxTok: number;
  coordThinking: any;
  coordCtxWin: number;
  lastCompressionEvents: any[];
  compressionEnabled: boolean;
  autoLearnEnabled: boolean;
  sessionAutoLearnEnabled: boolean;
  persistentRole: string | undefined;
  persistentUsage: any;
  _askChain: Promise<unknown>;

  // ---- bootstrap services / config / connectors (Phase 5b) ----
  autoVerifyFn: any;
  engineSink: ((ev: any) => void) | null;
  autonomyRunner: any;
  backgroundTaskBusy: boolean;
  autonomyTimer: any;
  lastAutoAt: number;
  lastPatrolAt: number;
  lastChangeFp: string;
  lastMessageWakeAt: number;
  autonomyTurnTimes: number[];
  permissionDelegate: any;
  askUserDelegate: any;
  config: any;
  provider: any;
  model: string;
  sessionId: string;
  instanceName: string;
  bus: any;
  transcript: any;
  memoryStorage: any;
  memoryExtractor: any;
  projectIndexer: any;
  checkpointManager: any;
  skillRegistry: any;
  workflowRegistry: WorkflowRegistry;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  subtaskRegistry: SubtaskRegistry | null;
  workflowEngine: WorkflowEngine | null;
  lifecycle: any;
  agentRegistry: any;
  allContracts: AgentContract[];
  slashParser: SlashParser;
  skillInstaller: SkillInstaller;
  projectIndex: any;
  _mainRl: any;
  git: any;
  debugServer: DebugServer | null;
  blackboard: Blackboard | null;
  inbox: any;
  responder: any;
  myGroupContext: groups.Membership | null;
  hookRegistry: any;
  jitPermissions: JitPermissionManager;
  isExiting: boolean;
  taskRegistry: any;
  promptHistory: any;
  bashSandbox: any;
  virtualFS: any;
  compactionCache: any;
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
    config: undefined as any,
    provider: undefined as any,
    model: "",
    sessionId: "",
    instanceName: "",
    bus: undefined as any,
    transcript: undefined as any,
    memoryStorage: undefined as any,
    memoryExtractor: undefined as any,
    projectIndexer: undefined as any,
    checkpointManager: undefined as any,
    skillRegistry: undefined as any,
    workflowRegistry: undefined as any,
    toolRegistry: undefined as any,
    toolExecutor: undefined as any,
    subtaskRegistry: null,
    workflowEngine: null,
    lifecycle: undefined as any,
    agentRegistry: undefined as any,
    allContracts: [],
    slashParser: undefined as any,
    skillInstaller: undefined as any,
    projectIndex: null,
    _mainRl: null,
    git: null,
    debugServer: null,
    blackboard: null,
    inbox: null,
    responder: null,
    myGroupContext: null,
    hookRegistry: undefined as any,
    jitPermissions: undefined as any,
    isExiting: false,
    taskRegistry: undefined as any,
    promptHistory: undefined,
    bashSandbox: undefined as any,
    virtualFS: undefined as any,
    compactionCache: undefined as any,
  };
}

/** Live state for the current repl process. */
export const runtimeState: RuntimeState = createRuntimeState();

/** Reset all fields to fresh defaults (tests / future multi-runtime bootstrap). */
export function resetRuntimeState(): RuntimeState {
  Object.assign(runtimeState, createRuntimeState());
  return runtimeState;
}
