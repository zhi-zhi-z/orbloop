// Private (owner-only) file writes for credential/secret-bearing artifacts.
// POSIX: mode 0o600 on creation; existing files are tightened with chmod.
// Windows: explicit ACL hardening via icacls — inheritance removed, existing
// explicit ACEs reset, then only current user + SYSTEM + Administrators granted.
// (SYSTEM/Administrators are the standard trusted principals; other users lose
// access.) ACL failures are reported, not silently ignored.
import { writeFileSync, appendFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { reportError } from "./error-report.js";

let cachedUserSid: string | null | undefined;

/** Resolve a Windows system binary absolutely (never trust PATH for ACL tools). */
function systemExe(name: string): string {
  if (process.platform !== "win32") return name;
  return join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", name);
}

function currentUserSid(): string | null {
  if (cachedUserSid !== undefined) return cachedUserSid;
  try {
    const out = execFileSync(systemExe("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf-8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    });
    const m = String(out).match(/"(S-1-[0-9-]+)"/);
    cachedUserSid = m ? m[1] : null;
  } catch (e) {
    reportError("util.private-files", e);
    cachedUserSid = null;
  }
  return cachedUserSid;
}

function hardenWindowsAcl(path: string): void {
  try {
    const sid = currentUserSid();
    if (!sid) {
      reportError("util.private-files", new Error("cannot determine current user SID; Windows ACL hardening skipped"));
      return;
    }
    const opts = { windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] as any };
    // /reset replaces explicit+inherited ACEs with the parent's inherited set;
    // /inheritance:r then strips inheritance; grants leave the three trusted principals.
    execFileSync(systemExe("icacls.exe"), [path, "/reset", "/Q"], opts);
    execFileSync(systemExe("icacls.exe"), [
      path, "/inheritance:r",
      "/grant:r", `*${sid}:F`,
      "/grant:r", "*S-1-5-18:F",
      "/grant:r", "*S-1-5-32-544:F",
      "/Q",
    ], opts);
  } catch (e) {
    reportError("util.private-files", e);
  }
}

function tightenMode(path: string): void {
  if (process.platform === "win32") { hardenWindowsAcl(path); return; }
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
