// =============================================================================
// Ouroboros Config — The constitution (Phase 5 extended)
// =============================================================================

import type { SkillImport } from "./skills.js";
import type { BudgetSpec } from "./budget.js";
import type { McpServerConfig } from "./mcp.js";
import type { ThinkingMode } from "../llm/types.js";

export type ColorLevel = 16 | 256 | "truecolor";
export type PermissionMode = "ask" | "accept-edits" | "bypass";
type ThemeVariant = "dark" | "light";

// ---- Phase 3: Provider & Model Config ---------------------------------------

type ProviderType = "openai" | "anthropic" | "ollama" | "deepseek";

export interface ProviderConfig {
  name: string;            // "deepseek"
  type: ProviderType;      // "openai" (DeepSeek uses OpenAI-compatible API)
  apiKey: string;          // "${DEEPSEEK_API_KEY}" — resolved at load time
  baseUrl: string;         // "https://api.deepseek.com"
  models: string[];        // ["deepseek-v4-flash", "deepseek-v4-pro"]
}

interface ModelOverride {
  provider: string;        // "deepseek"
  model: string;           // "deepseek-v4-pro"
  temperature?: number;
  maxTokens?: number;
  /**
   * The model's REAL context window in tokens (prompt + completion). This is what
   * the token ring divides by and what pre-call auto-compaction is measured
   * against. `maxTokens` is only the per-response OUTPUT cap (max_tokens) and is
   * NOT the context length. Falls back to the top-level `model.contextWindow`.
   */
  contextWindow?: number;
  /** Thinking/reasoning control for this agent; falls back to model.thinking. */
  thinking?: ThinkingMode;
}

// Legacy: keep old ModelConfig for backward compat, auto-converted to ProviderConfig
interface ModelConfig {
  provider: string;
  model: string;
  temperature: number;
  maxTokens: number;
  apiEndpoint: string;
  apiKeyEnv: string;
  /** Real context window (tokens) — see ModelOverride.contextWindow. */
  contextWindow?: number;
  /** Thinking/reasoning control: auto (default), disabled, or enabled. */
  thinking?: ThinkingMode;
}

interface TerminalConfig {
  theme: ThemeVariant;
  colorLevel: ColorLevel | "auto";
  animation: boolean;
  layout: {
    showStatusBar: boolean;
    showSessionId: boolean;
    showContextUsage: boolean;
    showModelName: boolean;
    statusBarPosition: "top" | "bottom";
  };
}

interface PermissionsConfig {
  defaultMode: PermissionMode;
  dangerousCommands: string[];
}

interface AgentsConfig {
  dir: string;
  defaultCoordinator: string;
  defaultWorkerBudget: BudgetSpec;
  defaultCoordinatorBudget: BudgetSpec;
}

interface StorageConfig {
  sessionsDir: string;
  transcriptFormat: "jsonl";
  maxSessionSizeBytes: number;
}

interface GcConfig {
  /** How often the session/metrics maintenance sweep runs. */
  sweepIntervalMinutes: number;
  /** Inactive sessions older than this (beyond the newest keepRecentSessions) are moved to trash. 0 disables age GC. */
  sessionRetentionDays: number;
  /** Always keep at least the newest N sessions (from both age and size GC). */
  keepRecentSessions: number;
  /** Total sessions-dir budget; oldest eligible inactive sessions are trashed until under it. 0 disables size GC. */
  maxTotalSessionBytes: number;
  /** Keep the newest N checkpoints for inactive or oversized sessions (older ones are pruned). */
  pruneCheckpointsKeep: number;
  /** Soft-deleted sessions stay in sessions/.trash for this many hours before deletion. */
  trashRetentionHours: number;
}

type PromptInjectionMode = "tag" | "strip" | "off";

interface SecurityConfig {
  workspaceRoot?: string;            // agent-visible workspace; writes outside need permission
  allowedWritePaths?: string[];      // prefix-matched paths allowed even outside workspaceRoot
  promptInjection?: PromptInjectionMode; // how to handle suspected prompt-injection in external content
  /** Bash caution policy: confirm (default: explicit approval even in bypass),
   *  warn (advisory only) or block (hard deny). Env: OUROBOROS_CAUTION_POLICY. */
  cautionPolicy?: "warn" | "confirm" | "block";
  /** Allow read/grep/search on secret-like files (.env, keys, credentials).
   *  Default false; env override: OUROBOROS_ALLOW_SECRET_READS=1. */
  allowSecretReads?: boolean;
}

interface RecipesConfig {
  autoLearn?: boolean; // auto-learn a recipe after complex tasks (default true)
  sessionAutoLearn?: boolean; // summarize the whole session into recipes at exit (default true)
}

/** Planning prices in USD per million tokens. Override per model for exactness. */
export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheHitPerMillion?: number;
  cacheMissPerMillion?: number;
}

export interface CostConfig {
  pricing?: Record<string, ModelPrice>;
  /** Conservative price used when the model has no explicit price. */
  fallback?: ModelPrice;
  maxTurnUsd?: number;
  maxSessionUsd?: number;
  maxDailyUsd?: number;
}

export interface OuroborosConfig {
  version: number;
  // Legacy: single model config (auto-converted during loading)
  model: ModelConfig;
  // Phase 3: provider-based config
  providers: ProviderConfig[];
  // Phase 3: per-agent or per-type model overrides
  modelOverrides: Record<string, ModelOverride>;
  terminal: TerminalConfig;
  permissions: PermissionsConfig;
  agents: AgentsConfig;
  storage: StorageConfig;
  skillImports: SkillImport[];
  toolAliases: Record<string, string>;
  garbageCollection: GcConfig;
  // Phase 5
  mcpServers: McpServerConfig[];
  plugins: string[];
  virtualization: {
    bash: { enabled: boolean; timeoutMs: number };
    network: { blockedDomains: string[] };
  };
  security: SecurityConfig;
  recipes: RecipesConfig;
  cost: CostConfig;
}

export type PartialOuroborosConfig = Partial<{
  version: number;
  model: Partial<ModelConfig>;
  providers: ProviderConfig[];
  modelOverrides: Record<string, ModelOverride>;
  terminal: Partial<TerminalConfig>;
  permissions: Partial<PermissionsConfig>;
  agents: Partial<AgentsConfig>;
  storage: Partial<StorageConfig>;
  skillImports: SkillImport[];
  toolAliases: Record<string, string>;
  garbageCollection: Partial<GcConfig>;
  mcpServers: McpServerConfig[];
  plugins: string[];
  virtualization: Partial<{ bash: { enabled: boolean; timeoutMs: number }; network: { blockedDomains: string[] } }>;
  security: Partial<SecurityConfig>;
  recipes: Partial<RecipesConfig>;
  cost: Partial<CostConfig>;
}>;
