// Private (owner-only) file writes for credential/secret-bearing artifacts.
// POSIX: mode 0o600 on creation; existing files are tightened with chmod.
// Windows: best-effort ACL hardening via icacls — inheritance removed, existing
// explicit ACEs reset, then only current user + SYSTEM + Administrators granted.
// (SYSTEM/Administrators are the standard trusted principals; other users lose
// access.)
//
// Host security policy can block icacls: the child process is never created
// (ENOENT/EPERM/EACCES) or is killed before writing a byte (non-zero status with
// empty stdout/stderr). That is a hardening miss, not a write failure — the file
// was written, so the call still succeeds, but it must not claim the owner-only
// restriction took effect. Such misses are reported once per process as an
// explicit degradation notice; all other ACL and write failures keep their
// existing error reporting.
import { writeFileSync, appendFileSync, chmodSync } from "node:fs";
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { join } from "node:path";
import { reportError } from "./error-report.js";
import { scrubProxyEnv } from "../security/proxy-env.js";

/** The only child-process shape this module uses (execFileSync's overloads collapse to one). */
type ExecFileSyncLike = (file: string, args: string[], options: ExecFileSyncOptions) => unknown;

interface PrivateFilesEnv {
  platform: NodeJS.Platform;
  execFileSync: ExecFileSyncLike;
}

const REAL_ENV: PrivateFilesEnv = {
  platform: process.platform,
  execFileSync: (file, args, options) => execFileSync(file, args, options),
};

let env: PrivateFilesEnv = REAL_ENV;
let cachedUserSid: string | null | undefined;
let aclDegradedNoticeShown = false;

/**
 * Test seam: inject platform/exec so the Windows ACL branches can be exercised
 * on every OS without depending on the host's real icacls behavior. Passing
 * null restores the real environment.
 */
export function setPrivateFilesEnvForTest(overrides: Partial<PrivateFilesEnv> | null): void {
  env = { ...REAL_ENV, ...(overrides ?? {}) };
  cachedUserSid = undefined;
  aclDegradedNoticeShown = false;
}

/** Resolve a Windows system binary absolutely (never trust PATH for ACL tools). */
function systemExe(name: string): string {
  if (env.platform !== "win32") return name;
  return join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", name);
}

function isEmptyOutput(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.length === 0;
  if (value instanceof Uint8Array) return value.byteLength === 0;
  return false;
}

/**
 * True when the ACL tool never really ran: spawn failure, killed by a signal,
 * or a non-zero exit with no stdout/stderr at all (EDR terminates the child
 * before any output). A normal icacls rejection carries diagnostics and stays
 * an unexpected error, not a policy-driven degradation.
 */
export function isAclToolBlocked(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; status?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown };
  if (e.code === "ENOENT" || e.code === "EPERM" || e.code === "EACCES") return true;
  if (typeof e.signal === "string" && e.signal.length > 0) return true;
  if (typeof e.status === "number" && e.status !== 0 && isEmptyOutput(e.stdout) && isEmptyOutput(e.stderr)) return true;
  return false;
}

/** Short human-readable signature of a blocked ACL child, for the notice. */
function aclBlockSignature(err: unknown): string {
  const e = err as { code?: unknown; status?: unknown; signal?: unknown } | null;
  if (typeof e?.code === "string") return `spawn ${e.code}`;
  if (typeof e?.signal === "string" && e.signal.length > 0) return `killed by ${e.signal}`;
  if (typeof e?.status === "number") return `exit ${e.status} with no output`;
  return "unknown";
}

/**
 * One line per process, deliberately not `[orbloop:error]`: nothing failed to
 * write, but the owner-only restriction did NOT take effect, so the wording
 * must never imply the file was hardened.
 */
function noteAclHardeningUnavailable(path: string, reason: string): void {
  if (aclDegradedNoticeShown) return;
  aclDegradedNoticeShown = true;
  try {
    process.stderr.write(
      `[orbloop:warn] util.private-files: owner-only ACL hardening was NOT applied (icacls blocked by host policy: ${reason}). ` +
      `The file was written, but it stays readable by other local accounts (first affected: ${path}). ` +
      `This notice is shown once per process.\n`,
    );
  } catch (e) {
    reportError("util.private-files", e); // diagnostics must never turn a successful write into a failure
  }
}

function currentUserSid(path: string): string | null {
  if (cachedUserSid !== undefined) return cachedUserSid;
  try {
    const out = env.execFileSync(systemExe("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf-8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
      // No proxy credential reaches a child (security/proxy-env.ts).
      env: scrubProxyEnv(),
    });
    const m = String(out).match(/"(S-1-[0-9-]+)"/);
    cachedUserSid = m ? m[1] : null;
    if (!m) reportError("util.private-files", new Error("cannot determine current user SID; Windows ACL hardening skipped"));
  } catch (e) {
    cachedUserSid = null;
    if (isAclToolBlocked(e)) noteAclHardeningUnavailable(path, `current user SID unavailable (${aclBlockSignature(e)})`);
    else reportError("util.private-files", e);
  }
  return cachedUserSid;
}

function hardenWindowsAcl(path: string): void {
  const sid = currentUserSid(path);
  if (!sid) return; // currentUserSid already reported why hardening is unavailable
  const opts: ExecFileSyncOptions = {
    windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    env: scrubProxyEnv(),
  };
  // /reset replaces explicit+inherited ACEs with the parent's inherited set;
  // /inheritance:r then strips inheritance; grants leave the three trusted principals.
  try {
    env.execFileSync(systemExe("icacls.exe"), [path, "/reset", "/Q"], opts);
    env.execFileSync(systemExe("icacls.exe"), [
      path, "/inheritance:r",
      "/grant:r", `*${sid}:F`,
      "/grant:r", "*S-1-5-18:F",
      "/grant:r", "*S-1-5-32-544:F",
      "/Q",
    ], opts);
  } catch (e) {
    if (isAclToolBlocked(e)) noteAclHardeningUnavailable(path, aclBlockSignature(e));
    else reportError("util.private-files", e);
  }
}

function tightenMode(path: string): void {
  if (env.platform === "win32") { hardenWindowsAcl(path); return; }
  try { chmodSync(path, 0o600); } catch (e) { reportError("util.private-files", e); }
}

export function writePrivateFile(path: string, content: string, opts: { flag?: "w" | "wx" } = {}): void {
  writeFileSync(path, content, { encoding: "utf-8", mode: 0o600, flag: opts.flag ?? "w" });
  tightenMode(path);
}

export function appendPrivateFile(path: string, content: string): void {
  appendFileSync(path, content, { encoding: "utf-8", mode: 0o600 });
  tightenMode(path);
}
