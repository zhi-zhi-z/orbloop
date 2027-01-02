// =============================================================================
// Proxy credential hygiene — defense-in-depth, NOT a sandbox.
//
// `shellEnv()` (tools/builtin-tools.ts) deletes *_API_KEY / *_TOKEN / *_SECRET /
// *_PASSWORD from a child's environment, which catches credentials stored in a
// variable NAME. A proxy credential is stored in a VALUE:
//
//     HTTPS_PROXY=http://user:pass@proxy.corp:8080
//
// So it survived every name-based filter and reached every child this process
// starts (bash, git, docker, MCP stdio servers, curl, reg/icacls). The same URL
// also comes back verbatim in provider error copy, in transcript events and in
// the ui log. Neither is a sandbox escape; both are needless exposure.
//
// Two rules, unconditional (there is deliberately no off switch):
//
//   1. scrubProxyEnv(): for every `*PROXY` variable (HTTP_PROXY, HTTPS_PROXY,
//      ALL_PROXY, NO_PROXY, any casing / prefix) drop the `user:pass@` userinfo
//      and keep `scheme://host:port`. Every other variable is passed through
//      untouched — the child still learns WHERE the proxy is, never WHO.
//   2. redactProxyCredentials(): the same URL in text becomes
//      `scheme://***@host:port`. The placeholder is fixed length, so neither the
//      credential nor its length survives.
//
// What this does NOT buy, stated plainly:
//   - it is not a boundary: a child can still read a credential from disk, from
//     its own config, or from a variable whose name does not end in PROXY;
//   - an authenticated proxy will answer 407 to a child that now has no
//     credentials (e.g. `curl` inside bash). That is the documented trade-off of
//     the first rule, not a regression — see the README security boundary.
// =============================================================================

/** Fixed-length stand-in, so a redacted value never reveals its length. */
const PLACEHOLDER = "***";

/**
 * Any variable whose name ends in PROXY: HTTP_PROXY / HTTPS_PROXY / ALL_PROXY /
 * NO_PROXY and the lowercase forms bash tools actually honour. Matched
 * case-insensitively and without a prefix list, so a user-invented
 * `CORP_HTTPS_PROXY` is covered too.
 */
function isProxyEnvName(name: string): boolean {
  return /PROXY$/i.test(name);
}

/**
 * Leading `user:pass@` of one proxy URL token — with or without a scheme. The
 * userinfo may not contain `/` or whitespace, so a path or query containing `@`
 * is left alone.
 */
const LEADING_USERINFO = /^(\s*)([A-Za-z][A-Za-z0-9+.-]*:\/\/)?[^/@\s]*@/;

/**
 * One token, `user:pass@` removed, quote/padding shape preserved.
 *
 * Windows `cmd /c set HTTPS_PROXY="http://u:p@h:8080"` stores the quotes IN the
 * value, and launchers / some .env loaders do the same. Without unwrapping, the
 * leading `"` stops the userinfo match and the credential would sail through.
 */
function stripOneToken(token: string): string {
  const quoted = /^(\s*)(["'])([\s\S]*)\2(\s*)$/.exec(token);
  const lead = quoted ? quoted[1] : "";
  const quote = quoted ? quoted[2] : "";
  const trail = quoted ? quoted[4] : "";
  let out = quoted ? quoted[3] : token;
  // Loop until nothing leads the value any more: `http://a@b@host` needs two
  // passes, and a password with a raw `@` can need more. Termination is
  // guaranteed — every pass that matches removes at least the `@`.
  while (out.includes("@")) {
    const next = out.replace(LEADING_USERINFO, (_m, space: string, scheme?: string) => `${space}${scheme ?? ""}`);
    if (next === out) break;
    out = next;
  }
  return `${lead}${quote}${out}${quote}${trail}`;
}

/**
 * `scheme://user:pass@host:port` → `scheme://host:port`, keeping scheme, host,
 * port and any path. A comma-separated value (NO_PROXY is a list) is handled per
 * token, and a value without userinfo is returned unchanged. Idempotent.
 */
export function stripProxyCredentials(value: string): string {
  if (typeof value !== "string" || !value.includes("@")) return value;
  return value.split(",").map(stripOneToken).join(",");
}

/**
 * A copy of `env` (default: this process's) with the credentials of every
 * `*PROXY` variable removed. The input is never mutated, non-proxy variables are
 * never touched, and a variable whose value has no `@` is left byte-identical.
 *
 * Same-process call sites (not child processes) can keep the original env: what
 * leaks is the child's view of it, not the app's own.
 */
export function scrubProxyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (!isProxyEnvName(key)) continue;
    const value = out[key];
    if (typeof value !== "string" || !value.includes("@")) continue;
    out[key] = stripProxyCredentials(value);
  }
  return out;
}

/**
 * Characters a URL userinfo may contain (RFC 3986), MINUS everything that also
 * delimits JSON, prose and shell words: no `"` `'` `,` `\` `{` `}` `[` `]`
 * `<` `>`. Without that, a line such as
 * `{"url":"https://example.com","pkg":"@scope/x"}` would match from `https://`
 * across the closing quote and comma into the NEXT field's `@`, rewriting
 * `url` and deleting `pkg` — text redaction must never change what was said.
 */
const CRED_CHARS = "[A-Za-z0-9._~%!$&()*+;=-]";

/**
 * `scheme://user:password@` in text. The `:` is required: a bare `user@host` is
 * a user name rather than a secret, so `https://git@github.com/...` in tool
 * output stays readable. Percent-encode anything outside CRED_CHARS inside a
 * credential, as a URL client requires anyway.
 */
const TEXT_USERINFO = new RegExp(`\\b([A-Za-z][A-Za-z0-9+.-]*:\\/\\/)(?:${CRED_CHARS}+:${CRED_CHARS}*)@`, "g");

/**
 * Redact credentials from proxy URLs inside text that leaves the process: error
 * copy, transcript payloads, chat text. `https://user:pass@host:8080` becomes
 * `https://***@host:8080`; text without a URL userinfo is returned unchanged.
 *
 * Every scheme is covered (`http`, `https`, `socks5`, `socks4`, …), because a
 * proxy URL is not necessarily HTTP.
 */
export function redactProxyCredentials(text: string): string {
  if (typeof text !== "string" || !text.includes("@")) return text;
  return text.replace(TEXT_USERINFO, (_m, scheme: string) => `${scheme}${PLACEHOLDER}@`);
}
