// Private (owner-only) file writes for credential/secret-bearing artifacts.
// POSIX: mode 0o600 on creation; existing files are tightened with chmod.
// Windows: Node's mode bits are not an ACL boundary — files still inherit the
// user profile ACL; a true Windows ACL hardening pass would be separate.
import { writeFileSync, appendFileSync, chmodSync } from "node:fs";
import { reportError } from "./error-report.js";

function tightenMode(path: string): void {
  if (process.platform === "win32") return;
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
