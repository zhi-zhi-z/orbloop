// Deterministic provider for the desktop WORKSPACE E2E.
//
// Turn 1: write `a.txt` by RELATIVE path — it must land in the engine's cwd,
//         which is the selected workspace.
// Turn 2: write the ABSOLUTE path in ORBLOOP_TEST_OUTSIDE_WRITE — outside the
//         workspace, so it goes through the permission prompt and, once denied,
//         the write is refused with an "outside workspace" message.
// Turn 3: echo the last tool result so the test can assert that message.
export default {
  provider: {
    async *call(params: any) {
      const messages = Array.isArray(params?.messages) ? params.messages : [];
      const toolMsgs = messages.filter((m: any) => m?.role === "tool");
      const outside = String(process.env.ORBLOOP_TEST_OUTSIDE_WRITE || "").trim();
      if (toolMsgs.length === 0) {
        yield { type: "tool_use_start", id: "ws-call-1", name: "orbloop:write", index: 0 };
        yield { type: "tool_use_stop", id: "ws-call-1", name: "orbloop:write", parsedArgs: { path: "a.txt", content: "written-in-workspace\n" }, rawArgs: "{}" };
        return;
      }
      if (toolMsgs.length === 1 && outside) {
        yield { type: "tool_use_start", id: "ws-call-2", name: "orbloop:write", index: 0 };
        yield { type: "tool_use_stop", id: "ws-call-2", name: "orbloop:write", parsedArgs: { path: outside, content: "should-not-land\n" }, rawArgs: "{}" };
        return;
      }
      const lastTool = toolMsgs[toolMsgs.length - 1];
      const text = typeof lastTool?.content === "string" ? lastTool.content : JSON.stringify(lastTool?.content ?? "");
      yield { type: "text_delta", delta: text };
      yield { type: "usage", totalTokens: 8, promptTokens: 5, completionTokens: 3 };
    },
  },
};
