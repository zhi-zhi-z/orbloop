// Tool command handlers shared by the live tool patch and the test seam.
// Extracted from src/repl.ts: load_skill paging, ask (dedupe + turn budget +
// reply wait), group_report finalization. State/budget/emit are injected.
import type { ReadyRuntimeState } from "./state.js";
import type { SkillInstaller } from "../cli/skill-installer.js";
import { sliceSkillContent, SKILL_CHUNK_CHARS } from "../skills/skill-content.js";
import { noteKind, type InboxKind } from "../coordination/inbox.js";
import {
  askKey, shouldSuppressAsk, askBudgetBlock, recordAskSent, type AskTurnBudget,
} from "../coordination/ask-dedupe.js";
import { reportError } from "../util/error-report.js";

export interface ToolHandlerDeps {
  state: ReadyRuntimeState;
  askBudget: AskTurnBudget;
  recentAsks: Map<string, number>;
  emitEngine: (ev: any) => void;
  now?: () => number;
}

interface ToolHandlerResult { success: boolean; output: string; error?: string }

export interface ToolHandlers {
  loadSkill: (a: any, installer?: SkillInstaller | null) => ToolHandlerResult;
  ask: (a: any) => Promise<ToolHandlerResult>;
  groupReport: (a: any) => ToolHandlerResult;
}

export function createToolHandlers(deps: ToolHandlerDeps): ToolHandlers {
  const state = deps.state;
  const now = deps.now ?? (() => Date.now());

  /** Load a skill's full instructions, paging long content instead of cutting it. */
  function loadSkill(a: any, installer: SkillInstaller | null | undefined = state.services.skillInstaller): ToolHandlerResult {
    const name = String(a?.skill_name ?? "").trim();
    if (!name) return { success: false, output: "", error: "skill_name is required." };
    const content = installer?.loadFullContent(name);
    if (content === null || content === undefined) {
      return { success: false, output: "", error: `Skill '${name}' not installed.` };
    }
    const offset = Number(a?.offset ?? 0);
    const limit = a?.limit !== undefined ? Number(a.limit) : SKILL_CHUNK_CHARS;
    const slice = sliceSkillContent(content, offset, limit);
    return { success: true, output: slice.text };
  }

  /**
   * Ask another instance a question. Shared by the tool patch and the test seam.
   * Two loop gates:
   *  - exact target+question within 2 minutes is suppressed (not counted);
   *  - per LLM turn: at most MAX_ASKS_PER_TURN total and
   *    MAX_ASKS_PER_TARGET_PER_TURN per target (reset at queryLoop start).
   */
  async function ask(a: any): Promise<ToolHandlerResult> {
    if (!state.services.inbox) return { success: false, output: "", error: "Coordination not initialized." };
    const target = String(a.target || "").trim();
    const question = String(a.question || "").trim();
    if (!target || !question) return { success: false, output: "", error: "Provide both target and question." };
    const key = askKey(target, question);
    const askNow = now();
    if (shouldSuppressAsk(deps.recentAsks.get(key), askNow)) {
      return { success: true, output: `Already asked ${target} this exact question within the last 2 minutes; duplicate not sent. Wait for the reply or continue without it.` };
    }
    const blocked = askBudgetBlock(deps.askBudget, target);
    if (blocked) return { success: false, output: "", error: blocked };
    const askedKind: InboxKind = a.kind ? noteKind({ kind: a.kind }) : "question";
    const r = state.services.inbox.sendAsk(target, question, askedKind);
    if (!r.ok || !r.thread) return { success: false, output: "", error: r.error || "ask failed" };
    // Only a successfully sent ask starts the 2-minute dedupe window; a transient
    // write failure must remain immediately retryable (and must not spend budget).
    deps.recentAsks.set(key, askNow);
    if (deps.recentAsks.size > 200) {
      for (const [k, at] of deps.recentAsks) if (askNow - at > 120_000) deps.recentAsks.delete(k);
    }
    recordAskSent(deps.askBudget, target);
    try { deps.emitEngine({ type: "peer_message", direction: "out", peerName: target, peerSessionId: target, text: question, kind: askedKind, isReply: false }); }
    catch (e) { reportError("runtime.tool-handlers", e); }
    // Block up to 120s for the target's background responder to reply. Aborts with the loop.
    const reply = await state.services.inbox.awaitReply(r.thread, 120_000, () => state.globalLoopAborted);
    if (!reply) return { success: true, output: `Sent question to ${target}; no reply within 120s. Continue with what you have, or ask the user — do not retry the same instance in a loop.` };
    return { success: true, output: `Reply from ${target}: ${reply.text}` };
  }

  /** Lead-only final report — shared by the tool patch and the test seam. */
  function groupReport(a: any): ToolHandlerResult {
    if (!state.services.myGroupContext || state.services.myGroupContext.role !== "lead") {
      return { success: false, output: "", error: "Only the group lead can send the final report." };
    }
    const text = String(a?.text ?? "").trim();
    if (!text) return { success: false, output: "", error: "text cannot be empty." };
    try { deps.emitEngine({ type: "group_report", text }); } catch (e) { reportError("runtime.tool-handlers", e); }
    state.groupReportCalledThisTurn = true;
    state.pendingGroupFinalize = false;
    return { success: true, output: `Final report sent (${text.length} chars). The round is marked complete.` };
  }

  return { loadSkill, ask, groupReport };
}
