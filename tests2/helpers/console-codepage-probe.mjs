// Probe for tests2/bin-codepage.test.ts — runs under plain `node` (no tsx) so it
// behaves exactly like the real launcher's child.
//
// 1. put the console on the legacy 936 (GBK) code page,
// 2. report what a CHILD process sees (`chcp` reads the console code page),
// 3. apply the launcher's switch,
// 4. report again.
//
// On a localized Windows the `chcp` reply itself is Chinese: at 936 those bytes
// are GBK (mojibake when decoded as UTF-8), after 65001 they are UTF-8. That is
// the readability evidence; on an English install the reply is ASCII, so the
// test only checks the code-page number there.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { setConsoleUtf8 } from "../../bin/launch.js";

// ── cmd.exe wrapper ─────────────────────────────────────────────────────────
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
// Rule 1 is a property to CHECK, not to assume: `path.relative` returns an
// absolute path when the two paths sit on different drives, and it keeps every
// segment that is not shared — so a repo outside %TEMP%'s own user profile
// (or a %TEMP% on D:) yields `..\..\Users\<中文>\…`, which is exactly the
// mangled path this wrapper must never contain. Paths that fail the check go
// through the environment instead: `%VAR%` is expanded by cmd.exe from the
// child environment (UTF-16), so the bytes in this file never carry them.
//
// `cd /d` is omitted on purpose: `spawn(cmd, ["/d","/c",wrapper], {cwd})` already
// puts the child in `cwd`, and a drive-letter switch is one more path cmd.exe
// could mangle.
const PRINTABLE_ASCII = /^[\t\n\r\x20-\x7e]*$/;

/**
 * How one path may appear inside the wrapper.
 *
 * A relative, printable-ASCII path is written literally. Anything else — an
 * absolute one (different drive), a non-ASCII one (localized user name) — is
 * replaced by `%envKey%` plus the real path in `env`.
 *
 * @param {string} dir directory the wrapper will run in (the child cwd)
 * @param {string} absPath absolute path to point at
 * @param {string} envKey environment variable name used for the fallback
 * @returns {{ literal: string, env: Record<string, string> }}
 */
export function codePagePathRef(dir, absPath, envKey) {
  const rel = relative(dir, absPath);
  // `%` would be re-read as a variable by cmd.exe, so it disqualifies the literal form.
  if (rel && !isAbsolute(rel) && PRINTABLE_ASCII.test(rel) && !rel.includes("%")) {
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

const chcp = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "chcp.com");
// No windowsHide: chcp must share THIS tree's console, otherwise it changes the
// code page of a private hidden console and nothing observable moves.
const childSees = () =>
  execFileSync(chcp, [], { stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");

execFileSync(chcp, ["936"], { stdio: "ignore" });
const before = childSees();

const result = setConsoleUtf8();
const after = childSees();

process.stdout.write(JSON.stringify({ before, after, applied: result.applied, ok: result.ok }));
