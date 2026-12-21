// E2E child for WeChat shared runtime smoke tests: real bootstrap() + local
// OpenAI-compatible stub server (configured via OUROBOROS_DATA_HOME/config.yaml).
export {};

const query = process.argv[2] ?? "ping";
try {
  const { createWechatSharedRuntime } = await import("../../src/wechat/shared-runtime.js");
  const rt = await createWechatSharedRuntime();
  const answer = await rt.query(query);
  await new Promise<void>((resolve) => {
    process.stdout.write("\nWECHAT_E2E_RESULT=" + JSON.stringify({ sessionId: rt.sessionId, answer }) + "\n", () => resolve());
  });
  // Let stdio handles flush before exiting (process.exit during a pending
  // Windows stdout write triggers a libuv assertion in the tsx child).
  await new Promise((r) => setTimeout(r, 150));
  process.exit(0);
} catch (e: any) {
  process.stderr.write("\nWECHAT_E2E_FATAL=" + String(e?.stack ?? e) + "\n");
  process.exit(1);
}
