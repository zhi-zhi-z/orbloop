// Deterministic provider for desktop/permission protocol E2E: each user turn
// requests a write to `probe-perm.txt`; after the tool result (role "tool"),
// the next step returns final text. Works for allow and deny paths and repeated
// queries in one engine process.
export default {
  provider: {
    async *call(params: any) {
      const messages = Array.isArray(params?.messages) ? params.messages : [];
      const last = messages[messages.length - 1];
      if (last?.role === "tool") {
        yield { type: "text_delta", delta: "permission-flow-done" };
        yield { type: "usage", totalTokens: 8, promptTokens: 5, completionTokens: 3 };
        return;
      }
      yield { type: "tool_use_start", id: "perm-call-1", name: "ouroboros:write", index: 0 };
      yield { type: "tool_use_stop", id: "perm-call-1", name: "ouroboros:write", parsedArgs: { path: "probe-perm.txt", content: "approved-by-desktop\n" }, rawArgs: "{}" };
    },
  },
};
