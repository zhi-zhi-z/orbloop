// Like engine-permission-provider, but waits ORBLOOP_TEST_PROVIDER_DELAY_MS
// (default 1200ms) before answering each provider call, so desktop tests can
// revoke a grant while the engine is busy with a running query.
export default {
  provider: {
    async *call(params: any) {
      const delay = Number(process.env.ORBLOOP_TEST_PROVIDER_DELAY_MS || 1200);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      const messages = Array.isArray(params?.messages) ? params.messages : [];
      const last = messages[messages.length - 1];
      if (last?.role === "tool") {
        yield { type: "text_delta", delta: "slow-permission-done" };
        yield { type: "usage", totalTokens: 8, promptTokens: 5, completionTokens: 3 };
        return;
      }
      yield { type: "tool_use_start", id: "perm-call-1", name: "orbloop:write", index: 0 };
      yield { type: "tool_use_stop", id: "perm-call-1", name: "orbloop:write", parsedArgs: { path: "probe-perm.txt", content: "slow-approved\n" }, rawArgs: "{}" };
    },
  },
};
