// =============================================================================
// Static path gate for orbloop:bash (issue #36)
// =============================================================================
//
// read/write/edit run their targets through guardRead/guardWrite; bash only ran
// through the command classifier, which looks for dangerous *patterns*, not for
// the paths a command names. So `cat ~/.ssh/id_rsa`, `echo x > .env` and
// `echo x > .git/config` were never judged as paths.
//
// Two rules this module is built around (both agreed with the user):
//
//  1. DECIDE, DON'T PROMPT. guardWrite() used to do two things at once: judge the
//     path AND ask the user about out-of-workspace writes. bash is already an
//     approved-dangerous tool (its own permission prompt fires before it runs),
//     so calling guardWrite here produced two prompts in a row — "may I write
//     outside the workspace?" followed immediately by "denied anyway" — and the
//     user lost track of which question belonged to which layer. This gate calls
//     the pure judgments only (judgeWritePath/judgeReadPath/judgeDeletePath). A
//     target outside the workspace that the command line names literally is
//     REFUSED with the reason spelled out; the single bash approval stays the
//     only prompt, and it never pretends to be an out-of-workspace write
//     authorization. Everything the command computes at run time — variables,
//     `$( )`, globs, scripts, the words `xargs` appends from stdin — is NOT
//     refused here: it falls under rule 2 instead. "All out-of-workspace writes
//     are refused" is not this gate.
//
//  2. NO COVERAGE CLAIMS. A command whose targets are written literally is gated
//     silently — no "checked N targets" chatter. Only when the command contains
//     something that cannot be judged statically (inline code, command
//     substitution, variables, globs, sed -i, find -delete/-exec, the targets
//     stdin appends to `xargs`) does the tool print ONE gap line naming what was
//     not checked. A gate that overstates its reach is worse than no gate.
//
// What the gate sees: literal targets of `>`, `>>`, `&>`, `tee`, `cp`, `mv`, `ln`,
// `install`, `dd`, `rm`, `rmdir`, `unlink`, `mkdir`, `touch`, `truncate`, `sed -i`,
// `find … -delete`, plus the literal file operands of `cat`/`head`/`tail`/`grep`/
// `rg`/… . Quoted text is stripped before the redirect scan, so
// `git commit -m "a > b"` is not read as a write.
//
// `git` is read by SUBCOMMAND (#112 group 2). `git restore <path>`, `git checkout
// <path>`/`-f`, `git switch -f` and `git reset --hard` REPLACE worktree files: the
// path survives, its uncommitted content does not, and the snapshot only stores
// stat + the file list — so these get one visibility line, never a refusal, and
// the write intent is untouched. `--staged`-only / `--mixed` / `--soft` / plain
// `git switch` / `git status` say nothing at all.
//
// DELETE targets are not re-derived here (issue #112): `scanDeleteTargets()` in
// security/command-actions.ts extracts every delete operand — `rm`/`unlink`/
// `shred`/`rimraf`, `rd`/`del`/`erase`/`Remove-Item` (judged on every platform:
// without Git Bash the same command line runs through cmd.exe), `git clean`,
// `git rm` (its pathspecs, `--pathspec-from-file` included — #138), `find -delete`
// and `find -exec <delete verb>` (recursive or not — #125), the literal operands
// a delete verb is handed by `xargs` (#125: its own options and any wrapper
// stripped, `xargs rm -f .env` read like `rm -f .env`), and the inner string
// of `bash -c` / `sh -c` / `cmd /c` / `powershell -c`. There is no second delete
// list in this file: a pathspec of `git rm` is read exactly like the operand of
// `rm`, wildcards and guarded names included.
//
// What a `find` delete is judged on (#125): its start directory, or — only when
// the expression confines the match to that directory's own entries
// (`-maxdepth 1`) and is a plain conjunction — `<start>/<pattern>`, so
// `find . -maxdepth 1 -name '.env*' -delete` is read as `rm -f ./.env*` (denied:
// guarded name) and `find . -maxdepth 1 -name '*.tmp' -delete` as `rm -f
// ./*.tmp` — allowed for `rm`, but口径 C makes it needs-approval here: `-name`
// matches dot-files, so `*.tmp` can delete `.env.tmp`, while bash's `*` cannot.
// Without
// `-maxdepth 1` the pattern is NOT a one-level wildcard — `-name` matches a
// basename at ANY depth — so the delete is judged at the start directory, which
// is what it reaches (`find . -name '*.tmp' -delete` → root → refused).
//
// Wildcards are read by that same extraction, over EVERY pattern segment:
//  - a segment that can land on a guarded name is judged as that name
//    (`*modules`, `*node_modules*`, `[a-z]*` → `node_modules`; `.env*` → `.env`),
//    including when the guarded name is a literal later segment
//    (`packages/*/node_modules`);
//  - only a NARROWED glob — one non-empty segment with literal text (`*.log`) —
//    is allowed over the workspace root; a bare star (`*`), a wildcard-only
//    directory segment (`*/*.log`) or a trailing slash (`*/`) is judged, so it
//    cannot wipe the root's entries behind a "matched some files" reading.
// A wildcard refused because it lands on a guarded `.env` / `.env.<x>` name keeps
// the metadata exit AND gets the narrowing one (#137): "narrow the pattern to a
// concrete prefix like `report-*`, or write the concrete file names". The `.env.`
// suffix list only covers common suffixes, so `rm -f *.local` used to end at "the
// secret file is the user's to write" with no way to finish the cleanup.
// Brace expansion happens there too, before anything is judged: `rm -rf
// {node_modules,dist}` is judged as the two words bash makes of it. A brace
// group bash keeps literal, an extglob word (`@(a|b)`) and a sequence
// (`{1..9}`) cannot be read statically and are reported as unverified deletes.
// This file only feeds those paths to `judgeBashDeletePath()`, so both entry
// points read `rm -rf node_modules/*` the same way. A delete operand that cannot
// be judged at all (`rm -rf "$DIR"`) prints `[delete-gate: 本次删除未被验证 …]` on
// the FIRST line of the tool output — not as a quiet gap line at the end.
// =============================================================================

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parseStatements } from "./exit-semantics.js";
import { readFindDelete, scanDeleteTargets, xargsDeleteReading } from "../security/command-actions.js";
import {
  ENV_WILDCARD_EXIT,
  envWildcardDeleteVerdict,
  getSelectedWorkspace,
  getWorkspaceRoot,
  judgeBashDeletePath,
  judgeReadPath,
  judgeWritePath,
} from "../security/paths.js";
import type { BashDeleteVerdict } from "../security/paths.js";

type BashTargetKind = "read" | "write" | "delete";

interface BashPathTarget {
  kind: BashTargetKind;
  /** Absolute path the token resolves to (device targets are dropped before this). */
  path: string;
  /** The literal token as written in the command (used in the refusal message). */
  token: string;
  /** The deleting command as written (`rm`, `git clean` …): the refusal's exit
   *  has to be one THIS command line can follow, not a generic suggestion. */
  command?: string;
  /** 口径 C: the `.env.<x>` name this wildcard can delete (`*.tmp` → `.env.tmp`).
   *  Judged AFTER the hard denials below, so a root/guarded refusal keeps its own
   *  wording and this only fires on targets that would otherwise be allowed. */
  envWildcard?: string;
  /** `path` is the wildcard's static prefix, nothing to judge on its own (the
   *  narrowed glob at the workspace root). */
  prefixOnly?: boolean;
}

export interface BashPathAnalysis {  targets: BashPathTarget[];
  /** One entry per construct whose paths could NOT be judged statically. */
  gaps: string[];
  /** One entry per DELETE whose target stays statically unknown (issue #112):
   *  the gate cannot say what is deleted, so it says that instead of nothing. */
  unverifiedDeletes: string[];
}

export interface BashPathVerdict {
  /** Set when a named target is refused: the command must not run. */
  deny?: string;
  /** Constructs the gate could not see into (empty for a fully static command). */
  gaps: string[];
  /** `[delete-gate: …]` line for a delete the gate could not verify — belongs on
   *  the FIRST line of the tool output, not at the end with the gap line. */
  deleteGate?: string;
}

// ---------------------------------------------------------------------------
// Gap wording — every entry names a construct whose targets are invisible to a
// static scan. Keep them concrete: "what exactly was not checked", not "dynamic".
// ---------------------------------------------------------------------------
const GAP_SUBSTITUTION = "$(...) / 反引号：被替换进来的路径不在命令行上";
const GAP_VARIABLE = "变量展开：目标路径要到运行时才知道";
const GAP_GLOB = "通配符：匹配出来的文件不在命令行上";
const GAP_XARGS = "xargs：参数由 stdin/管道追加，命令行上没有写明的目标未验证";
// #125: the wording above used to say the arguments are "produced at run time",
// which read as if `xargs rm -f .env` were an unchecked command. It is not: the
// operands written after the verb are judged like `rm`'s, and only the words
// stdin appends are unknown — so the stdin-only form says exactly that.
const GAP_XARGS_STDIN = "xargs：删除目标完全来自 stdin/管道，命令行上没有写明的目标，删除目标未验证";
const GAP_SED_IN_PLACE = "sed -i：替换脚本里的 w 命令会写命令行上没有的文件（文件参数本身已检查）";
const GAP_FIND_DELETE = "find -delete：按条件删除的匹配集不在命令行上（删除门只判了起始目录 —— `-name` 匹配任意深度，没有 `-maxdepth 1` 或表达式不是纯合取时它不是一级通配符）";
// #125 review: the pattern is judged as `<start>/<pattern>` ONLY under
// `-maxdepth 1`, so this line may claim just that — the start directory's own
// entries. `-delete` does remove a matched DIRECTORY, but under `-maxdepth 1`
// find never visits the children (depth 2), so a non-empty one is refused with
// `Directory not empty` and its contents survive; the recursive case is the wide
// read below, without `-maxdepth`. The old wording ("仍会连内容一起删") claimed
// the recursion belongs to this scenario — it does not (#130 review).
const GAP_FIND_DELETE_PATTERN = "find -delete：`-name`/`-iname` 模式已按起始目录的直接子项判过，其它条件与匹配出来的文件不在命令行上；`-maxdepth 1` 下命中的目录只有空的才会被删（子项在 depth 2 不被访问，find 报 `Directory not empty`），真正递归的是没有 `-maxdepth` 的宽范围删除";
// #125: the old wording ("被执行的那条命令不在检查范围") read as "the start
// directory was checked, so this find is covered". It has to say what was NOT
// checked — the inner delete targets — and where the delete gate stopped.
const GAP_FIND_EXEC = "find -exec：内层命令不在检查范围，内层删除目标未验证（删除门只判了起始目录与 `-maxdepth 1` 下的 `-name`/`-iname` 模式）";
const GAP_CD = "cd/pushd：后续相对路径的基准目录会变，按本条命令的 cwd 判定可能不准";
const GAP_SCRIPT = "source/eval：脚本里的路径不在命令行上";

// ---------------------------------------------------------------------------
// #112 group 2: `git` subcommands that replace worktree files with the index or
// a commit. They are not deletes — the path stays, its content is replaced — so
// the answer here is one VISIBILITY line, not a refusal, and the write intent
// (which decides whether a snapshot is taken at all) is untouched. The snapshot
// stores stat + the file list only (src/session/file-index.ts), so the
// overwritten content cannot be restored afterwards; that is what the note says.
// Read by SUBCOMMAND + FLAG, after git's global options: `git -C . reset --hard`
// is the same command as `git reset --hard`, while the classifier's
// `/git\s+reset\s+--hard/` pattern only matches the literal word order.
// ---------------------------------------------------------------------------
const GIT_DISCARD_NOTE = "（快照只记 stat 与清单，没有文件内容，被覆盖的改动无法恢复）";
const GAP_GIT_RESTORE = `git restore：用索引/提交覆盖工作区文件，被丢掉的未提交改动不在命令行上${GIT_DISCARD_NOTE}`;
const GAP_GIT_CHECKOUT = `git checkout：带 pathspec 或 -f 时用索引/提交覆盖工作区文件，被丢掉的未提交改动不在命令行上${GIT_DISCARD_NOTE}`;
const GAP_GIT_SWITCH_FORCE = `git switch：-f/--force/--discard-changes 会丢弃本地改动后切换，被丢掉的未提交改动不在命令行上${GIT_DISCARD_NOTE}`;
const GAP_GIT_RESET_HARD = `git reset --hard：索引与工作区一起回退，被丢掉的未提交改动不在命令行上${GIT_DISCARD_NOTE}`;

/** Device / pseudo-file targets: writing `2>nul` must never reach the user. */
const DEVICE_TARGETS = new Set([
  "/dev/null", "/dev/zero", "/dev/full", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty",
  "/dev/random", "/dev/urandom",
  "nul", "nul:", "con", "con:", "prn", "prn:", "aux", "aux:", "com1", "lpt1",
]);

/** Words that precede the real program (`sudo env FOO=1 grep …`). */
const WRAPPERS = new Set(["sudo", "doas", "command", "builtin", "env", "time", "nohup", "nice", "exec", "stdbuf"]);

/** `VAR=value` prefixes are not programs. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const GREP_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr"]);
const READ_PROGRAMS = new Set([
  "cat", "head", "tail", "wc", "nl", "od", "strings", "jq", "less", "more", "most",
  "md5sum", "sha1sum", "sha256sum", "file", "diff", "cmp", "sort", "uniq", "cut", "column",
]);
const WRITE_PROGRAMS = new Set(["touch", "mkdir", "truncate", "tee"]);

/** Flags whose following token is a value, not a target (`grep -e PATTERN file`). */
const GREP_VALUE_FLAGS = new Set(["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t"]);

/** Programs that can write files from code that never appears as an argument. */
const INLINE_CODE: Array<{ names: string[]; flags: string[] }> = [
  { names: ["node", "nodejs", "tsx", "ts-node", "bun", "deno"], flags: ["-e", "--eval", "-p", "--print"] },
  { names: ["python", "python2", "python3", "py"], flags: ["-c"] },
  { names: ["bash", "sh", "zsh", "dash", "ksh", "fish"], flags: ["-c"] },
  { names: ["perl", "ruby", "php"], flags: ["-e", "-r", "-E"] },
  { names: ["powershell", "pwsh"], flags: ["-c", "-command"] },
];

interface ShellToken {
  text: string;
  /** `*`/`?` would be expanded by the shell (the token was not quoted). */
  glob: boolean;
  /** `$…` would be expanded (the token was not entirely single-quoted). */
  expand: boolean;
}

/** `node.exe` → `node`, `/usr/bin/python3` → `python3`. */
function programName(raw: string): string {
  const cleaned = raw.replace(/^["']|["']$/g, "").replace(/^[(!{]+/, "");
  const base = cleaned.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  return base;
}

/**
 * Split a segment into tokens, dropping quotes but remembering whether the token
 * was quoted: `'*'` is a literal star, `*` is a glob.
 */
function tokenize(segment: string): ShellToken[] {
  const out: ShellToken[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  let quoted = false;
  let expandable = false;
  const flush = (): void => {
    if (started) out.push({ text: cur, glob: !quoted, expand: expandable });
    cur = "";
    started = false;
    quoted = false;
    expandable = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"') { cur += segment[i + 1] ?? ""; i++; started = true; expandable = true; continue; }
      cur += ch;
      started = true;
      if (quote === '"') expandable = true;
      continue;
    }
    if (ch === "\\") { cur += segment[i + 1] ?? ""; i++; started = true; quoted = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; quoted = true; started = true; continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    cur += ch;
    started = true;
    expandable = true;
  }
  flush();
  return out;
}

/**
 * Redirect targets of one segment (`>` `>>` `&>` `2>`), read out of the ORIGINAL
 * text so a quoted target (`> "my file.txt"`) is still seen, while quoted text
 * elsewhere is skipped — `git commit -m "a > b"` names no target.
 */
function redirectTargets(segment: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== ">") continue;
    let j = i + 1;
    if (segment[j] === ">") j++; // >>
    if (segment[j] === "&") { i = j; continue; } // >&2 / 2>&1 — fd duplication, not a file
    while (j < segment.length && /\s/.test(segment[j])) j++;
    if (j >= segment.length) break;
    const open = segment[j];
    if (open === "'" || open === '"') {
      let val = "";
      let k = j + 1;
      for (; k < segment.length && segment[k] !== open; k++) {
        if (segment[k] === "\\" && open === '"') { val += segment[k + 1] ?? ""; k++; continue; }
        val += segment[k];
      }
      targets.push(val);
      i = k;
      continue;
    }
    let val = "";
    let k = j;
    while (k < segment.length && !/[\s<>|&;()]/.test(segment[k])) { val += segment[k]; k++; }
    if (val) targets.push(val);
    i = k - 1;
  }
  return targets;
}

/** Operands of a program: flags dropped, `--` honoured, values of `valueFlags` skipped. */
function operands(args: ShellToken[], valueFlags?: ReadonlySet<string>): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === "--") { out.push(...args.slice(i + 1)); break; }
    if (valueFlags?.has(t)) { i++; continue; }
    if (t.startsWith("-") && t !== "-") continue;
    out.push(args[i]);
  }
  return out;
}

/** A bare word like `foo` is a pattern, not a path; `a.txt`, `./x`, `/e`, `~` are paths. */
function looksLikePath(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (/^\d+(?:\.\d+)?%?$/.test(token)) return false;
  if (/[\\/]/.test(token)) return true;
  if (token.startsWith("~") || token.startsWith(".")) return true;
  if (/^[A-Za-z]:/.test(token)) return true;
  return /\.[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(token);
}

function isDeviceTarget(token: string): boolean {
  const norm = token.replace(/\\/g, "/").toLowerCase();
  if (DEVICE_TARGETS.has(norm)) return true;
  return DEVICE_TARGETS.has(norm.slice(norm.lastIndexOf("/") + 1));
}

/** `~`, `~/x`, and Git-Bash `/c/Users/...` → host paths, so the guards see one form. */
function toHostPath(token: string): string {
  let out = token;
  if (out === "~") out = homedir();
  else if (out.startsWith("~/") || out.startsWith("~\\")) out = homedir() + out.slice(1);
  if (process.platform === "win32" && /^\/[A-Za-z]\//.test(out)) {
    out = out[1].toUpperCase() + ":" + out.slice(2);
  }
  return out;
}

/**
 * Literal read/write/delete targets named by a shell command, plus the constructs
 * that make a target invisible to a static scan. Pure: no fs, no prompts.
 */
export function analyzeBashPaths(command: string, cwd: string): BashPathAnalysis {
  const targets: BashPathTarget[] = [];
  const gaps = new Set<string>();
  const seen = new Set<string>();

  const pushAbs = (
    kind: BashTargetKind,
    abs: string,
    token: string,
    command?: string,
    env?: { name: string; prefixOnly: boolean },
  ): void => {
    // The `.env.` flag is part of the key: the same prefix can be named by an
    // ordinary delete and by a wildcard that reaches dot-files.
    const key = `${kind}\u0000${abs}${env ? "\u0000env" : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({
      kind, path: abs, token,
      ...(command ? { command } : {}),
      ...(env ? { envWildcard: env.name, ...(env.prefixOnly ? { prefixOnly: true } : {}) } : {}),
    });
  };

  const push = (
    kind: BashTargetKind,
    token: string,
    flags: { glob?: boolean; expand?: boolean } = {},
    command?: string,
  ): void => {
    const tok = token.trim();
    if (!tok || tok.startsWith("-")) return;
    if (/^\d+(?:\.\d+)?%?$/.test(tok)) return;
    // A target built at runtime cannot be judged — say so instead of guessing.
    if (/\$\(|`/.test(tok)) { gaps.add(GAP_SUBSTITUTION); return; }
    if (flags.expand !== false && tok.includes("$")) { gaps.add(GAP_VARIABLE); return; }
    if (flags.glob !== false && /[*?]/.test(tok)) { gaps.add(GAP_GLOB); return; }
    if (isDeviceTarget(tok)) return;
    const host = toHostPath(tok);
    const abs = isAbsolute(host) ? resolve(host) : resolve(cwd, host);
    pushAbs(kind, abs, tok, command);
  };

  const pushToken = (kind: BashTargetKind, token: ShellToken, command?: string): void => {
    push(kind, token.text, { glob: token.glob, expand: token.expand }, command);
  };

  // Deletes come from the SHARED extraction (#112) — the same operands
  // `analyzeCommandActions` reads, wildcards reduced to their static prefix — so
  // this gate only has to hand each one to judgeBashDeletePath(). `xargs`'s
  // literal operands are in that list too (#125); only the words stdin appends
  // are absent, and their gap line is the record. `find -delete` /
  // `find -exec <delete verb>` contributes its start directory — or, under
  // `-maxdepth 1` and a plain conjunction, its `-name`/`-iname` pattern as
  // `<start>/<pattern>` (#125); what the inner command deletes stays on the gap
  // line.
  const deletes = scanDeleteTargets(command, { cwd });
  // The prefix is judged; the MATCHED FILES still are not on the command line, so
  // every glob delete operand keeps a gap line — including the narrowed ones the
  // extraction lets through and the ones it skips at the workspace root. `find`
  // patterns are not counted twice: its own gap line already says the matched
  // files are not on the command line.
  if (deletes.globs.length > 0) gaps.add(GAP_GLOB);
  for (const t of deletes.targets) {
    if (!t.path) continue;
    pushAbs(
      "delete",
      t.foreign ? t.path : resolve(t.path),
      t.raw,
      t.verb,
      t.envWildcard ? { name: t.envWildcard, prefixOnly: t.prefixOnly === true } : undefined,
    );
  }

  // Command substitution runs code wherever it appears — even inside double quotes.
  const withoutSingleQuotes = stripSingleQuoted(command);
  if (/\$\(/.test(withoutSingleQuotes)) gaps.add(GAP_SUBSTITUTION);
  if (withoutSingleQuotes.includes("`")) gaps.add(GAP_SUBSTITUTION);

  for (const segments of parseStatements(command)) {
    for (const segment of segments) {
      for (const target of redirectTargets(segment)) push("write", target);
      scanProgram(segment, cwd, pushToken, (gap) => gaps.add(gap));
    }
  }
  return { targets, gaps: [...gaps], unverifiedDeletes: deletes.unverified };
}

/** Remove `'…'` spans (single quotes are literal in a shell: no `$( )` inside),
 *  leaving `"…"` content intact — command substitution runs inside double quotes. */
function stripSingleQuoted(text: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      out += " ";
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { out += "  "; i++; continue; }
      if (ch === '"') inDouble = false;
      out += ch;
      continue;
    }
    if (ch === "'") { inSingle = true; out += " "; continue; }
    if (ch === '"') { inDouble = true; out += ch; continue; }
    out += ch;
  }
  return out;
}

type PushTarget = (kind: BashTargetKind, token: ShellToken, command?: string) => void;

/** Per-segment analysis: the program's literal operands, plus invisibility gaps. */
function scanProgram(segment: string, cwd: string, push: PushTarget, gap: (message: string) => void): void {
  const tokens = tokenize(segment);
  let i = 0;
  while (i < tokens.length && (ASSIGNMENT.test(tokens[i].text) || WRAPPERS.has(programName(tokens[i].text)))) i++;
  if (i >= tokens.length) return;
  const program = programName(tokens[i].text);
  const args = tokens.slice(i + 1);

  const inline = INLINE_CODE.find((p) => p.names.includes(program));
  const inlineFlag = inline?.flags.find((f) => args.some((a) => a.text.toLowerCase() === f || a.text.toLowerCase().startsWith(`${f}=`)));
  if (inlineFlag) gap(`${program} ${inlineFlag} 的内联代码：代码里写的路径不在命令行上`);

  if (program === "xargs") {
    // #125: the literal operands of the delete verb after `xargs` are already in
    // `scanDeleteTargets()`'s list — the same reading `rm` gets — so a command
    // line that names them owes no gap line, exactly like `rm -f .env`. Only the
    // words stdin appends stay invisible, and a verb with no operand has nothing
    // but those.
    const reading = xargsDeleteReading(args.map((a) => a.text));
    if (!reading.namesOperands) gap(reading.deletes ? GAP_XARGS_STDIN : GAP_XARGS);
    return;
  }
  if (program === "cd" || program === "pushd" || program === "popd") { gap(GAP_CD); return; }
  if (program === "source" || program === "eval") { gap(GAP_SCRIPT); return; }

  if (program === "sed") {
    const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a.text) || a.text === "--in-place" || a.text.startsWith("--in-place="));
    // The first operand is the script unless -e/-f supplies it.
    const valueFlagged = operands(args, new Set(["-e", "-f", "-l"]));
    const hasScriptFlag = args.some((a) => /^-[a-zA-Z]*[ef]/.test(a.text));
    const files = hasScriptFlag ? valueFlagged : valueFlagged.slice(1);
    for (const f of files) push(inPlace ? "write" : "read", f);
    if (inPlace) gap(GAP_SED_IN_PLACE);
    return;
  }

  if (program === "find") {
    const starts: ShellToken[] = [];
    let j = 0;
    for (; j < args.length; j++) {
      const t = args[j].text;
      if (t.startsWith("-") || t === "(" || t === "!" || t === ")") break;
      starts.push(args[j]);
    }
    const expr = args.slice(j).map((t) => t.text);
    // `readFindDelete()` is the same reading `scanDeleteTargets()` uses (#125):
    // `-delete` counts only as find's own predicate, and the pattern names the
    // delete set only under `-maxdepth 1` + a plain conjunction.
    const reading = readFindDelete(expr);
    // With a delete the operands are NOT the start dirs — `scanDeleteTargets()`
    // hands over `<start>/<pattern>` for a scoped pattern and the start dir
    // otherwise, and judging the directory as well would refuse a root the
    // scoped read no longer points at. Without a delete the start dirs are the
    // read targets this branch owns.
    if (!reading.deletes) for (const s of starts) push("read", s);
    // The `-delete` line describes find's OWN predicate: `deletes` also counts a
    // delete verb inside `-exec`, and printing that one here made
    // `find build -exec rm {} +` report a `-delete` that is not on the command
    // line — the inner command's gap line is the accurate one (#112 group 1).
    if (reading.ownDelete) gap(reading.byPattern ? GAP_FIND_DELETE_PATTERN : GAP_FIND_DELETE);
    // Only a clause in OPERATOR position gets the `-exec` gap: `-name '-exec'` is
    // a pattern naming a file called `-exec`, and claiming an unchecked inner
    // command there sent the reader looking for a clause that does not exist
    // (#130 review, third round).
    if (reading.exec) gap(GAP_FIND_EXEC);
    return;
  }

  if (program === "git") {
    scanGit(args, gap);
    return;
  }

  if (GREP_PROGRAMS.has(program)) {
    const rest = operands(args, GREP_VALUE_FLAGS);
    const hasPatternFlag = args.some((a) => a.text === "-e" || a.text === "-f");
    for (const f of (hasPatternFlag ? rest : rest.slice(1))) if (looksLikePath(f.text)) push("read", f);
    return;
  }

  if (READ_PROGRAMS.has(program)) {
    for (const f of operands(args)) if (looksLikePath(f.text)) push("read", f);
    return;
  }

  // No delete branch here: `rm`/`rmdir`/`unlink`/`shred`/`rd`/`del`/`erase`/
  // `Remove-Item`/`git clean`/`find -delete` come from scanDeleteTargets() above,
  // which owns the wildcard reading too. Keeping a second list here is exactly
  // how the two readings drift apart (issue #112 review).

  if (WRITE_PROGRAMS.has(program)) {
    for (const f of operands(args, new Set(["-m", "--mode", "-s", "--size"]))) push("write", f);
    return;
  }

  if (program === "cp" || program === "install" || program === "ln") {
    const ops = operands(args, new Set(["-m", "--mode", "-t", "--target-directory", "-S", "--suffix"]));
    const dest = ops[ops.length - 1];
    for (const src of ops.slice(0, -1)) if (looksLikePath(src.text)) push("read", src);
    if (dest && ops.length >= 2) push("write", dest);
    return;
  }

  if (program === "mv") {
    const ops = operands(args, new Set(["-t", "--target-directory", "-S", "--suffix"]));
    const dest = ops[ops.length - 1];
    for (const src of ops.slice(0, -1)) push("delete", src);
    if (dest && ops.length >= 2) push("write", dest);
    return;
  }

  if (program === "dd") {
    for (const a of args) {
      if (a.text.startsWith("of=")) push("write", { ...a, text: a.text.slice(3) });
      else if (a.text.startsWith("if=")) push("read", { ...a, text: a.text.slice(3) });
    }
  }
}

const GIT_RESTORE_VALUE_FLAGS = new Set(["-s", "--source", "--pathspec-from-file"]);
/** Options whose next word is a branch/revision, not a path (`git checkout -b x`). */
const GIT_CHECKOUT_VALUE_FLAGS = new Set(["-b", "-B", "--orphan", "--conflict", "-t", "--track", "--pathspec-from-file"]);
const GIT_PATHSPEC_FROM_FILE = "--pathspec-from-file";

/** `--pathspec-from-file[=<file>]`: the paths are read FROM A FILE, so the command
 *  line names no operand at all — which is exactly why the operand-count checks
 *  below used to stay silent (#138 review 2). */
function pathspecFromFile(args: ShellToken[]): boolean {
  return args.some((a) => a.text === GIT_PATHSPEC_FROM_FILE || a.text.startsWith(`${GIT_PATHSPEC_FROM_FILE}=`));
}

/**
 * `git`'s own reading (#112 group 2, #138 review). Two answers, by subcommand +
 * flag:
 *  - VISIBILITY (a gap line, never a refusal): `git restore <path>` unless only
 *    the index is touched, `git checkout` with a pathspec or `-f`, `git switch`
 *    with a force/discard flag, and `git reset --hard` (global-option variants
 *    included). The worktree file is replaced, so uncommitted work disappears
 *    with no trace — the snapshot cannot restore it. A `--pathspec-from-file`
 *    counts as a pathspec: the list is in the file, not on the command line.
 *  - NOTHING: `git restore --staged`, `git reset --mixed/--soft`, `git switch`
 *    without force, `git status`, and `git stash drop/clear` — a stash entry is
 *    not uncommitted worktree content, and dropping one is an explicit cleanup
 *    rather than a silent discard.
 * `git rm` is NOT read here: it deletes worktree files, so its pathspecs come from
 * `scanDeleteTargets()` with the same wildcard/guarded-name reading as `rm`
 * (#138 review 1).
 */
function scanGit(
  args: ShellToken[],
  gap: (message: string) => void,
): void {
  const { sub, rest } = gitSubcommand(args);
  const flag = (long: string, short?: string): boolean => rest.some((a) => a.text === long
    || (short !== undefined && /^-[a-zA-Z]+$/.test(a.text) && a.text.includes(short)));
  if (sub === "restore") {
    // `--staged`/`-S` alone only moves the index; the default is the worktree,
    // and `--worktree`/`-W` asks for it on top of a staged restore.
    const touchesWorktree = flag("--worktree", "W") || !flag("--staged", "S");
    if (touchesWorktree && (pathspecFromFile(rest) || gitOperands(rest, GIT_RESTORE_VALUE_FLAGS).length > 0)) {
      gap(GAP_GIT_RESTORE);
    }
    return;
  }
  if (sub === "checkout") {
    if (flag("--force", "f") || gitCheckoutNamesPath(rest)) gap(GAP_GIT_CHECKOUT);
    return;
  }
  if (sub === "switch") {
    if (flag("--force", "f") || flag("--discard-changes")) gap(GAP_GIT_SWITCH_FORCE);
    return;
  }
  if (sub === "reset") {
    if (rest.some((a) => a.text === "--hard")) gap(GAP_GIT_RESET_HARD);
    return;
  }
}

/** `git`'s global options (`-C <dir>`, `-c k=v`, `--no-pager` …) come BEFORE the
 *  subcommand, so the subcommand is not necessarily the first argument. The
 *  directory those options move the command to is NOT tracked here: every
 *  judgment in this file reads the subcommand only, and the pathspec basis that
 *  needs it (`git rm`, `git clean`) lives in `deleteSpecFor()`, which accumulates
 *  `-C`/`--work-tree` in order (#138 review 4). */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);

function gitSubcommand(args: ShellToken[]): { sub: string; rest: ShellToken[] } {
  let i = 0;
  while (i < args.length) {
    const t = args[i].text;
    if (!t.startsWith("-")) break;
    i++;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(t)) i++; // the option's own value word
  }
  return { sub: (args[i]?.text ?? "").toLowerCase(), rest: args.slice(i + 1) };
}

/** Operands of a git subcommand: flags dropped, `--` starts the pathspec list. */
function gitOperands(args: ShellToken[], valueFlags: ReadonlySet<string>): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === "--") { out.push(...args.slice(i + 1)); break; }
    if (valueFlags.has(t)) { i++; continue; }
    if (t.startsWith("-") && t !== "-") continue;
    out.push(args[i]);
  }
  return out;
}

/**
 * Whether a `checkout` names PATHS rather than a branch (#138 review 3). `--` with
 * words after it is unambiguous, and so are the three shapes below; otherwise the
 * operand has to read as a path (`git checkout .`, `git checkout src/app.ts`). A
 * SINGLE bare word stays a branch — git itself resolves the ambiguous `git
 * checkout main` case by what exists, which a static scan cannot see, so this reads
 * the unambiguous side only. `git checkout -f` is covered by the force flag, not
 * here.
 */
function gitCheckoutNamesPath(args: ShellToken[]): boolean {
  const ddash = args.findIndex((a) => a.text === "--");
  if (ddash >= 0 && args.length > ddash + 1) return true;
  // The pathspec list is in a file, so there is no word to read.
  if (pathspecFromFile(args)) return true;
  // `--ours`/`--theirs` exist only for conflicted PATHS: whatever follows is a
  // pathspec, including a bare `README` that `looksLikePath()` reads as a branch
  // name.
  if (args.some((a) => a.text === "--ours" || a.text === "--theirs")) return true;
  const ops = gitOperands(args, GIT_CHECKOUT_VALUE_FLAGS);
  // TWO operands is git's `<start-point> <path>` form (`git checkout HEAD README`):
  // the second word is a path whether or not it looks like one.
  if (ops.length >= 2) return true;
  return ops.some((t) => looksLikePath(t.text));
}

function kindLabel(kind: BashTargetKind): string {
  return kind === "read" ? "读" : kind === "delete" ? "删除" : "写";
}

/** A wildcard character — a delete operand carrying one is a PATTERN, and its
 *  refusal has to offer "narrow the pattern" as an exit (#137). */
const WILDCARD = /[*?[\]]/;

/**
 * #137: the narrowing exit line for a delete WILDCARD that was hard-denied BECAUSE
 * it lands on a guarded `.env` / `.env.<x>` name (`*.local`, `.env.z*`, `.env?`,
 * `.env.*`). `deleteVerdict()` refuses a literal `.env.*` with "密钥文件由用户自己
 * 创建…", which answers only "who may write the secret file" — a `rm -f *.local`
 * cleanup then has no way forward. A LITERAL name gets nothing extra: "write the
 * concrete file name" is not an exit for `rm -f .env.local`.
 *
 * The family is read off the judged path (`guardedNameFor()` resolves the pattern
 * onto `.env` / `.env.<x>`), not off the reason text.
 */
function wildcardEnvExit(target: BashPathTarget): string {
  if (!WILDCARD.test(target.token)) return "";
  const cut = Math.max(target.path.lastIndexOf("/"), target.path.lastIndexOf("\\"));
  const base = target.path.slice(cut + 1);
  if (base !== ".env" && !base.startsWith(".env.")) return "";
  return `出口（这条通配符）：${ENV_WILDCARD_EXIT}\n`;
}

/** The refusal for a delete the shared list hard-denies (root, `.env`, `.git`,
 *  system paths, `~/.ssh` …). Kept next to the loop so both the ordinary pass and
 *  the `.env.` wildcard pass say the same thing. */
function deleteDenyText(target: BashPathTarget, reason: string): string {
  return `${reason}\n${wildcardEnvExit(target)}[bash path gate: 命令里写明的删除目标被拒绝（"${target.token}"），整条命令没有执行]`;
}

/** The refusal for a delete that only another tool can authorize (node_modules,
 *  or a target outside the workspace) — bash's command approval is not a delete
 *  authorization. */
function deleteNeedsApprovalText(
  target: BashPathTarget,
  del: Extract<BashDeleteVerdict, { kind: "needs-approval" }>,
  scope: string,
): string {
  if (del.via === "protected") {
    // Same list as the rm tool (issue #76): node_modules is not silently
    // deletable here, and the refusal names the exit.
    return `[bash path gate] 命令要删除需要单独确认的目标，已拒绝：${target.path}\n`
      + `（命令里写的是 "${target.token}"）\n`
      + `${del.reason}\n`
      + `出口：${del.exit ?? "请用户自己确认后执行"}\n`
      + `bash 这一层只有「是否执行这条命令」的审批，不构成删除授权 —— 所以这里既不弹第二个窗也不放行，整条命令没有执行。`;
  }
  return `[bash path gate] 命令要删除工作区外的路径，已拒绝：${target.path}\n`
    + `（命令里写的是 "${target.token}"，工作区是 ${scope}）\n`
    + `bash 这一层只有「是否执行这条命令」的审批，不构成越界删除授权 —— 所以这里既不二次弹窗也不放行。越界删除请用 rm 工具（它有自己的越界授权通道）。`;
}

/** 口径 C: the refusal for a delete WILDCARD that can land on `.env.<x>`. It is a
 *  needs-approval verdict, so it names what was hit and how to narrow the pattern
 *  instead of reusing the literal-name wording. */
function envWildcardDenyText(target: BashPathTarget, verdict: { reason: string; exit: string }): string {
  return `[bash path gate] 删除目标是通配符，会落到受保护的 .env.* 上，需要单独确认，已拒绝：${target.path}\n`
    + `（命令里写的是 "${target.token}"）\n`
    + `${verdict.reason}\n`
    + `出口：${verdict.exit}\n`
    + `bash 这一层只有「是否执行这条命令」的审批，不构成删除授权 —— 所以这里既不弹第二个窗也不放行，整条命令没有执行。`;
}

/**
 * Judge an analysis with the SAME pure verdicts the file tools use. A verdict of
 * "needs approval" becomes a refusal here: bash's approval layer already fired
 * for the command as a whole, and an out-of-workspace write or a protected
 * delete NAMED in the command line must be authorized by the tool that owns that
 * question (write/edit/rm), not by a command prompt. Targets the command only
 * computes at run time never reach this verdict — they are in `analysis.gaps`.
 */
export function judgeBashPaths(analysis: BashPathAnalysis): BashPathVerdict {
  const scope = getSelectedWorkspace() ?? getWorkspaceRoot();
  const tail = {
    gaps: analysis.gaps,
    ...(analysis.unverifiedDeletes.length > 0 ? { deleteGate: formatDeleteGateNotice(analysis.unverifiedDeletes) } : {}),
  };
  // 口径 C targets are judged LAST: a wildcard that can hit `.env.*` must not
  // replace the wording of a hard denial the same command also earns (the root,
  // a guarded name), and a `find . -name '*.tmp' -delete` keeps its root refusal.
  const envWildcards: BashPathTarget[] = [];
  for (const target of analysis.targets) {
    if (target.kind === "delete") {
      if (target.envWildcard) { envWildcards.push(target); continue; }
      const del = judgeBashDeletePath(target.path, target.command);
      if (del.kind === "allow") continue;
      if (del.kind === "deny") return { deny: deleteDenyText(target, del.reason), ...tail };
      return { deny: deleteNeedsApprovalText(target, del, scope), ...tail };
    }
    const verdict = target.kind === "read" ? judgeReadPath(target.path) : judgeWritePath(target.path);
    if (verdict.kind === "allow") continue;
    if (verdict.kind === "deny") {
      return {
        deny: `${verdict.reason}\n[bash path gate: 命令里写明的${kindLabel(target.kind)}目标被拒绝（"${target.token}"），整条命令没有执行]`,
        ...tail,
      };
    }
    const hint = target.kind === "read"
      ? "越界读请用 read/grep 工具（它们会单独征求越界授权），或把该目录设为工作区"
      : "越界写请用 write/edit 工具（它们会单独征求越界授权），或把该目录加进 security.allowedWritePaths / 选择为工作区";
    return {
      deny: `[bash path gate] 命令要${kindLabel(target.kind)}工作区外的路径，已拒绝：${target.path}\n`
        + `（命令里写的是 "${target.token}"，工作区是 ${scope}）\n`
        + `bash 这一层只有「是否执行这条命令」的审批，不构成越界${kindLabel(target.kind)}授权 —— 所以这里既不二次弹窗也不放行。${hint}。`,
      ...tail,
    };
  }
  for (const target of envWildcards) {
    if (!target.prefixOnly) {
      // The static prefix still gets its say — `find build … -name '*.tmp'` is
      // judged at `build` first, so node_modules/outside keeps its own wording.
      const del = judgeBashDeletePath(target.path, target.command);
      if (del.kind === "deny") return { deny: deleteDenyText(target, del.reason), ...tail };
      if (del.kind === "needs-approval") return { deny: deleteNeedsApprovalText(target, del, scope), ...tail };
    }
    return {
      deny: envWildcardDenyText(target, envWildcardDeleteVerdict(target.envWildcard!, target.token)),
      ...tail,
    };
  }
  return tail;
}

/** Analyze + judge in one call (what the bash tool runs before spawning). */
export function judgeBashCommand(command: string, cwd: string): BashPathVerdict {
  return judgeBashPaths(analyzeBashPaths(command, cwd));
}

/** The single gap line printed when a command's paths could not all be judged. */
export function formatBashPathGap(gaps: string[]): string {
  return `[bash path gate: 本条命令的动态部分未做路径检查 — ${gaps.join("；")}]`;
}

/**
 * The line for a DELETE the gate could not verify (issue #112). It belongs on the
 * FIRST line of the tool output: the gap line at the end of a long output is read
 * as ordinary chatter, and "a delete nobody checked" must not look like coverage.
 */
function formatDeleteGateNotice(reasons: string[]): string {
  return `[delete-gate: 本次删除未被验证 — 删除门没有判过目标：${reasons.join("；")}（拒绝/放行都只针对命令行上写明的目标）]`;
}
