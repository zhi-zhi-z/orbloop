// =============================================================================
// Session persistence helpers (leaf functions).
// Extracted from src/repl.ts — these two functions are pure data/fs helpers with
// no runtimeState or rendering dependency, so repl/api can import them safely.
// =============================================================================
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync, mkdirSync, existsSync as fexists } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { reportError } from "../util/error-report.js";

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
