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
  };
}

/** Live state for the current repl process. */
export const runtimeState: RuntimeState = createRuntimeState();

/** Reset all fields to fresh defaults (tests / future multi-runtime bootstrap). */
export function resetRuntimeState(): RuntimeState {
  Object.assign(runtimeState, createRuntimeState());
  return runtimeState;
}
