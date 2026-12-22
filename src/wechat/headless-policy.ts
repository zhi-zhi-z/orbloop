// WeChat headless entry runs unattended: its tool surface is a strict
// read-only allowlist. No bash/write/edit/rm/mkdir/docker/db/curl/github.
// This is enforced both when building the model's tool schema and immediately
// before every toolExecutor.execute call (a model cannot invoke unlisted tools).
import { READ_ONLY_TOOL_FQNS } from "../security/headless-policy.js";
export const WECHAT_ALLOWED_TOOLS: ReadonlySet<string> = READ_ONLY_TOOL_FQNS;

export function wechatToolAllowed(fqn: string): boolean {
  return WECHAT_ALLOWED_TOOLS.has(fqn);
}

/** Read-only indicator exposed for docs/tests; bash and all write tools are excluded. */
export function wechatWritesAllowed(): boolean {
  return false;
}
