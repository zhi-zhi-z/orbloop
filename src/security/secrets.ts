// Secret-file classification + read opt-in for file tools. Shell access is
// still governed by redaction/approval; this closes the file-tool paths that
// bypassed the read redactor or exposed secrets to grep/search.
import { basename } from "node:path";

const SAFE_ENV_SUFFIXES = new Set([".example", ".sample", ".template", ".dist"]);

/** True for files conventionally holding credentials/keys. */
export function isSecretPath(p: string): boolean {
  const normalized = String(p || "").replace(/\\/g, "/");
  const base = basename(normalized).toLowerCase();
  if (!base) return false;
  if (base === ".env" || base.startsWith(".env.")) {
    const suffix = base.slice(".env".length);
    return !SAFE_ENV_SUFFIXES.has(suffix); // .env.example/.sample/.template/.dist are safe docs
  }
  if ([".npmrc", ".pypirc", ".netrc", "credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].includes(base)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
  if (/^(secrets?|credentials?)\.(json|ya?ml|toml|txt|env)$/i.test(base)) return true;
  const segs = normalized.toLowerCase().split("/");
  if (segs.includes(".ssh") || segs.includes(".aws") || segs.includes(".kube")) return true;
  return false;
}

/** Env override wins. Default deny; security.allowSecretReads: true opts in. */
export function secretReadsAllowed(configured?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OUROBOROS_ALLOW_SECRET_READS;
  if (raw !== undefined && raw !== "") return raw === "1" || raw.toLowerCase() === "true";
  return configured === true;
}
