// Writing the `.cmd` wrapper used by tests2/bin-codepage.test.ts.
//
// Kept apart from `console-codepage-probe.mjs` on purpose: that file is a SCRIPT
// (running it switches a console's code page), so importing it from a test would
// execute it — `chcp.com` at module load, ENOENT on Linux, whole file red. Only
// the wrapper helpers live here, and they are pure: no top-level side effects.
//
// On Windows a `.cmd` wrapper is the only way to run something under a legacy
// code page without inventing a console of our own: cmd.exe parses the script
// according to the console's CURRENT code page, and a `chcp 936` inside the
// file turns that into "the rest of this file is GBK".
//
// That makes any non-ASCII path fatal: a Windows user name such as
// `C:\Users\<中文>\…` written as UTF-8 bytes is re-read as GBK garbage after the
// chcp call and cmd.exe reports 系统找不到指定的路径 /
// "The system cannot find the path specified." (issue #9). Two rules keep the
// parse independent of the code page:
//   1. every path written into the script is RELATIVE to the child cwd — the
//      directory names inside the temp root are ours and stay ASCII;
//   2. the script is ASCII only, and the code-page switch happens on the first
//      line, before anything else could be re-read.
//
// Rule 1 is a property to CHECK, not to assume: `relative` returns an absolute
// path when the two paths sit on different drives, and it keeps every segment
// that is not shared — so a repo outside %TEMP%'s own user profile (or a %TEMP%
// on D:) yields `..\..\Users\<中文>\…`, which is exactly the mangled path this
// wrapper must never contain. Paths that fail the check go through the
// environment instead: `%VAR%` is expanded by cmd.exe from the child environment
// (UTF-16), so the bytes in this file never carry them.
//
// `cd /d` is omitted on purpose: `spawn(cmd, ["/d","/c",wrapper], {cwd})` already
// puts the child in `cwd`, and a drive-letter switch is one more path cmd.exe
// could mangle.
import { writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

const PRINTABLE_ASCII = /^[\t\n\r\x20-\x7e]*$/;

/**
 * How one path may appear inside the wrapper.
 *
 * A relative, printable-ASCII path is written literally. Anything else — an
 * absolute one (different drive), a non-ASCII one (localized user name) — is
 * replaced by `%envKey%` plus the real path in `env`.
 *
 * Windows path rules are used even when this helper runs on POSIX: the script is
 * only ever read by cmd.exe, and `path.relative` on Linux would happily turn
 * `C:\tmp\cp-root` vs `C:\repo\bin\orbloop.js` into `../../C:\repo\…` — a
 * "relative" answer that proves nothing.
 *
 * @param {string} dir directory the wrapper will run in (the child cwd)
 * @param {string} absPath absolute path to point at
 * @param {string} envKey environment variable name used for the fallback
 * @returns {{ literal: string, env: Record<string, string> }}
 */
export function codePagePathRef(dir, absPath, envKey) {
  const rel = win32.relative(dir, absPath);
  // `%` would be re-read as a variable by cmd.exe, so it disqualifies the literal form.
  if (rel && !win32.isAbsolute(rel) && PRINTABLE_ASCII.test(rel) && !rel.includes("%")) {
    return { literal: rel, env: {} };
  }
  return { literal: `%${envKey}%`, env: { [envKey]: absPath } };
}

/**
 * Write the `.cmd` wrapper that runs `script` with `execPath` under `chcp 936`.
 *
 * Returns the wrapper path plus any environment entries the script references,
 * so the caller can pass them to `spawn(...).env`. The script itself is asserted
 * to be printable ASCII: a non-ASCII argument or a path that slipped past
 * `codePagePathRef` would be re-read as GBK after the first line and silently
 * turn into "path not found", so it fails loudly here instead.
 *
 * @param {string} dir directory the wrapper lives in and runs in
 * @param {{ execPath: string, scriptPath: string, args?: string[] }} input
 * @returns {{ wrapper: string, env: Record<string, string> }}
 */
export function writeCodePageWrapper(dir, { execPath, scriptPath, args = [] }) {
  const node = codePagePathRef(dir, execPath, "ORBLOOP_CP_NODE");
  const script = codePagePathRef(dir, scriptPath, "ORBLOOP_CP_SCRIPT");
  const command = [node.literal, script.literal, ...args].map((part) => `"${part}"`).join(" ");
  const text = ["@echo off", "chcp 936 >nul", command].join("\r\n") + "\r\n";
  if (!PRINTABLE_ASCII.test(text)) {
    throw new Error(`code-page wrapper must stay printable ASCII (issue #9): ${JSON.stringify(text)}`);
  }
  const wrapper = join(dir, "run.cmd");
  // No BOM: a BOM would be read as part of `@echo off` at 936 and echoed.
  writeFileSync(wrapper, text, "utf-8");
  return { wrapper, env: { ...node.env, ...script.env } };
}
