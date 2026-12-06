// =============================================================================
// Display history — replay a transcript into the messages the model resumes with.
//
// A compressed conversation is persisted as a CONTEXT_SUMMARY event. Replaying it
// must yield exactly one system row carrying SUMMARY_TAG (so the history budget
// pins it), marked `internal` so the desktop keeps it out of the chat. The
// "历史已压缩 N 条" human line is intentionally NOT emitted (2026-10-17).
// =============================================================================

import type { FormattedMessage } from "../types/messages.js";
import { SUMMARY_TAG } from "./history-budget.js";

export interface DisplayMessage extends FormattedMessage {
  /** UI-only row (rendered in the transcript panel; never sent to the model). */
  display?: boolean;
  /** Model-only row (the desktop filters it out of the chat). */
  internal?: boolean;
}

interface TranscriptEventLike {
  type: string;
  payload?: Record<string, unknown>;
}

/** Format a CONTEXT_SUMMARY frame, or null for an empty/broken summary. */
function summaryRow(payload: Record<string, unknown> | undefined): DisplayMessage | null {
  const summary = typeof payload?.summary === "string" ? payload.summary.trim() : "";
  if (!summary) return null;
  const summarized = Number(payload?.summarized);
  const count = Number.isFinite(summarized) && summarized > 0 ? Math.floor(summarized) : 0;
  return {
    role: "system",
    content: `[更早的 ${count} 条对话已压缩为以下摘要]\n${SUMMARY_TAG}\n${summary}`,
    internal: true,
  };
}

/**
 * Replay transcript events into resume-time messages.
 * Ordinary turns keep their plain role/content shape; a CONTEXT_SUMMARY frame
 * becomes one internal system row (no display row).
 */
export function deriveDisplayMessages(events: TranscriptEventLike[]): { messages: DisplayMessage[] } {
  const messages: DisplayMessage[] = [];
  for (const ev of events) {
    const payload = ev?.payload ?? {};
    switch (ev?.type) {
      case "USER_INPUT": {
        const text = typeof payload.text === "string" ? payload.text : "";
        if (text) messages.push({ role: "user", content: text });
        break;
      }
      case "LLM_RESPONSE_COMPLETE": {
        const text = typeof payload.fullText === "string" ? payload.fullText : "";
        if (text) messages.push({ role: "assistant", content: text });
        break;
      }
      case "CONTEXT_SUMMARY": {
        const row = summaryRow(payload);
        if (row) messages.push(row);
        break;
      }
      default:
        break;
    }
  }
  return { messages };
}
