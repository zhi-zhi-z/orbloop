// =============================================================================
// Ouroboros WeChat Work (企业微信) Bot — headless read-only entry
// =============================================================================
// Uses the shared repl runtime (bootstrap + handle.query): same queryLoop,
// ToolBatch, permission/caution pipeline, bash classifier, cost/turn limits,
// transcript and telemetry as CLI/desktop. A read-only headless allowlist is
// installed before bootstrap and enforced in both the model schema and
// ToolExecutor. Write/bash tools are NOT available from WeChat.
// =============================================================================

import { createWechatServer } from "./wechat/server.js";
import { createWechatSharedRuntime } from "./wechat/shared-runtime.js";

const PORT = parseInt(process.env["WECHAT_PORT"] || "9878");

const runtime = await createWechatSharedRuntime();
console.log(`🤖 Ouroboros WeChat Bot (shared runtime, read-only) :${PORT} session=${runtime.sessionId}`);

createWechatServer({
  enqueueQuery: async (input: string, _msgType: string) => {
    const text = await runtime.query(input);
    return { text, files: [] };
  },
}, PORT);

console.log(`   Health:   http://localhost:${PORT}/health\n`);
