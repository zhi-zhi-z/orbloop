// =============================================================================
// Session persistence helpers (leaf functions).
// Extracted from src/repl.ts — these two functions are pure data/fs helpers with
// no runtimeState or rendering dependency, so repl/api can import them safely.
// =============================================================================
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync, mkdirSync, existsSync as fexists, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { reportError } from "../util/error-report.js";
import type { ReadyRuntimeState } from "../runtime/state.js";
import { readRunState } from "./run-state.js";

/** Write a minimal transcript.jsonl for a fork so `resume <newId>` rebuilds the
 *  conversation. forkSession() only writes fork_messages.json (which resume does
 *  NOT read), so without this the fork boots into an empty chat. Event shapes
 *  mirror the real logEvent() output so resume.ts:61-134 consumes them identically:
 *  USER_INPUT / TOOL_CALL(s) before each LLM_RESPONSE_COMPLETE / TOOL_RESULT. */
export function writeForkTranscript(newSessionId: string, messages: any[]): void {
  const events: unknown[] = [];
  const now = Date.now();
  const push = (type: string, payload: unknown): void => {
    events.push({ eventId: randomUUID(), type, timestamp: now + events.length, sessionId: newSessionId, causalChainId: randomUUID(), payload });
  };
  for (const m of messages) {
    if (!m) continue;
    if (m.role === "user") {
      push("USER_INPUT", { text: m.content ?? "", raw: m.content ?? "" });
    } else if (m.role === "tool") {
      push("TOOL_RESULT", { toolCallId: m.toolCallId, output: m.content ?? "", name: m.toolName ?? m.fqn, fqn: m.fqn, success: !!m.success });
    } else if (m.role === "assistant") {
      const tcs = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      for (const tc of tcs) {
        let args: unknown = {};
        try { args = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
        push("TOOL_CALL", { id: tc?.id ?? `tc-${Math.random().toString(36).slice(2, 10)}`, name: String(tc?.function?.name ?? "tool").replace(/_/g, ":"), args });
      }
      push("LLM_RESPONSE_COMPLETE", { fullText: m.content ?? "", finishReason: tcs.length > 0 ? "tool_calls" : "stop", ...(m.usage ? { usage: m.usage } : {}) });
    }
  }
  try {
    const dir = dataPath("sessions", newSessionId);
    if (!fexists(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : ""), "utf-8");
  } catch (e) { reportError("session.persist", e); /* a failed transcript just means the fork starts empty */ }
}

/** Rename a session's transcript.jsonl + session-state.json to dated .bak files
 *  and leave an empty transcript.jsonl so future appends / resume stay clean. */
export function archiveSessionData(sid: string): void {
  const dir = dataPath("sessions", sid);
  if (!fexists(dir)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (const name of ["transcript.jsonl", "session-state.json"]) {
    const p = join(dir, name);
    if (fexists(p)) {
      try { renameSync(p, join(dir, `${name}.bak-${stamp}`)); } catch (e) { reportError("session.persist", e); /* best-effort */ }
    }
  }
  try { writeFileSync(join(dir, "transcript.jsonl"), "", "utf-8"); } catch (e) { reportError("session.persist", e); /* best-effort */ }
}

// =============================================================================
// Stateful session persistence (state injected; no repl import, no rendering).
// Rendering/notifications stay in repl wrappers.
// =============================================================================

/** Persist the desktop-owner identity (agentId + CURRENT display name) into meta.json. */
export function stampOwnerMeta(state: ReadyRuntimeState): void {
  const agentId = process.env.OUROBOROS_AGENT_ID;
  if (!agentId) return;
  try {
    const mPath = dataPath("sessions", state.sessionId, "meta.json");
    const meta = JSON.parse(readFileSync(mPath, "utf-8")) as Record<string, unknown>;
    meta.owner = { agentId, name: state.instanceName };
    writeFileSync(mPath, JSON.stringify(meta, null, 2), "utf-8");
  } catch (e) { reportError("session.persist", e); /* best-effort — never break boot or rename */ }
}

/** Per-session custom role loaded from meta.json at boot. */
export function loadPersistentRole(state: ReadyRuntimeState): void {
  try {
    const mPath = dataPath("sessions", state.sessionId, "meta.json");
    const meta = JSON.parse(readFileSync(mPath, "utf-8")) as { role?: unknown };
    if (typeof meta?.role === "string") state.persistentRole = meta.role;
  } catch { /* meta.json may not exist yet */ }
}

/** Stamp the desktop-passed role into meta.json (writes even ""). */
export function stampRoleMeta(state: ReadyRuntimeState): void {
  const role = process.env.OUROBOROS_ROLE;
  if (role === undefined) return;
  try {
    const mPath = dataPath("sessions", state.sessionId, "meta.json");
    const meta = JSON.parse(readFileSync(mPath, "utf-8")) as Record<string, unknown>;
    meta.role = role;
    writeFileSync(mPath, JSON.stringify(meta, null, 2), "utf-8");
  } catch (e) { reportError("session.persist", e); /* best-effort — never break boot */ }
}

/** Load per-session token usage + cost bucket from meta.json. */
export function loadPersistentUsage(state: ReadyRuntimeState): void {
  try {
    const mPath = dataPath("sessions", state.sessionId, "meta.json");
    const meta = JSON.parse(readFileSync(mPath, "utf-8")) as { usage?: typeof state.persistentUsage };
    if (meta?.usage) {
      state.persistentUsage.cumulative = meta.usage.cumulative ?? null;
      state.persistentUsage.last = meta.usage.last ?? null;
      if (meta.usage.cost) state.persistentUsage.cost = { dayKey: meta.usage.cost.dayKey ?? "", dayUsd: Number(meta.usage.cost.dayUsd) || 0, sessionUsd: Number(meta.usage.cost.sessionUsd) || 0 };
    }
  } catch (e) { reportError("session.persist", e); /* meta.json may not exist yet — keep zeros */ }
}

export function persistUsageMeta(state: ReadyRuntimeState): void {
  try {
    const mPath = dataPath("sessions", state.sessionId, "meta.json");
    const meta = JSON.parse(readFileSync(mPath, "utf-8")) as Record<string, unknown>;
    meta.usage = state.persistentUsage;
    writeFileSync(mPath, JSON.stringify(meta, null, 2), "utf-8");
  } catch (e) { reportError("session.persist", e); /* best-effort — never break a turn */ }
}

/** Persist the resumable run-state snapshot (no rendering; repl wrapper prints). */
export function saveSessionState(state: ReadyRuntimeState): void {
  const dir = dataPath("sessions", state.sessionId);
  if (!fexists(dir)) { try { mkdirSync(dir, { recursive: true }); } catch { return; } }
  const statePath = join(dir, "session-state.json");
  const recentConversation = state.userInputs.slice(-10).map((inp: string) => ({ role: "user", content: inp }));
  const tasks = (state.services.taskRegistry as any)?.getAllTasks?.() ?? [];
  const snapshot = { savedAt: new Date().toISOString(), sessionId: state.sessionId, model: state.model, conversationHistory: state.conversationHistory.slice(-40), userInputs: state.userInputs.slice(-20), memoryCounts: state.services.memoryStorage?.counts(), activeAgentCount: state.activeAgents, ctxUsage: state.ctxUsage, tokenRate: state.tokenRate, goal: state.activeGoal, todos: state.todoList, tasks };
  try { writeFileSync(statePath, JSON.stringify(snapshot, null, 2), "utf-8"); } catch (e) { reportError("session.persist", e); /* best-effort */ }
}

/** Apply a saved run-state to the live state (no rendering; repl wrapper prints todos). */
export function applyRunState(state: ReadyRuntimeState, sid: string): void {
  const s = readRunState(dataPath("sessions", sid));
  state.activeGoal = s.goal;
  // The loaded history/run-state now belongs to the CURRENT session: `resume`
  // loads it into a fresh sessionId, `continue` pins the old one. Binding to
  // `sid` would make the first queryLoop see activeGoalSession !== sessionId
  // and clear the restored goal.
  state.activeGoalSession = state.sessionId;
  state.goalRow = null;
  state.todoList = s.todos.map((t: any) => ({ id: t.id, content: t.content, status: t.status }));
  (state.services.taskRegistry as any)?.restore(s.tasks);
}
