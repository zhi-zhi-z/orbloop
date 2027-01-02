// Engine failure classification + redaction for the desktop surface.
//
// Node built-ins only; pure functions so tests can drive them directly. The
// output of describeEngineFailure()/describeEngineExit() is what crosses the
// local API/SSE into the page, so it must never contain a literal credential
// or the user's home directory path.
import { homedir } from "node:os";

export const MAX_STDERR_TAIL = 4000;

// CSI / OSC / other ESC sequences (the engine prints ANSI-colored guidance).
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_RE, "");
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace the user's home directory (any slash style) with `~`. */
export function redactHomePath(text, home = homedir()) {
  let out = String(text ?? "");
  if (!home || home.length < 4) return out;
  const variants = new Set([
    home.replace(/[\\/]+$/, ""),
    home.replace(/\\/g, "/").replace(/\/+$/, ""),
    home.replace(/\//g, "\\").replace(/\\+$/, ""),
  ]);
  const flags = process.platform === "win32" ? "gi" : "g";
  for (const v of variants) {
    if (!v || v.length < 4) continue;
    out = out.replace(new RegExp(escapeRegExp(v), flags), "~");
  }
  return out;
}

/**
 * Redact credential-shaped strings. Deliberately heuristic and lossy: the
 * engine's own startup hint contains the placeholder `sk-你的密钥` (non-ASCII
 * after `sk-`) which is left intact so the guidance stays readable.
 */
export function redactSecrets(text) {
  let out = String(text ?? "");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "sk-***");
  out = out.replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "$1***");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{6,}/g, "xox*-***");
  out = out.replace(/\bAKIA[0-9A-Z]{12,}\b/g, "AKIA***");
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
  // NAME_API_KEY=value / TOKEN: value (env-style hints and crashes alike).
  out = out.replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/g, "$1$2***");
  return out;
}

/** ANSI-stripped, credential-redacted, home-redacted tail of engine output. */
export function sanitizeEngineOutput(text, { home = homedir(), max = MAX_STDERR_TAIL } = {}) {
  let out = stripAnsi(String(text ?? "")).replace(/\r\n?/g, "\n");
  out = redactSecrets(out);
  out = redactHomePath(out, home);
  out = out.trim();
  if (out.length > max) out = out.slice(-max);
  return out;
}

function summaryLine(clean) {
  const lines = String(clean ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const picked = lines.find((l) => /^✕|error|fatal|failed|not found|ENOENT/i.test(l)) || lines[lines.length - 1];
  return picked.replace(/^[✕·→]\s*/, "").slice(0, 200);
}

function exitFields(exitCode, signal) {
  const hasCode = exitCode !== undefined && exitCode !== null && Number.isFinite(Number(exitCode));
  return {
    ...(hasCode ? { exitCode: Number(exitCode) } : {}),
    ...(signal ? { signal: String(signal) } : {}),
  };
}

/**
 * Describe a failed engine START (spawn/ready/handshake never completed).
 * Known startup gates from src/runtime/startup-guidance.ts get a dedicated
 * code + env var name so the page can say what is missing.
 */
export function describeEngineFailure({ stderr = "", exitCode, signal, cause, fallback = "", home = homedir() } = {}) {
  const rawStderr = String(stderr ?? "");
  const rawClean = stripAnsi(rawStderr).replace(/\r\n?/g, "\n");
  const effective = rawStderr.trim() ? rawStderr : (cause ? String(cause?.message ?? cause) : "");
  const tail = sanitizeEngineOutput(effective, { home });
  const base = {
    code: "engine_exit",
    message: "",
    hint: "",
    stderrTail: tail,
    ...exitFields(exitCode, signal),
  };
  if (/还没设置访问密钥|缺少\s*API\s*key|missing\s+api\s*key/i.test(rawClean)) {
    const m = /\$env:([A-Z][A-Z0-9_]*)/.exec(rawClean)
      || /\bset\s+([A-Z][A-Z0-9_]*)=/.exec(rawClean)
      || /\b([A-Z][A-Z0-9_]*_API_KEY)\b/.exec(rawClean);
    const keyEnv = m ? m[1] : "DEEPSEEK_API_KEY";
    return {
      ...base,
      code: "missing_api_key",
      keyEnv,
      message: `引擎未能启动：缺少 API key（${keyEnv} 未设置）`,
      hint: `请在环境变量或当前工作区的 .env 中设置 ${keyEnv}，然后点「重启引擎」重试。`,
    };
  }
  if (/还没有可用的模型服务商|no llm providers configured/i.test(rawClean)) {
    return {
      ...base,
      code: "no_provider",
      message: "引擎未能启动：还没有可用的模型服务商",
      hint: "请检查当前工作区的 .orbloop/config.yaml 中 providers（name / baseUrl / models），然后点「重启引擎」重试。",
    };
  }
  const fbRaw = String(fallback || cause?.message || "").trim();
  const fb = /engine exited while waiting for ready/i.test(fbRaw) ? "引擎进程在就绪前退出（无更多输出）" : fbRaw;
  const summary = (rawStderr.trim() ? summaryLine(tail) : "") || fb.replace(/\s+/g, " ").slice(0, 200) || "引擎进程已退出";
  return {
    ...base,
    code: "engine_exit",
    message: `引擎未能启动：${summary}`,
    hint: "请查看下方引擎输出（已脱敏）或当前工作区配置，然后点「重启引擎」重试。",
  };
}

/** Describe an engine child that exited while it was running (crash/exit). */
export function describeEngineExit({ code, signal, stderr = "", home = homedir() } = {}) {
  const tail = sanitizeEngineOutput(stderr, { home });
  const hasCode = code !== undefined && code !== null && Number.isFinite(Number(code));
  const reason = signal ? `信号 ${signal}` : hasCode ? `退出码 ${code}` : "进程已退出";
  const detail = summaryLine(tail);
  return {
    code: "engine_exit",
    message: `引擎已退出（${reason}${detail ? `：${detail}` : ""}）`,
    hint: "点「重启引擎」会续回当前会话；若反复退出，请查看下方引擎输出（已脱敏）或工作区配置。",
    stderrTail: tail,
    ...exitFields(code, signal),
  };
}
