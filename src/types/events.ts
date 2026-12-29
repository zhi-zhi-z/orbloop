// =============================================================================
// OrbLoop Event System — The nervous system contract (Phase 2 extended)
// =============================================================================

/** All event type literals used on the bus */
export type EventType =
  | "USER_INPUT"
  | "LLM_CHUNK"
  | "LLM_RESPONSE_COMPLETE"
  | "TOOL_CALL"
  | "TOOL_RESULT"
  | "PERMISSION_REQUEST"
  | "PERMISSION_RESOLVED"
  | "SYSTEM_ERROR"
  | "AGENT_STUCK"
  | "EMPTY_COMPLETION"
  | "LLM_INVALID_REQUEST"
  | "CONFIG_RELOAD"
  | "TERMINAL_RESIZE"
  | "INTERRUPT_REQUEST"
  | "RENDER_MARKDOWN"
  | "RENDER_OVERLAY"
  | "RENDER_STATUS"
  | "STATE_CHANGE"
  | "SESSION_START"
  | "SESSION_END"
  // ---- Phase 2: Multi-Agent Events ----
  | "AGENT_SPAWNED"
  | "AGENT_TERMINATED"
  | "DELEGATE"
  | "RESULT_REPORT"
  | "BUDGET_EXCEEDED"
  | "SHARED_STATE_CHANGED"
  | "SKILL_LOAD_FAILED"
  | "SKILL_CONFLICT"
  | "ENV_COMPAT_WARNING"
  | "TOPIC_PUBLISH"
  // Phase 5
  | "MCP_SERVER_CONNECTED"
  | "MCP_SERVER_DISCONNECTED"
  | "VIRTUALIZATION_BLOCKED";

/** Every event on the bus carries this envelope */
interface BaseEvent {
  eventId: string;       // UUIDv4
  type: EventType;
  timestamp: number;     // performance.now() high-precision
  sessionId: string;
  causalChainId: string; // traces back to the originating USER_INPUT eventId
  /** Phase 2: target a specific agent. If undefined, event is broadcast. */
  targetAgentId?: string;
  /** Phase 2: the agent that emitted this event */
  sourceAgentId?: string;
  /** Phase 2: topic for topic-based routing */
  topic?: string;
}

// ---- Phase 1 events (unchanged) ---------------------------------------------

interface UserInputEvent extends BaseEvent {
  type: "USER_INPUT";
  payload: { text: string; raw: string };
}

interface LlmChunkEvent extends BaseEvent {
  type: "LLM_CHUNK";
  payload: { delta: string; index: number };
}

interface LlmResponseCompleteEvent extends BaseEvent {
  type: "LLM_RESPONSE_COMPLETE";
  payload: {
    fullText: string;
    finishReason: "stop" | "tool_calls" | "length" | "error";
    usage?: { promptTokens: number; completionTokens: number };
  };
}

interface ToolCallEvent extends BaseEvent {
  type: "TOOL_CALL";
  payload: {
    toolCallId: string;
    toolName: string;        // Phase 2: this is now an FQN
    args: Record<string, unknown>;
    requiresPermission: boolean;
    /** Phase 2: which agent called this tool */
    agentId?: string;
  };
}

interface ToolResultEvent extends BaseEvent {
  type: "TOOL_RESULT";
  payload: {
    toolCallId: string;
    success: boolean;
    output: string;
    error?: string;
  };
}

interface PermissionRequestEvent extends BaseEvent {
  type: "PERMISSION_REQUEST";
  payload: {
    permissionId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
    /** Phase 2: delegation chain for display */
    delegationChain?: string[];
  };
}

interface PermissionResolvedEvent extends BaseEvent {
  type: "PERMISSION_RESOLVED";
  payload: {
    permissionId: string;
    toolCallId: string;
    granted: boolean;
  };
}

interface SystemErrorEvent extends BaseEvent {
  type: "SYSTEM_ERROR";
  payload: {
    code: string;
    message: string;
    recoverable: boolean;
    stack?: string;
  };
}

interface AgentStuckEvent extends BaseEvent {
  type: "AGENT_STUCK";
  payload: {
    agentId: string;
    reason: "repetitive" | "empty_turns";
    turnCount: number;
    detail?: string;
  };
}

/**
 * A completion that produced no text and no tool call (#57). Providers can
 * report finishReason "stop" while spending the whole max_tokens budget on
 * invisible output, so the event carries what was actually reported.
 */
interface EmptyCompletionEvent extends BaseEvent {
  type: "EMPTY_COMPLETION";
  payload: {
    finishReason: "stop" | "tool_calls" | "length" | "error" | "unknown";
    /** null = provider reported no usage for this call. */
    completionTokens: number | null;
    promptTokens: number | null;
    maxTokens: number;
    /** completionTokens reached the output cap (the reply was clipped). */
    nearLimit: boolean;
    usageReported: boolean;
    /** Consecutive empty replies so far in this turn. */
    streak: number;
    prefixHash?: string;
  };
}

interface LlmInvalidRequestEvent extends BaseEvent {
  type: "LLM_INVALID_REQUEST";
  payload: {
    kind: string;
    statusCode?: number;
    message: string;
    retryable: boolean;
  };
}

interface ConfigReloadEvent extends BaseEvent {
  type: "CONFIG_RELOAD";
  payload: {
    source: "project" | "user" | "system";
    path: string;
  };
}

export interface TerminalResizeEvent extends BaseEvent {
  type: "TERMINAL_RESIZE";
  payload: { width: number; height: number };
}

interface InterruptRequestEvent extends BaseEvent {
  type: "INTERRUPT_REQUEST";
  payload: { count: number };
}

interface RenderMarkdownEvent extends BaseEvent {
  type: "RENDER_MARKDOWN";
  payload: {
    markdown: string;
    target: "content" | "status";
    /** Phase 2: agent badge to display */
    agentBadge?: string;
  };
}

interface RenderOverlayEvent extends BaseEvent {
  type: "RENDER_OVERLAY";
  payload: {
    visible: boolean;
    kind: "confirm" | "error" | "info" | "task-list";
    title: string;
    message: string;
    buttons: string[];
    permissionId?: string;
    /** Phase 2: delegation chain for display */
    delegationChain?: string[];
  };
}

interface RenderStatusEvent extends BaseEvent {
  type: "RENDER_STATUS";
  payload: {
    state: string;
    sessionId: string;
    model?: string;
    contextUsage?: number;
    /** Phase 2 */
    activeAgentCount?: number;
    warningCount?: number;
  };
}

interface StateChangeEvent extends BaseEvent {
  type: "STATE_CHANGE";
  payload: {
    previous: string;
    current: string;
    reason: string;
    /** Phase 2: which agent changed state */
    agentId?: string;
  };
}

interface SessionStartEvent extends BaseEvent {
  type: "SESSION_START";
  payload: {
    sessionId: string;
    workDir: string;
    configSnapshot: Record<string, unknown>;
  };
}

interface SessionEndEvent extends BaseEvent {
  type: "SESSION_END";
  payload: {
    reason: "user_exit" | "error" | "interrupt" | "sigterm";
    transcriptPath: string;
  };
}

// ---- Phase 2: Multi-Agent Events --------------------------------------------

interface AgentSpawnedEvent extends BaseEvent {
  type: "AGENT_SPAWNED";
  payload: {
    instanceId: string;
    agentId: string;         // the contract ID string
    agentType: string;
    parentInstanceId?: string;
    taskId?: string;
  };
}

interface AgentTerminatedEvent extends BaseEvent {
  type: "AGENT_TERMINATED";
  payload: {
    instanceId: string;
    agentId: string;
    reason: string;
    turnsTaken: number;
    tokensUsed: number;
  };
}

interface DelegateEvent extends BaseEvent {
  type: "DELEGATE";
  payload: {
    taskId: string;
    targetAgentId: string;
    taskDescription: string;
    expectedDeliverable: string;
    authorizedTools: string[];
    budget: Record<string, unknown>;
  };
}

interface ResultReportEvent extends BaseEvent {
  type: "RESULT_REPORT";
  payload: {
    taskId: string;
    success: boolean;
    summary: string;
    rawOutput?: string;
    filesModified?: string[];
    tokensUsed: number;
    turnsTaken: number;
    errors?: string[];
  };
}

interface BudgetExceededEvent extends BaseEvent {
  type: "BUDGET_EXCEEDED";
  payload: {
    agentInstanceId: string;
    agentId: string;
    reason: string;
    budgetStatus: Record<string, unknown>;
  };
}

interface SharedStateChangedEvent extends BaseEvent {
  type: "SHARED_STATE_CHANGED";
  payload: {
    key: string;
    oldValue: unknown;
    newValue: unknown;
    writtenBy: string;
  };
}

interface SkillLoadFailedEvent extends BaseEvent {
  type: "SKILL_LOAD_FAILED";
  payload: {
    path: string;
    adapter: string;
    error: string;
  };
}

interface SkillConflictEvent extends BaseEvent {
  type: "SKILL_CONFLICT";
  payload: {
    agentName: string;
    existingSource: string;
    newSource: string;
    resolution: string;
  };
}

interface EnvCompatWarningEvent extends BaseEvent {
  type: "ENV_COMPAT_WARNING";
  payload: {
    adapter: string;
    message: string;
    suggestion: string;
  };
}

interface TopicPublishEvent extends BaseEvent {
  type: "TOPIC_PUBLISH";
  payload: {
    topic: string;
    data: Record<string, unknown>;
  };
}

// ---- Phase 5 events ---------------------------------------------------------

interface McpServerConnectedEvent extends BaseEvent {
  type: "MCP_SERVER_CONNECTED";
  payload: { serverName: string; toolCount: number };
}

interface McpServerDisconnectedEvent extends BaseEvent {
  type: "MCP_SERVER_DISCONNECTED";
  payload: { serverName: string; reason: string };
}

interface VirtualizationBlockedEvent extends BaseEvent {
  type: "VIRTUALIZATION_BLOCKED";
  payload: { resource: string; reason: string; agentId: string };
}

// ---- Discriminated union ----------------------------------------------------

export type OrbloopEvent =
  | UserInputEvent
  | LlmChunkEvent
  | LlmResponseCompleteEvent
  | ToolCallEvent
  | ToolResultEvent
  | PermissionRequestEvent
  | PermissionResolvedEvent
  | SystemErrorEvent
  | AgentStuckEvent
  | EmptyCompletionEvent
  | LlmInvalidRequestEvent
  | ConfigReloadEvent
  | TerminalResizeEvent
  | InterruptRequestEvent
  | RenderMarkdownEvent
  | RenderOverlayEvent
  | RenderStatusEvent
  | StateChangeEvent
  | SessionStartEvent
  | SessionEndEvent
  // Phase 2
  | AgentSpawnedEvent
  | AgentTerminatedEvent
  | DelegateEvent
  | ResultReportEvent
  | BudgetExceededEvent
  | SharedStateChangedEvent
  | SkillLoadFailedEvent
  | SkillConflictEvent
  | EnvCompatWarningEvent
  | TopicPublishEvent
  // Phase 5
  | McpServerConnectedEvent
  | McpServerDisconnectedEvent
  | VirtualizationBlockedEvent;

type EventHandler<T extends OrbloopEvent = OrbloopEvent> = (event: T) => void | Promise<void>;
