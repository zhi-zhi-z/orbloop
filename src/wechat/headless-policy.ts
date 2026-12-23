// Compatibility facade for the WeChat read-only surface. There is NO local
// allowlist copy here: the canonical policy is READ_ONLY_TOOL_FQNS in
// security/headless-policy.ts (identity-tested), so the two cannot drift.
// WeChat locks that surface as a one-way base in shared-runtime.ts.
import { READ_ONLY_TOOL_FQNS } from "../security/headless-policy.js";
export const WECHAT_ALLOWED_TOOLS: ReadonlySet<string> = READ_ONLY_TOOL_FQNS;

export function wechatToolAllowed(fqn: string): boolean {
  return READ_ONLY_TOOL_FQNS.has(fqn);
}

/** Read-only indicator exposed for docs/tests; bash and all write tools are excluded. */
export function wechatWritesAllowed(): boolean {
  return READ_ONLY_TOOL_FQNS.has("ouroboros:bash");
}
