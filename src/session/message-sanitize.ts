// =============================================================================
// Message sanitizer — fix orphaned tool messages and incomplete tool_calls.
//
// Shared by the live loop (`sanitizeConversationHistory`) and transcript resume
// (a truncated tail can start in the middle of a tool_call/tool_result pair, so
// the reconstructed history must be valid before it is returned to any caller).
// =============================================================================

export function sanitizeMessages(msgs: any[]): any[] {
  const cleaned: any[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool") {
      // Look back through cleaned to find the most recent assistant with tool_calls
      // (may not be immediate previous for parallel tool calls)
      let lastAsst: any = null;
      for (let j = cleaned.length - 1; j >= 0; j--) {
        if (cleaned[j].role === "assistant" && cleaned[j].toolCalls?.length > 0) {
          lastAsst = cleaned[j];
          break;
        }
      }
      if (!lastAsst) { continue; }
      const hasMatch = lastAsst.toolCalls?.some((tc: any) => tc.id === m.toolCallId);
      if (!hasMatch) { continue; }
    }
    if (m.role === "assistant" && m.toolCalls?.length > 0) {
      // Verify ALL tool_calls have tool results coming up (look past intervening tool msgs)
      const tcIds = new Set(m.toolCalls.map((tc: any) => tc.id));
      for (let j = i + 1; j < msgs.length && msgs[j].role === "tool"; j++) {
        tcIds.delete(msgs[j].toolCallId);
      }
      if (tcIds.size > 0) {
        cleaned.push({ role: "assistant", content: m.content || " " });
        continue;
      }
    }
    cleaned.push(m);
  }
  // Post-pass: if array ends with assistant+tool_calls, strip them
  const lastC = cleaned[cleaned.length - 1];
  if (lastC?.role === "assistant" && lastC.toolCalls?.length > 0) {
    cleaned[cleaned.length - 1] = { role: "assistant", content: lastC.content || " " };
  }
  return cleaned;
}
