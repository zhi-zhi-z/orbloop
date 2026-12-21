import { reportError } from "../util/error-report.js";

// =============================================================================
// Post-turn side effects — extracted from queryLoop (Phase 2).
//
// Order is preserved: auto-learn recipe → clear completed todos → auto-receipt
// (peer ACK / lead CC) → group spend. Callbacks keep logging/formatting in repl
// and make the module independently testable.
// =============================================================================

import { planAutoReceipt, type WakePeer } from "../coordination/auto-receipt.js";
import { planAutoLearn, executeAutoLearn } from "../recipes/auto-learn.js";

interface LearnedRecipeInfo {
  action: "save" | "update";
  trigger: string;
  steps: number;
}

export interface PostTurnInput {
  isAutonomous: boolean;
  input: string;
  finalText: string;
  finishSummary: string;
  cleanExit: boolean;
  persistedTurn: any[];
  autoLearnEnabled: boolean;
  workflowRegistry: any;
  pendingWakePeers: WakePeer[];
  sessionId: string;
  myGroupContext: any;
  groups: any;
  inbox: any;
  emitEngine: (event: any) => void;
  todoList: any[];
  renderTodos: () => string;
  autonomousTokens: number;
  recordGroupSpend: (groupId: string, sessionId: string, tokens: number) => void;
  logRecipe?: (info: LearnedRecipeInfo) => void;
  logTodos?: (text: string) => void;
  // Test seams
  planAutoLearnFn?: (input: string, turn: any[], existing: any[]) => any;
  executeAutoLearnFn?: (input: string, turn: any[], name: string) => any;
  reloadWorkflows?: () => void;
}

export interface PostTurnResult {
  pendingWakePeers: WakePeer[];
  todoList: any[];
  learned?: LearnedRecipeInfo;
}

export function runPostTurn(input: PostTurnInput): PostTurnResult {
  let pendingWakePeers = input.pendingWakePeers;
  let todoList = input.todoList;
  let learned: LearnedRecipeInfo | undefined;

  // Auto-learn a recipe from this turn's execution (dedup + auto-update).
  // Clean completions only; autonomous turns never auto-learn. Never throw.
  if (input.cleanExit && input.autoLearnEnabled && input.workflowRegistry && !input.isAutonomous) {
    try {
      const planFn = input.planAutoLearnFn ?? planAutoLearn;
      const execFn = input.executeAutoLearnFn ?? executeAutoLearn;
      const plan = planFn(input.input, input.persistedTurn, input.workflowRegistry.listAll());
      if (plan.action === "save" || plan.action === "update") {
        execFn(input.input, input.persistedTurn, plan.name);
        if (input.reloadWorkflows) input.reloadWorkflows();
        else input.workflowRegistry.reload(process.cwd());
        const steps = input.persistedTurn.filter((m: any) => m?.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0).length;
        learned = { action: plan.action, trigger: plan.trigger, steps };
        input.logRecipe?.(learned);
      }
    } catch  (__ouroborosErr) { reportError("runtime.post-turn", __ouroborosErr);  /* auto-learn is best-effort */ }
  }

  // Clear todos if all done (task complete, not casual chat).
  if (todoList.length > 0 && todoList.every((t: any) => t.status === "completed")) {
    const finalTodos = input.renderTodos();
    if (finalTodos) input.logTodos?.(finalTodos);
    todoList = [];
  }

  // Auto-receipt: lead → member is a non-waking status; member → peer is a
  // result; a member woken by another member also CCs the lead. A member woken
  // ONLY by a peer's result stays silent (planAutoReceipt enforces the guard).
  if (input.isAutonomous && pendingWakePeers.length > 0) {
    const replyText = String(input.finalText || input.finishSummary || "").trim();
    if (replyText && input.inbox) {
      const role = input.myGroupContext?.role;
      let lead: { sessionId: string; name?: string } | undefined;
      if (role === "member" && input.myGroupContext) {
        try {
          const g = input.groups.getGroup(input.myGroupContext.groupId);
          const l = g?.members.find((m: any) => m.role === "lead");
          if (l?.sessionId) lead = { sessionId: l.sessionId, name: l.name };
        } catch  (__ouroborosErr) { reportError("runtime.post-turn", __ouroborosErr);  /* no group record → no CC */ }
      }
      const plan = planAutoReceipt({ role, selfSessionId: input.sessionId, peers: pendingWakePeers, lead });
      for (const { peer, kind } of plan.peerReplies) {
        const r = input.inbox.send(peer.sessionId, replyText, kind);
        if (r.ok) {
          try { input.emitEngine({ type: "peer_message", direction: "out", peerName: peer.name, peerSessionId: peer.sessionId, text: replyText, kind }); } catch  (__ouroborosErr) { reportError("runtime.post-turn", __ouroborosErr);  /* best-effort */ }
        }
      }
      if (plan.ccLead) {
        const cc = input.inbox.send(plan.ccLead.sessionId, replyText, plan.ccLead.kind);
        if (cc.ok) {
          try { input.emitEngine({ type: "peer_message", direction: "out", peerName: plan.ccLead.name, peerSessionId: plan.ccLead.sessionId, text: replyText, kind: plan.ccLead.kind }); } catch  (__ouroborosErr) { reportError("runtime.post-turn", __ouroborosErr);  /* best-effort */ }
        }
      }
    }
    pendingWakePeers = [];
  }

  if (input.isAutonomous && input.myGroupContext && input.autonomousTokens > 0) {
    input.recordGroupSpend(input.myGroupContext.groupId, input.sessionId, input.autonomousTokens);
  }

  return { pendingWakePeers, todoList, learned };
}
