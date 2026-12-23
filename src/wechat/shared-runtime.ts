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
import { lockHeadlessToolset, setHeadlessToolAllowlist, clearHeadlessToolAllowlist } from "../security/headless-policy.js";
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
  // WeChat is unattended: install its read-only surface as a ONE-WAY base so a
  // bootstrap failure or clearHeadlessToolAllowlist() cannot re-open the process.
  // A test/custom allowlist may only narrow the canonical WeChat set.
  lockHeadlessToolset([...WECHAT_ALLOWED_TOOLS]);
  if (opts.allowlist) {
    const narrowed = [...opts.allowlist].filter((fqn) => WECHAT_ALLOWED_TOOLS.has(fqn));
    setHeadlessToolAllowlist(narrowed);
  }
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
    // Clear only the runtime narrowing; the one-way read-only base stays locked.
    clearHeadlessToolAllowlist();
    throw e;
  }
  if (!handle || typeof handle.query !== "function") {
    // Same: never release the read-only base on a malformed bootstrap result.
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
