// Deterministic provider for the desktop engine-crash/restart E2E: a user turn
// containing CRASH_ENGINE terminates the engine process (simulating a crash);
// any other turn streams a fixed reply. Used with ORBLOOP_TEST=1 +
// ORBLOOP_TEST_PROVIDER_MODULE.
export default {
  provider: {
    async *call(params: any) {
      const messages = Array.isArray(params?.messages) ? params.messages : [];
      const last = messages[messages.length - 1];
      const text = typeof last?.content === "string" ? last.content : "";
      if (last?.role === "user" && text.includes("CRASH_ENGINE")) {
        process.exit(23);
      }
      yield { type: "text_delta", delta: "stable-ok" };
      yield { type: "usage", totalTokens: 5, promptTokens: 3, completionTokens: 2 };
    },
  },
};
