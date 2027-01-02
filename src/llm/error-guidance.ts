// =============================================================================
// Error translation — turn a raw upstream/provider failure into the two things
// a non-technical user can act on:
//
//   what you see (one unlabeled sentence) → 原因 (why) → 下一步 (a command)
//
// The raw error is NEVER swallowed: it stays on an indented `原文：` line
// underneath for support/debugging. One table below is the only place each
// condition is worded (the desktop chat text is derived from it, so the CLI and
// the chat window cannot drift apart). Lines stay ≤ 80 terminal columns (CJK
// counts as 2).
//
// The KIND is not decided here — it comes from src/llm/error-classify.ts, the
// same table that writes `code=…` to the transcript, so the screen can no longer
// say 「无法归到已知类别」 while the log says `transient` (issue #79).
//
// Covers: 402 insufficient balance (still not retried), 401/403 bad key,
// 404 model not found (prints the configured base URL + model name), 400
// rejected request, 429 rate limit (quotes the provider's retry-after seconds),
// DNS failure vs connection refused vs timeout vs a dropped connection (four
// distinct causes and next steps), and a non-JSON reply (endpoint is probably
// not OpenAI-compatible).
// =============================================================================

import { displayWidth } from "../util/text-width.js";
import { redactProxyCredentials } from "../security/proxy-env.js";
import {
  classifyModelError,
  type ModelErrorFacts,
  type ModelErrorKind,
} from "./error-classify.js";

export interface ModelErrorContext {
  /** Configured base URL (the endpoint the request went to). */
  baseUrl?: string;
  /** Model name sent in the request body. */
  model?: string;
}

export interface ErrorGuidance {
  kind: ModelErrorKind;
  /** Short label reused by retry-progress lines ("余额不足"). */
  title: string;
  /** Full block, ready to print: what-you-see / 原因 / 下一步 / 命令 / 原文. */
  lines: string[];
  /** Same wording, flattened for the desktop chat bubble. */
  chatText: string;
  /** True when retrying cannot help (money/key/model-name problems). */
  fatal: boolean;
  /** Seconds the provider asked us to wait (429 retry-after), when present. */
  retryAfterSeconds?: number;
}

interface Template {
  kind: ModelErrorKind;
  title: string;
  phenomenon: string;
  cause: string;
  next: string;
  /**
   * Only set when the user really has to reconfigure something (/switch).
   * A "run orbloop again" line is not a next step for someone already at the
   * prompt: it throws away the session and re-runs the same failing call
   * (issue #85).
   */
  command?: string;
  fatal: boolean;
  /** Extra context lines (current model / endpoint / compatible example). */
  extra?: string[];
}

/** 4-space indent + 6 columns for `原文：` + content = 80 columns. */
const MAX_RAW_WIDTH = 70;
const RAW_INDENT = "    ";
const RAW_LABEL = "原文：";

/** Failures where the provider never answered — the network is the suspect. */
const CONNECTION_KINDS: ReadonlySet<ModelErrorKind> = new Set<ModelErrorKind>([
  "dns",
  "refused",
  "timeout",
  "connection",
]);

/**
 * Collapse to one line and cut on TERMINAL width, keeping a visible ellipsis.
 *
 * This text does NOT pass through `redactSecrets()` (that runs on tool output),
 * so a provider error quoting the proxy URL it dialled would print
 * `user:pass@host:port` here. The proxy userinfo is redacted first; the rest of
 * the message is kept verbatim for support.
 */
export function oneLineRaw(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const text = redactProxyCredentials(raw).replace(/\s+/g, " ").trim();
  const safe = text || "(no message)";
  let out = "";
  for (const ch of safe) {
    if (displayWidth(out + ch) > MAX_RAW_WIDTH - 1) return `${out}…`;
    out += ch;
  }
  return out;
}

const TEMPLATES = {
  balance: {
    kind: "balance",
    title: "余额不足",
    phenomenon: "余额不足，这次调用没发出去（HTTP 402）",
    cause: "访问密钥（API key）背后的账户没钱了，充值前每次调用都会被拒",
    next: "到服务商后台充值，回到这个会话里重新发一次",
    fatal: true,
  },
  auth: {
    kind: "auth",
    title: "认证失败",
    phenomenon: "认证失败，这次调用没发出去（HTTP 401/403）",
    cause: "访问密钥（API key）不对、过期，或没有这个模型的权限",
    next: "在 orbloop 里打开模型配置页，重新填密钥",
    command: "/switch",
    fatal: true,
  },
  "model-not-found": {
    kind: "model-not-found",
    title: "模型名对不上",
    phenomenon: "模型服务商说找不到这个模型（HTTP 404）",
    cause: "模型名和接口地址（base URL，配置里那串网址）里有一个写错了",
    next: "在 orbloop 里打开模型配置页，把写错的那一项改回来",
    command: "/switch",
    fatal: false,
  },
  "rate-limited": {
    kind: "rate-limited",
    title: "被限流",
    phenomenon: "被限流了，这次调用没发出去（HTTP 429）",
    cause: "同一把密钥短时间请求太多",
    next: "等几十秒再发一次；还失败就隔几分钟，或换一把密钥",
    fatal: false,
  },
  dns: {
    kind: "dns",
    title: "域名解析失败",
    phenomenon: "域名解析失败：这个网址找不到对应的服务器",
    cause: "域名拼错了，或这台机器连不上域名服务（DNS，把网址翻成地址的服务）",
    next: "先确认这台机器能上网，再核对接口地址里的域名",
    command: "/switch",
    fatal: false,
    extra: ["  · 如果用了代理：先关掉再试一次"],
  },
  refused: {
    kind: "refused",
    title: "连接被拒绝",
    phenomenon: "连接被拒绝：请求发到了，对面没有接收",
    cause: "接口地址或端口写错，也可能被网络策略、代理挡住了",
    next: "先核对接口地址和端口；和配置不符就改回来",
    command: "/switch",
    fatal: false,
    extra: ["  · 如果地址和端口都对：那么换手机热点，或先关掉代理再试一次"],
  },
  timeout: {
    kind: "timeout",
    title: "等待超时",
    phenomenon: "等待超时：到时间上限还没收到回复",
    cause: "网络太慢，或服务商在排队；不是配置写错",
    next: "重新发一次；连续超时就换个网络",
    fatal: false,
  },
  connection: {
    kind: "connection",
    title: "连接中断",
    phenomenon: "连接没建立起来：请求没送到接口（没拿到响应）",
    cause: "网络断了、对面在握手时断开，或被代理/防火墙挡住",
    next: "先做下面两行自检；仍失败就换网络（手机热点）再发一次",
    fatal: false,
    extra: [
      "  · 自检 1：在浏览器打开上面的地址，打不开就是网络问题",
      "  · 自检 2：浏览器能开、这里不行，就是只有浏览器走了代理",
    ],
  },
  "invalid-json": {
    kind: "invalid-json",
    title: "返回不是 JSON",
    phenomenon: "返回的不是 JSON（程序读不懂的数据格式）",
    cause: "这个接口地址多半不是 OpenAI 兼容接口",
    next: "在 orbloop 里把接口地址改成兼容入口（通常以 /v1 结尾）",
    command: "/switch",
    fatal: false,
  },
  context: {
    kind: "context",
    title: "内容超长",
    phenomenon: "这次请求超出了模型一次能读完的长度",
    cause: "对话历史和文件内容太长，模型读不完",
    next: "会自动压缩历史再试；仍失败就把任务拆小",
    fatal: false,
  },
  server: {
    kind: "server",
    title: "服务商出错",
    phenomenon: "模型服务商内部出错了（HTTP 5xx）",
    cause: "问题在服务商那边，不是你的配置写错",
    next: "过几分钟再发一次",
    fatal: false,
  },
  content: {
    kind: "content",
    title: "请求被拒绝",
    phenomenon: "服务商拒绝了这次请求（HTTP 4xx）",
    cause: "请求里有服务商不接受的字段或格式，重发同样的请求没有用",
    next: "会自动换个做法再试一次；仍失败就把下面原文反馈",
    fatal: false,
  },
  aborted: {
    kind: "aborted",
    title: "调用被取消",
    phenomenon: "这次调用被取消了",
    cause: "你中断了这次请求（Ctrl+C），没发完的部分不会再继续",
    next: "需要的话把同样的要求再发一次",
    fatal: true,
  },
  unknown: {
    kind: "unknown",
    title: "模型调用失败",
    phenomenon: "调用模型失败了，这条错误不属于已知的几类",
    cause: "不属于认证、余额、限流、超长、DNS、拒绝连接、超时中的任何一类",
    next: "先按下面两行自检；仍失败就把原文反馈给维护者",
    fatal: false,
    extra: [
      "  · 自检 1：在浏览器打开上面的地址，打不开就是网络问题",
      "  · 自检 2：浏览器能开、这里不行，就是只有浏览器走了代理",
    ],
  },
} satisfies Record<ModelErrorKind, Template>;

function modelContextLines(ctx: ModelErrorContext | undefined, kind: ModelErrorKind): string[] {
  const out: string[] = [];
  const model = String(ctx?.model ?? "").trim();
  // A configured endpoint may itself carry userinfo (`https://user:pass@host/v1`):
  // every line below is printed and shipped in feedback bundles, so redact first.
  const baseUrl = redactProxyCredentials(String(ctx?.baseUrl ?? "").trim());
  if (kind === "model-not-found" && model) out.push(`  · 当前模型：${model}`);
  // Connection failures and unclassified ones must name the endpoint they tried
  // (issue #80): without it the user has nothing to check and nothing to change.
  const wantsEndpoint = kind === "model-not-found" || kind === "invalid-json"
    || kind === "auth" || kind === "balance" || kind === "unknown"
    || CONNECTION_KINDS.has(kind);
  if (wantsEndpoint && baseUrl) out.push(`  · 当前接口地址：${baseUrl}`);
  if (kind === "invalid-json") out.push("  · 兼容示例：https://api.deepseek.com/v1");
  // This build reads no system proxy settings, so a proxy-only network cannot
  // work — say so instead of offering a step that has no effect. (Proxy support
  // is tracked separately; see the PR body.)
  if (CONNECTION_KINDS.has(kind) || kind === "unknown") {
    out.push("  · 本版本不读系统代理：只有代理能联网时，请换能直连的网络");
  }
  return out;
}

/**
 * Translate a provider/network failure into the fixed what-you-see / 原因 /
 * 下一步 block. Pure: pass the configured endpoint + model name so the 404 hint
 * can name exactly which two values to fix.
 */
export function explainModelError(error: unknown, ctx: ModelErrorContext = {}): ErrorGuidance {
  return guidanceFromFacts(classifyModelError(error), error, ctx);
}

/** Same block, for callers that already classified the failure. */
export function guidanceFromFacts(
  facts: ModelErrorFacts,
  error: unknown,
  ctx: ModelErrorContext = {},
): ErrorGuidance {
  const kind = facts.kind;
  const template: Template = TEMPLATES[kind];
  const retryAfterSeconds = kind === "rate-limited" ? facts.retryAfterSeconds : undefined;
  // 429 is the one case where the wait belongs in both the cause and the step:
  // how long to wait, and what to do once that wait is over.
  const cause = retryAfterSeconds
    ? `${template.cause}；服务商要求先等 ${retryAfterSeconds} 秒`
    : template.cause;
  const next = retryAfterSeconds
    ? `等满 ${retryAfterSeconds} 秒再发一次；还失败就隔几分钟，或换一把密钥`
    : template.next;
  const lines = [
    `  ✕ ${template.phenomenon}`,
    `  · 原因：${cause}`,
    ...modelContextLines(ctx, kind),
    ...(template.extra ?? []),
    `  · 下一步：${next}`,
    ...(template.command ? [`  → ${template.command}`] : []),
    `${RAW_INDENT}${RAW_LABEL}${oneLineRaw(error)}`,
  ];
  const chatText = `${template.phenomenon}。${next}${template.command ? `：${template.command}` : ""}`;
  return {
    kind,
    title: template.title,
    lines,
    chatText,
    fatal: template.fatal,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  };
}

/** Endpoint + model name actually in use, for the 404/auth hints. */
export function modelEndpointContext(
  config: unknown,
  providerName?: string,
  resolvedModel?: string,
): ModelErrorContext {
  const cfg = (config ?? {}) as {
    providers?: Array<{ name?: unknown; baseUrl?: unknown; models?: unknown }>;
    model?: { apiEndpoint?: unknown; model?: unknown };
  };
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];
  const hit = providers.find((p) => p && typeof p.name === "string" && p.name === providerName);
  const models = Array.isArray(hit?.models) ? (hit?.models as unknown[]) : [];
  const baseUrl = String(hit?.baseUrl ?? cfg.model?.apiEndpoint ?? "");
  const model = String(resolvedModel ?? models[0] ?? cfg.model?.model ?? "");
  return { baseUrl, model };
}
