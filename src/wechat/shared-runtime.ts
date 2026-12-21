// Shared runtime bridge for WeChat.
//
// Instead of maintaining a second ReAct/tool loop, WeChat boots the exact same
// repl bootstrap used by the CLI/desktop engine (ENGINE_MODE) and calls its
// serialized `handle.query`. That gives WeChat the shared queryLoop, ToolBatch,
// permission/caution pipeline, bash classifier, turn/cost budgets, transcript,
// resume/rewind and telemetry.
//
// Read-only: a headless allowlist is installed before bootstrap and enforced in
// both mkTools (schema) and ToolExecutor (central execution gate). Writes stay
// disabled even though the underlying shared runtime supports them.
import { WECHAT_ALLOWED_TOOLS } from "./headless-policy.js";
import { setHeadlessToolAllowlist, clearHeadlessToolAllowlist } from "../security/headless-policy.js";
import { reportError } from "../util/error-report.js";

export interface WechatSharedHandle {
  query: (input: string) => Promise<string>;
  abort: () => void;
  sessionId: string;
}

export interface WechatRuntimeOptions {
  /** Test seam: inject a fake bootstrap instead of loading repl.ts. */
  bootstrap?: () => Promise<any>;
  allowlist?: readonly string[];
}

export async function createWechatSharedRuntime(opts: WechatRuntimeOptions = {}): Promise<WechatSharedHandle> {
  const allowlist = opts.allowlist ?? WECHAT_ALLOWED_TOOLS;
  setHeadlessToolAllowlist([...allowlist]);
  let handle: any;
  try {
    if (opts.bootstrap) {
      handle = await opts.bootstrap();
    } else {
      // Must be set before repl.ts is evaluated: ENGINE_MODE routes all CLI
      // output to stderr, skips the banner/update check/autostart, and bootstrap
      // does not start autonomy unless the engine wires a runner.
      if (process.env.OUROBOROS_ENGINE === undefined) process.env.OUROBOROS_ENGINE = "1";
      // Embedded (non-engine.ts) host: suppress repl's "use engine.ts" notice.
      if (process.env.OUROBOROS_EMBEDDED === undefined) process.env.OUROBOROS_EMBEDDED = "1";
      const { bootstrap } = await import("../repl.js");
      handle = await bootstrap();
    }
  } catch (e) {
    clearHeadlessToolAllowlist();
    throw e;
  }
  if (!handle || typeof handle.query !== "function") {
    clearHeadlessToolAllowlist();
    throw new Error("WeChat shared runtime: bootstrap did not return a query handle");
  }
  return {
    sessionId: String(handle.sessionId ?? ""),
    query: async (input: string): Promise<string> => {
      const text = String(input ?? "").trim();
      if (!text) return "";
      return String((await handle.query(text, "user")) ?? "");
    },
    abort: () => { try { handle.abort?.(); } catch (e) { reportError("wechat.shared-runtime", e); } },
  };
}
