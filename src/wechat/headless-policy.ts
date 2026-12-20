// WeChat headless entry runs unattended: its tool surface is a strict
// read-only allowlist. No bash/write/edit/rm/mkdir/docker/db/curl/github.
// This is enforced both when building the model's tool schema and immediately
// before every toolExecutor.execute call (a model cannot invoke unlisted tools).
export const WECHAT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "ouroboros:read",
  "ouroboros:ls",
  "ouroboros:search",
  "ouroboros:grep",
  "ouroboros:find",
  "ouroboros:view",
  "ouroboros:time",
  "ouroboros:memory",
  "ouroboros:load_skill",
  "ouroboros:webfetch",
  "ouroboros:websearch",
]);

export function wechatToolAllowed(fqn: string): boolean {
  return WECHAT_ALLOWED_TOOLS.has(fqn);
}

export function filterWechatTools<T extends { fqn: string }>(tools: T[]): T[] {
  return tools.filter((t) => wechatToolAllowed(t.fqn));
}

/** Read-only indicator exposed for docs/tests; bash and all write tools are excluded. */
export function wechatWritesAllowed(): boolean {
  return false;
}
