// =============================================================================
// src/observability/ui-log-redact.ts — make a recorded screen safe to ship.
//
// A trial feedback pack copies data/logs/ui-<sessionId>.log to the maintainer,
// so that file must not carry live credentials or the user's real home path.
// The rules live here, in one place, as plain string -> string work: the
// packaging script has to apply the same rules in PowerShell, so nothing below
// depends on Node beyond `homedir()` (the default for `home`).
//
// Rules. Every placeholder is fixed-length: a redacted value must never reveal
// how long the original was.
//
//   sk-[A-Za-z0-9_-]{16,}                       -> sk-***
//   ghp_… / github_pat_… / xox[abp]-… / AKIA…   -> ***
//   Bearer <20+ chars>                          -> Bearer ***
//   Authorization: <value>                      -> Authorization: ***
//   scheme://user:token@host                    -> scheme://***@host
//
//   <home>/…   Windows, git-bash (/c/Users/…), WSL (/mnt/c/Users/…), \\?\
//              long-path form, ~, %USERPROFILE%           -> <home>/…
//
// The home rule compares normalized prefixes (separators interchangeable, case
// insensitive) and rewrites the match — prefix plus the relative tail — with
// `<home>` and backslash separators, so one path never appears in two shapes.
// Only the home directory is touched: other user names, e-mails and IPs stay.
//
// Chunking. The tee sees the screen in arbitrary pieces, so `sk-` can arrive in
// one write and the key body in the next. `UiLogRedactor` holds back the tail
// that could still grow into a match and re-reads it with the next piece.
// =============================================================================

import { homedir } from "node:os";

/** Fixed-length stand-in for a credential value. */
export const SECRET_PLACEHOLDER = "***";
/** Fixed stand-in for the user's home directory prefix. */
export const HOME_PLACEHOLDER = "<home>";

export interface RedactOptions {
  /** Home directory to strip. Defaults to this user's; tests pin their own. */
  home?: string;
}

/** One credential shape, applied in order (earlier rules claim their text). */
interface RedactionRule {
  readonly name: string;
  readonly re: RegExp;
  readonly to: string;
}

/**
 * Credential rules. Ordered deliberately:
 *   - URL userinfo first, so `https://u:sk-…@host` loses the whole userinfo;
 *   - `Authorization:` before bare `Bearer`, so a header value is replaced once
 *     instead of leaving `Authorization: Bearer ***` half-redacted.
 */
const SECRET_RULES: readonly RedactionRule[] = [
  {
    name: "url-userinfo",
    re: /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]*@/gi,
    to: `$1${SECRET_PLACEHOLDER}@`,
  },
  {
    name: "authorization-value",
    re: /(\bAuthorization\s*[:=]\s*)(?:[A-Za-z]+\s+)?[^\s"',;]+/gi,
    to: `$1${SECRET_PLACEHOLDER}`,
  },
  {
    name: "bearer-token",
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
    to: `Bearer ${SECRET_PLACEHOLDER}`,
  },
  {
    name: "sk-key",
    re: /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{16,}/g,
    to: `sk-${SECRET_PLACEHOLDER}`,
  },
  {
    name: "github-token",
    re: /\b(?:ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g,
    to: SECRET_PLACEHOLDER,
  },
  {
    name: "slack-token",
    re: /\bxox[abp]-[A-Za-z0-9-]{10,}/g,
    to: SECRET_PLACEHOLDER,
  },
  {
    name: "aws-access-key-id",
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    to: SECRET_PLACEHOLDER,
  },
];

/** Escape everything a path segment can contain that the regex engine reads. */
function escapeSegment(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One spelling of the home prefix; separators are "/" in the canonical form. */
interface HomeVariant {
  readonly text: string;
  /** What has to follow it, so `~5` or `<home>abc` is never a "path". */
  readonly guard: string;
}

const PATH_BOUNDARY = "(?![A-Za-z0-9_\\u3400-\\u9FFF-])";

/** Canonical home: forward slashes, no trailing separator, no \\?\ prefix. */
function canonicalHome(home: string): string {
  return home
    .trim()
    .replace(/^\\\\\?\\/, "")
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

/**
 * Every spelling the home directory shows up as in a terminal transcript:
 * `C:\Users\张三`, git-bash's `/c/Users/张三`, WSL's `/mnt/c/Users/张三`, the
 * `\\?\` long-path form, `~` and `%USERPROFILE%`. Longest first, so `/mnt/c/…`
 * wins over `/c/…` at the same start position.
 */
function homeVariants(home: string): HomeVariant[] {
  const out: HomeVariant[] = [];
  const canon = canonicalHome(home);
  if (canon) {
    out.push({ text: canon, guard: PATH_BOUNDARY });
    const drive = /^([A-Za-z]):(\/.*)?$/.exec(canon);
    if (drive) {
      const rest = drive[2] ?? "";
      out.push({ text: `/${drive[1]}${rest}`, guard: PATH_BOUNDARY });
      out.push({ text: `/mnt/${drive[1]}${rest}`, guard: PATH_BOUNDARY });
      out.push({ text: `//?/${drive[1]}:${rest}`, guard: PATH_BOUNDARY });
    }
  }
  out.push({ text: "%USERPROFILE%", guard: "" });
  out.push({ text: "~", guard: "(?=[\\\\/]|$)" });
  return out.sort((a, b) => b.text.length - a.text.length);
}

/** Relative tail of a home path: separators normalized, everything else kept. */
const PATH_TAIL = "([^\\s\"'`<>|]*)";

/**
 * Token starts whose spelling must never be cut in half by a chunk boundary:
 * `sk-` in one write and the key in the next leaves neither piece matching a
 * rule, so both pieces would be written as they are. Same for a URL scheme
 * (`https:` + `//user:pass@host`): the userinfo rule needs the colon in the
 * same piece.
 */
const MARKERS = [
  "sk-",
  "ghp_",
  "github_pat_",
  "xoxa-",
  "xoxb-",
  "xoxp-",
  "akia",
  "bearer",
  "basic",
  "authorization",
  "://",
];

const MARKER_PREFIXES: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (const marker of MARKERS) {
    for (let k = 1; k <= marker.length; k++) set.add(marker.slice(0, k));
  }
  return set;
})();

interface PathMatcher {
  readonly re: RegExp;
  /** A home path whose relative tail is still open at the end of the buffer. */
  readonly openRe: RegExp;
  readonly prefixes: Set<string>;
  /** Longest home spelling: the deepest tail that may be in flight. */
  readonly maxPrefix: number;
}

function buildPathMatcher(home: string): PathMatcher {
  const variants = homeVariants(home);
  const alternatives = variants.map((v) => v.text.split("/").map(escapeSegment).join("[\\\\/]+") + v.guard);
  const prefixes = new Set<string>(MARKER_PREFIXES);
  let maxPrefix = 0;
  for (const v of variants) {
    const text = v.text.toLowerCase();
    maxPrefix = Math.max(maxPrefix, text.length);
    // Every prefix counts, including the whole spelling: `C:\Users\张` may still
    // grow into `C:\Users\张三`.
    for (let k = 1; k <= text.length; k++) prefixes.add(text.slice(0, k));
  }
  const group = `(?:${alternatives.join("|")})`;
  return {
    // The group matters: without it the tail would only bind to the last
    // alternative and every other spelling would keep its separators.
    re: new RegExp(`${group}${PATH_TAIL}`, "gi"),
    // Same match, but only when the path runs to the end of the buffer: its
    // separators still have to be normalized, so the piece may not be cut until
    // the path is complete.
    openRe: new RegExp(`${group}${PATH_TAIL}$`, "i"),
    prefixes,
    maxPrefix,
  };
}

let cache: { home: string; matcher: PathMatcher } | null = null;

/** Matchers are rebuilt only when the home directory changes. */
function matcherFor(home: string): PathMatcher {
  if (!cache || cache.home !== home) cache = { home, matcher: buildPathMatcher(home) };
  return cache.matcher;
}

/**
 * Redact one complete piece of terminal text. Pure: same input, same output,
 * no I/O — the packaging script can mirror this rule for rule.
 */
export function redactUiLogText(text: string, opts: RedactOptions = {}): string {
  if (!text) return text;
  let out = text;
  for (const rule of SECRET_RULES) out = out.replace(rule.re, rule.to);
  const { re } = matcherFor(opts.home ?? homedir());
  return out.replace(re, (_match, tail: string) => `${HOME_PLACEHOLDER}${String(tail ?? "").replace(/\//g, "\\")}`);
}

/**
 * A match that is still open at the end of the buffer: the marker has arrived
 * but its body can still grow. Redacting such a tail would leave the marker in
 * one write and the secret in the next, so the tail is held instead.
 */
const IN_FLIGHT: readonly RegExp[] = [
  /(?<![A-Za-z0-9_])(?:sk-|ghp_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9._~+/=_-]*$/i,
  /\b(?:Bearer|Basic)\s+\S*$/i,
  // A header is one line: hold it until the line ends, otherwise the value
  // `Bearer <token>` would be cut off from `Authorization:` in the piece before
  // it and the header rule would no longer see a header.
  /\bAuthorization\s*[:=][^\n]*$/i,
  // Whole URL, not just "://…": the userinfo rule needs the scheme in the same
  // piece, so a cut behind the scheme would leave `https://user:pass@host`
  // unredacted once the halves are concatenated.
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]*$/i,
  // A trailing word is where every marker above starts: `sk`, `Bearer`,
  // `Authorization`, `https` — and, with the `:`/`/` that may already have
  // arrived, the beginning of a URL. Held until the next write tells us what it
  // is; a word is at most one flush of delay.
  /[a-z][a-z0-9+.-]*(?::\/{0,2})?$/i,
];

/**
 * Streaming redactor for the ui log: `push()` per observed piece, `end()` when
 * the stream is over. The concatenation of what it returns equals
 * `redactUiLogText()` of the concatenated input — no secret and no home path
 * can straddle a chunk boundary and survive.
 */
export class UiLogRedactor {
  private buf = "";
  private readonly home: string;
  private readonly openRe: RegExp;
  private readonly prefixes: Set<string>;
  private readonly maxPrefix: number;
  /**
   * Hard bound on the held tail. An unbroken run longer than this is not a
   * credential, and holding it would stall the log for no benefit.
   */
  private readonly maxHold = 4096;

  constructor(opts: RedactOptions = {}) {
    this.home = opts.home ?? homedir();
    const matcher = matcherFor(this.home);
    this.openRe = matcher.openRe;
    this.prefixes = matcher.prefixes;
    this.maxPrefix = matcher.maxPrefix;
  }

  /** Redact as much of the stream as is settled; the rest waits for `end()` or the next push. */
  push(text: string): string {
    if (!text) return "";
    try {
      this.buf += text;
      const cut = this.safeCut();
      if (cut <= 0) return "";
      const head = this.buf.slice(0, cut);
      this.buf = this.buf.slice(cut);
      return redactUiLogText(head, { home: this.home });
    } catch {
      // A redaction failure must never reach the terminal or the disk: drop the
      // piece instead of writing it unredacted.
      this.buf = "";
      return "";
    }
  }

  /** End of stream: nothing can grow any more, so the held tail is settled. */
  end(): string {
    try {
      const rest = this.buf;
      this.buf = "";
      return redactUiLogText(rest, { home: this.home });
    } catch {
      this.buf = "";
      return "";
    }
  }

  /**
   * How much of the buffer may be redacted and written now: 0 keeps everything
   * (nothing arrived yet), `buf.length` means nothing is in flight.
   */
  private safeCut(): number {
    const s = this.buf;
    let cut = s.length;
    for (const re of IN_FLIGHT) {
      const m = re.exec(s);
      if (m && m.index < cut) cut = m.index;
    }
    // A home path that is still being typed cannot be cut: its relative tail is
    // what gets its separators normalized, and half a path would come back in
    // the other shape.
    const open = this.openRe.exec(s);
    if (open && open.index < cut) cut = open.index;
    // A tail that is a prefix of a marker or of a home spelling can still turn
    // into a match (`C:\Users\張` before the rest of the name). Normalization
    // here is per character (\\ -> /, lowercase), so offsets stay aligned.
    const window = s.slice(Math.max(0, s.length - this.maxPrefix));
    const lower = window.toLowerCase().replace(/\\/g, "/");
    if (lower.length === window.length) {
      for (let k = Math.min(lower.length, this.maxPrefix); k >= 1; k--) {
        if (this.prefixes.has(lower.slice(lower.length - k))) {
          cut = Math.min(cut, s.length - k);
          break;
        }
      }
    }
    if (s.length - cut > this.maxHold) cut = s.length - this.maxHold;
    return cut;
  }
}
