// =============================================================================
// Context Assembler — Builds agent-visible context in strict 4-step order
// =============================================================================

import type { AgentContract } from "../types/agents.js";
import type { UnifiedMessage } from "../types/context.js";
import type { ContextMergeStrategy } from "../types/context.js";
import type { TaskEntry } from "../types/orchestration.js";

export interface AssemblySources {
  /** Agent's own system prompt from contract */
  systemPrompt: string;
  /** CLAUDE.md translated rules (Phase 2: array of rules as strings) */
  claudeMdRules: string[];
  /** Shared project context (files, git status, etc.) */
  projectContext: string[];
  /** Conversation history to inject */
  conversationHistory: UnifiedMessage[];
  /** Active tasks relevant to this agent */
  activeTasks: TaskEntry[];
  /** Shared state key-values to inject */
  sharedState: Record<string, unknown>;
}


function createSystemMessage(obj: any): any {
  return { role: obj.role || "system", content: obj.content || "", agentId: obj.agentId };
}

/**
 * Apply an agent's context policy to the injected conversation history.
 *   none     — inject no history (the agent works from its prompt + project context)
 *   snapshot — inject only the last `maxSnapshotMessages` (default 10)
 *   clean    — keep the most recent history (default 10); assemble() may still
 *              swap in `cleanSystemPrompt` at step 1
 * Unknown levels fall back to "snapshot" so a typo never leaks the full history.
 */
function applyContextPolicy(msgs: any[], policy: any, _agentId: string): any[] {
  if (!Array.isArray(msgs) || msgs.length === 0) return [];
  const level = policy?.level ?? "snapshot";
  if (level === "none") return [];
  const max =
    typeof policy?.maxSnapshotMessages === "number" && policy.maxSnapshotMessages > 0
      ? policy.maxSnapshotMessages
      : 10;
  return msgs.length <= max ? msgs : msgs.slice(-max);
}

export class ContextAssembler {
  private cache = new Map<string, { messages: UnifiedMessage[]; version: number }>();
  private version = 0;

  /**
   * Assemble the full context for an agent.
   * Strict 4-step injection order:
   *   1. System prompt (contract + CLAUDE.md rules)
   *   2. Shared project context
   *   3. Conversation history (filtered by context policy)
   *   4. Active task state
   */
  assemble(
    contract: AgentContract,
    sources: AssemblySources,
    mergeStrategy: ContextMergeStrategy = "append",
  ): UnifiedMessage[] {
    const agentId = `${contract.identity.source}:${contract.identity.name}:${contract.identity.version}`;

    // Check cache
    const cacheKey = `${agentId}:${this.version}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached.messages;

    const messages: UnifiedMessage[] = [];

    // Step 1: System prompt ("clean" policy swaps in the contract's own prompt)
    const basePrompt =
      contract.contextPolicy?.level === "clean" && contract.contextPolicy.cleanSystemPrompt
        ? contract.contextPolicy.cleanSystemPrompt
        : sources.systemPrompt;
    const systemPrompt = this.buildSystemPrompt(
      basePrompt,
      sources.claudeMdRules,
      mergeStrategy,
    );
    messages.push(
      createSystemMessage({
        content: systemPrompt,
        agentId: "framework",
      }),
    );

    // Step 2: Shared project context
    if (sources.projectContext.length > 0) {
      messages.push(
        createSystemMessage({
          content: `[Project Context]\n${sources.projectContext.join("\n")}`,
          agentId: "framework",
        }),
      );
    }

    // Step 3: Conversation history (filtered by policy)
    const filteredHistory = applyContextPolicy(
      sources.conversationHistory,
      contract.contextPolicy,
      agentId,
    );
    messages.push(...filteredHistory);

    // Step 4: Active task state
    if (sources.activeTasks.length > 0) {
      const taskLines = sources.activeTasks.map(
        (t) => `- [${t.status}] ${t.taskId}: ${t.description}`,
      );
      messages.push(
        createSystemMessage({
          content: `[Active Tasks]\n${taskLines.join("\n")}`,
          agentId: "framework",
        }),
      );
    }

    // Cache result
    this.cache.set(cacheKey, { messages, version: this.version });

    return messages;
  }

  /**
   * Invalidate all cached assemblies (called when context changes).
   */
  invalidate(): void {
    this.version++;
    // Clear old cache entries
    this.cache.clear();
  }

  // ---- Private ----

  private buildSystemPrompt(
    contractPrompt: string,
    claudeMdRules: string[],
    strategy: ContextMergeStrategy,
  ): string {
    const parts: string[] = [];

    switch (strategy) {
      case "prepend":
        parts.push(...claudeMdRules);
        parts.push(contractPrompt);
        break;
      case "append":
        parts.push(contractPrompt);
        parts.push(...claudeMdRules);
        break;
      case "override":
        parts.push(...(claudeMdRules.length > 0 ? claudeMdRules : [contractPrompt]));
        break;
    }

    return parts.join("\n\n");
  }
}
