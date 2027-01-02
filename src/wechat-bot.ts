// =============================================================================
// OrbLoop WeChat Work (企业微信) Bot — headless read-only entry
// =============================================================================
// The ONLY supported WeChat entrypoint (run with `npm run wechat`). The CLI no
// longer starts WeChat inline on its writable queryLoop.
//
// Uses the shared repl runtime (bootstrap + handle.query): same queryLoop,
// ToolBatch, permission/caution pipeline, bash classifier, cost/turn limits,
// transcript and telemetry as CLI/desktop. A one-way read-only headless
// allowlist is installed BEFORE bootstrap and enforced in both the model schema
// and ToolExecutor. Write/bash tools are NOT available from WeChat.
// =============================================================================

import { spawn } from "node:child_process";
import { createWechatSharedRuntime } from "./wechat/shared-runtime.js";
import { reportError } from "./util/error-report.js";
import { scrubProxyEnv } from "./security/proxy-env.js";

const runtime = await createWechatSharedRuntime();
// Read after bootstrap so WECHAT_PORT from .env is honored (the old inline path
// also computed it after env loading).
const PORT = parseInt(process.env["WECHAT_PORT"] || "9878");
console.log(`🤖 OrbLoop WeChat Bot (shared runtime, read-only) :${PORT} session=${runtime.sessionId}`);
console.log("   Write/bash tools are disabled by a one-way read-only latch.");

// Load the HTTP server only AFTER bootstrap: it reads WECHAT_TOKEN /
// WECHAT_ENCODING_AES_KEY / WECHAT_CORP_ID at module import, and bootstrap is
// what loads .env. createWechatServer fails closed if any of them is missing.
const { createWechatServer } = await import("./wechat/server.js");

const server = createWechatServer({
  enqueueQuery: async (input: string, _msgType: string) => {
    const text = await runtime.query(input);
    return { text, files: [] };
  },
}, PORT, (p) => {
  console.log(`   Callback: http://localhost:${p}/wechat (AgentID: ${process.env["WECHAT_AGENT_ID"] || "?"})`);
  console.log(`   Health:   http://localhost:${p}/health\n`);
  // Best-effort public callback URL. The read-only latch stays in force whether
  // or not a tunnel is used. Set ORBLOOP_WECHAT_TUNNEL=0 to skip cloudflared.
  if (process.env["ORBLOOP_WECHAT_TUNNEL"] === "0") {
    console.log("   Tunnel:   disabled (ORBLOOP_WECHAT_TUNNEL=0)");
    return;
  }
  try {
    const cf = spawn("cloudflared", ["tunnel", "--url", `http://127.0.0.1:${p}`, "--no-autoupdate"], {
      stdio: ["ignore", "pipe", "pipe"], detached: false,
      // The tunnel talks to Cloudflare directly; it never needs the user's
      // proxy credential (see security/proxy-env.ts).
      env: scrubProxyEnv(),
    });
    const onData = (d: Buffer) => {
      const txt = d.toString();
      const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) console.log(`   Tunnel:   ${m[0]}/wechat`);
    };
    cf.stdout.on("data", onData);
    cf.stderr.on("data", onData);
    cf.on("error", (e) => { reportError("wechat-bot", e); });
    process.on("exit", () => { try { cf.kill(); } catch (e) { reportError("wechat-bot", e); } });
  } catch (e) { reportError("wechat-bot", e); }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    try { server.close(); } catch (e) { reportError("wechat-bot", e); }
    process.exit(0);
  });
}
