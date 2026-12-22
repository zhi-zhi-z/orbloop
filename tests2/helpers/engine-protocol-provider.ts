// Deterministic provider for the real engine.ts protocol E2E.
export default {
  provider: {
    async *call(_params: any) {
      yield { type: "text_delta", delta: "protocol-ok" };
      yield { type: "usage", totalTokens: 6, promptTokens: 4, completionTokens: 2 };
    },
  },
};
