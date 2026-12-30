// =============================================================================
// ONE classifier for model-call failures (issue #79).
//
// Before this table existed there were two verdicts for the same failure:
// `src/llm/retry.ts` knew ECONNRESET/ETIMEDOUT/… and dumped everything else into
// "transient" (so it retried), while `src/llm/error-guidance.ts` knew HTTP
// statuses and dumped everything else into "unknown" (so the screen said
// 「程序无法把这个错误归到已知类别」). A bare `Connection error.` from the
// OpenAI SDK hit both fallbacks at once: the transcript recorded
// `code=transient` while the terminal said the error was unrecognized.
//
// Both sides now read `classifyModelError()` below, and the retry budget
// (#86 / D1 of #89) hangs off the same verdict — one failure has one name, one
// explanation and one retry count.
//
// Decision order is part of the contract: did the provider answer at all?
// If it did, the HTTP status decides; if it did not, the transport layer does.
// =============================================================================

/** Every failure class the CLI, the desktop chat and the transcript share. */
export type ModelErrorKind =
  | "balance"
  | "auth"
  | "model-not-found"
  | "rate-limited"
  | "dns"
  | "refused"
  | "timeout"
  | "connection"
  | "invalid-json"
  | "context"
  | "server"
  | "content"
  | "aborted"
  | "unknown";

/** Transport-layer failure, only meaningful when no response came back. */
type TransportFailure = "dns" | "refused" | "timeout" | "connection" | "none";

export interface ModelErrorFacts {
  kind: ModelErrorKind;
  /** HTTP status, or 0 when the provider never answered. */
  status: number;
  /** D1's first question: did we get a server response? */
  hasResponse: boolean;
  transport: TransportFailure;
  /** Uppercased codes found on the error, its `cause` and `AggregateError.errors`. */
  codes: string[];
  message: string;
  /** Seconds the provider asked us to wait (429), when it said so. */
  retryAfterSeconds?: number;
}

/**
 * D1 of #89, kept as TWO ledgers that are never added together:
 *
 *  - `sameRequestRetries`: re-send the SAME request. Only a transport failure
 *    (plus 408) or 429/5xx qualifies. This is the only ledger printed as
 *    「正在重试（第 n/N 次）」 / 「N 次重试都失败」.
 *  - `shapeRecoveries`: change the request first, then issue it again — a 413
 *    rolls back + compresses, a 400 switches approach. Independent counters,
 *    printed as 「…（第 n/N 次恢复）」, never counted as retries.
 *
 * So D1's "400/413 get 0 retries" stays literally true: neither re-sends the
 * same request, both recover with a different one.
 */
interface SameRequestRetries {
  /** No response came back: DNS / refused / timeout / reset, and 408 (D1: 1). */
  transport: number;
  /** The provider answered and asked us to come back: 429 / 5xx (D1: 2). */
  answered: number;
}

interface ShapeRecoveries {
  /** 413: roll back + compress, then issue the smaller request (D1: 2). */
  contextCompress: number;
  /** 400 / protocol rejection: switch approach, then issue again (D1: 1). */
  strategySwitch: number;
}

export interface RetryPolicy {
  sameRequestRetries: SameRequestRetries;
  shapeRecoveries: ShapeRecoveries;
  /** First wait; doubled per retry, capped by `maxDelayMs`. */
  baseDelayMs: number;
  /** Hard ceiling for a single wait (D1: 30s). */
  maxDelayMs: number;
}

/** Caller override; each group is merged field by field. */
export interface RetryPolicyOverride {
  sameRequestRetries?: Partial<SameRequestRetries>;
  shapeRecoveries?: Partial<ShapeRecoveries>;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  sameRequestRetries: { transport: 1, answered: 2 },
  shapeRecoveries: { contextCompress: 2, strategySwitch: 1 },
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
};

/** Merge a partial override without half-replacing a nested group. */
export function resolveRetryPolicy(override?: RetryPolicyOverride): RetryPolicy {
  return {
    sameRequestRetries: {
      ...DEFAULT_RETRY_POLICY.sameRequestRetries,
      ...(override?.sameRequestRetries ?? {}),
    },
    shapeRecoveries: {
      ...DEFAULT_RETRY_POLICY.shapeRecoveries,
      ...(override?.shapeRecoveries ?? {}),
    },
    baseDelayMs: override?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: override?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
  };
}

const DNS_CODES = ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ENODATA"];
const REFUSED_CODES = ["ECONNREFUSED"];
const TIMEOUT_CODES = [
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
];
const RESET_CODES = ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** Status from the common shapes: `status`, `statusCode`, `response.status`. */
function statusOf(error: unknown): number {
  const e = asRecord(error);
  if (!e) return 0;
  const response = asRecord(e.response);
  for (const raw of [e.status, e.statusCode, response?.status]) {
    if (typeof raw === "string" && raw.trim() === "") continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  return 0;
}

/** `retry-after` in seconds: plain object, Headers, or response headers. */
function retryAfterOf(error: unknown): number | undefined {
  const rec = asRecord(error);
  const response = asRecord(rec?.response);
  for (const headers of [rec?.headers, response?.headers]) {
    if (!headers) continue;
    let raw: unknown;
    const getter = asRecord(headers)?.get;
    if (typeof getter === "function") {
      try { raw = (getter as (k: string) => unknown).call(headers, "retry-after"); } catch { raw = undefined; }
    } else {
      const h = asRecord(headers) ?? {};
      raw = h["retry-after"] ?? h["Retry-After"];
    }
    const n = Number(String(raw ?? "").trim());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

/** Error codes anywhere in the cause/aggregate chain (undici wraps the socket error). */
function codesOf(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || seen.has(node)) return;
    const rec = asRecord(node);
    if (!rec) return;
    seen.add(node);
    if (typeof rec.code === "string") codes.push(rec.code.toUpperCase());
    walk(rec.cause, depth + 1);
    if (Array.isArray(rec.errors)) for (const child of rec.errors) walk(child, depth + 1);
  };
  walk(error, 0);
  return codes;
}

/** Every message on the chain, lowercased — SDK wrappers hide the real one in `cause`. */
function textOf(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || seen.has(node)) return;
    if (typeof node === "string") { parts.push(node); return; }
    const rec = asRecord(node);
    if (!rec) return;
    seen.add(node);
    if (typeof rec.message === "string") parts.push(rec.message);
    walk(rec.cause, depth + 1);
    if (Array.isArray(rec.errors)) for (const child of rec.errors) walk(child, depth + 1);
  };
  walk(error, 0);
  return parts.join(" ").toLowerCase();
}

function messageOf(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    return typeof error === "string" ? error : String(error ?? "");
  } catch {
    return "";
  }
}

/**
 * Only an explicit interrupt counts. Scanning the message for `aborted` was a
 * bug: Node's `TimeoutError` says "The operation was aborted due to timeout",
 * so a timed-out call was silently classified as user-cancelled — never retried
 * and never explained (issue #79 follow-up). A 5xx body that merely contains the
 * word must be left to the status branch.
 */
function isAbort(error: unknown): boolean {
  const rec = asRecord(error);
  if (!rec) return false;
  if (rec.name === "AbortError" || rec.name === "APIUserAbortError") return true;
  return rec.code === "ABORT_ERR";
}

/** A body that never parsed: the endpoint is probably not OpenAI-compatible. */
function isInvalidJson(error: unknown, message: string): boolean {
  return (
    error instanceof SyntaxError ||
    /unexpected token|is not valid json|unexpected end of json|json\.parse/i.test(message) ||
    /<!doctype|<html/i.test(message)
  );
}

function isTlsCode(code: string): boolean {
  return /^(CERT_|ERR_TLS|ERR_SSL|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO_SELF_SIGNED_CERT)/.test(code) || code === "EPROTO";
}

/** HTTP answered: the status (plus a message hint for ambiguous 400s) decides. */
function kindForStatus(status: number, message: string): ModelErrorKind {
  const lower = message.toLowerCase();
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "balance";
  if (status === 404) return "model-not-found";
  if (status === 408) return "timeout";
  if (status === 429) return "rate-limited";
  if (status === 413) return "context";
  if (status === 400) {
    if (lower.includes("invalid api key") || lower.includes("authentication") || lower.includes("unauthorized")) return "auth";
    if (lower.includes("insufficient") || message.includes("余额")) return "balance";
    if (lower.includes("context length") || lower.includes("maximum context") || lower.includes("context too long")) return "context";
    if (lower.includes("rate limit") || lower.includes("too many requests")) return "rate-limited";
    return "content";
  }
  if (status >= 500 && status <= 599) return "server";
  if (status >= 400 && status <= 499) return "content";
  return "unknown";
}

/** No response: the socket/DNS layer decides. */
function transportKind(codes: string[], text: string): TransportFailure {
  if (codes.some((c) => DNS_CODES.includes(c))) return "dns";
  if (codes.some((c) => REFUSED_CODES.includes(c))) return "refused";
  if (codes.some((c) => TIMEOUT_CODES.includes(c))) return "timeout";
  if (codes.some((c) => RESET_CODES.includes(c) || isTlsCode(c))) return "connection";
  if (/getaddrinfo|eai_again|\bdns\b/.test(text)) return "dns";
  if (/timed? ?out|timeout/.test(text)) return "timeout";
  if (/socket hang up|connection reset|other side closed|econnreset|\bepipe\b/.test(text)) return "connection";
  if (/certificate|self signed|self-signed|tls handshake|ssl/.test(text)) return "connection";
  // The OpenAI SDK's APIConnectionError carries exactly this sentence and puts
  // nothing on the cause chain, so it has to be matched by text (issue #79).
  if (/connection error|fetch failed|network|econnrefused|und_err_/.test(text)) return "connection";
  return "none";
}

/** Status numbers embedded in a plain message (some providers throw bare Errors). */
function embeddedStatus(message: string): number {
  const hit = /(?:^|[^0-9])(4[0-9]{2}|5[0-9]{2})(?:[^0-9]|$)/.exec(message);
  return hit ? Number(hit[1]) : 0;
}

function hintKind(text: string, message: string): ModelErrorKind {
  if (text.includes("invalid api key") || text.includes("authentication") || text.includes("unauthorized")) return "auth";
  if (text.includes("insufficient") || message.includes("余额")) return "balance";
  if (/model not found|no such model|unknown model|does not exist/.test(text)) return "model-not-found";
  if (text.includes("context length") || text.includes("maximum context") || text.includes("context too long")) return "context";
  if (text.includes("rate limit") || text.includes("too many requests")) return "rate-limited";
  if (text.includes("bad request") || text.includes("invalid request") || text.includes("content filter")) return "content";
  if (text.includes("internal server error") || text.includes("service unavailable") || text.includes("bad gateway")) return "server";
  return "unknown";
}

/**
 * Classify any thrown value from a model call. Pure: it only reads the error,
 * its `cause` chain and any `AggregateError.errors` (undici's usual shape).
 */
export function classifyModelError(error: unknown): ModelErrorFacts {
  const status = statusOf(error);
  const codes = codesOf(error);
  const message = messageOf(error);
  const text = textOf(error);
  const retryAfterSeconds = retryAfterOf(error);

  const facts = (kind: ModelErrorKind, transport: TransportFailure = "none"): ModelErrorFacts => ({
    kind,
    status,
    hasResponse: status > 0,
    transport,
    codes,
    message,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  });

  // A user interrupt is not a provider failure: never retried, never explained.
  if (isAbort(error)) return facts("aborted");

  // The provider answered — D1 says status first.
  if (status >= 400) return facts(kindForStatus(status, message));

  // No usable status: a body we could not parse means the endpoint is not
  // OpenAI-compatible (a 200 with HTML, or a JSON parser error).
  if (isInvalidJson(error, message)) return facts("invalid-json");

  const transport = transportKind(codes, text);
  if (transport !== "none") return facts(transport, transport);

  // Bare messages that embed the status ("401 Unauthorized", "upstream 503").
  const embedded = embeddedStatus(message);
  if (embedded >= 400) return facts(kindForStatus(embedded, message));

  const hint = hintKind(text, message);
  return facts(hint);
}

/** True when re-sending the SAME request can plausibly succeed. */
export function resendableKind(kind: ModelErrorKind): boolean {
  return kind === "dns" || kind === "refused" || kind === "timeout" || kind === "connection"
    || kind === "rate-limited" || kind === "server";
}

/** Same-request retry budget for this class (0 = the request is never re-sent). */
export function sameRequestRetriesOf(kind: ModelErrorKind, policy: RetryPolicy = DEFAULT_RETRY_POLICY): number {
  if (kind === "dns" || kind === "refused" || kind === "timeout" || kind === "connection") return policy.sameRequestRetries.transport;
  if (kind === "rate-limited" || kind === "server") return policy.sameRequestRetries.answered;
  return 0;
}

/** Shape-recovery budget for this class (0 = no automatic continuation). */
export function shapeRecoveriesOf(kind: ModelErrorKind, policy: RetryPolicy = DEFAULT_RETRY_POLICY): number {
  if (kind === "context") return policy.shapeRecoveries.contextCompress;
  if (kind === "content") return policy.shapeRecoveries.strategySwitch;
  return 0;
}

/**
 * Wait before same-request retry number `retryIndex` (1-based). Doubles from
 * `baseDelayMs`, honours `Retry-After` for BOTH 429 and 5xx (the provider asked
 * us to come back later in either case), and never exceeds `maxDelayMs`
 * (D1 caps a single wait at 30s).
 */
export function retryDelayMs(
  kind: ModelErrorKind,
  retryIndex: number,
  options: { policy?: RetryPolicy; retryAfterSeconds?: number } = {},
): number {
  const policy = options.policy ?? DEFAULT_RETRY_POLICY;
  const backoff = policy.baseDelayMs * 2 ** Math.max(0, retryIndex - 1);
  const honoursRetryAfter = kind === "rate-limited" || kind === "server";
  const asked = honoursRetryAfter && options.retryAfterSeconds ? options.retryAfterSeconds * 1000 : 0;
  return Math.min(policy.maxDelayMs, Math.max(backoff, asked));
}
