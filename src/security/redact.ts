// Shared secret redaction for tool output (read/grep/bash) and any other
// bounded content that may contain credentials. Defensive, best-effort:
// preserve key names / normal text, replace secret values.
import { redactProxyCredentials } from "./proxy-env.js";

export function redactSecrets(s: string): string {
  if (!s) return s;
  let out = s;
  // PEM private key blocks (full or truncated).
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]");
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, "[REDACTED PRIVATE KEY]");

  // Quoted `key: "value"` fields (keep the key, replace the value).
  const keyName = "(?:aws[_-]?(?:secret[_-]?)?access[_-]?key|api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|token|password|passwd|pwd|private[_-]?key)";
  out = out.replace(new RegExp(`((?:["'])?(?:${keyName})(?:["'])?\\s*[:=]\\s*["'])([^"']+)(["'])`, "gi"), "$1[REDACTED]$3");
  // Unquoted `token: value` / `API_KEY=value` fields.
  out = out.replace(new RegExp(`((?:${keyName})\\s*[:=]\\s*)(?!["'\\[])([A-Za-z0-9._~+/=-]{8,})`, "gi"), "$1[REDACTED]");
  // .env-style KEY=value lines where the name looks secret-bearing.
  out = out.replace(/^(\s*[A-Za-z0-9_]+)(\s*=\s*)(.+)$/gm, (line, key, eq) => (
    /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIALS?)(?:_|$)/i.test(String(key)) ? `${key}${eq}[REDACTED]` : line
  ));

  // Provider / platform token formats.
  out = out.replace(/(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]");
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]");
  out = out.replace(/\b(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g, "[REDACTED]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED]");
  out = out.replace(/\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g, "[REDACTED]");
  out = out.replace(/\bnpm_[A-Za-z0-9]{30,}\b/g, "[REDACTED]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED JWT]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{12,}/gi, "Basic [REDACTED]");
  // Credentials embedded in URLs (https://user:pass@host).
  out = out.replace(/\b(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]:[REDACTED]@");
  // Any other scheme with userinfo — proxy URLs are not necessarily HTTP
  // (`socks5://user:pass@host:port` out of *_PROXY). Same fixed-length
  // placeholder as the proxy-env rule, so the value and its length are gone.
  out = redactProxyCredentials(out);
  return out;
}
