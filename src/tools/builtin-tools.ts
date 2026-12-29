import { reportError } from "../util/error-report.js";
import { redactSecrets as redact } from "../security/redact.js";

// =============================================================================
// OrbLoop Built-in Tools — Claude Code-compatible toolset (~20 tools)
// Each tool has: fqn, description, parameters, risk, permissions, result budget
// =============================================================================

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { execSync, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { buildShellEnv, cmdExe, gitBashPath, gitExePath } from "./shell-harness.js";

// GBK/UTF-8 safe decoder for Windows Chinese output. Uses Node's built-in
// TextDecoder (full-ICU); no undeclared iconv-lite / ESM-invalid require().
export function safeDecode(buf: Buffer): string {
  const utf8 = buf.toString("utf-8");
  // If UTF-8 produced replacement characters, try GBK (common on Chinese Windows).
  if (utf8.includes("\uFFFD")) {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      try { return buf.toString("latin1"); } catch { return utf8; }
    }
  }
  return utf8;
}
import { join, resolve, extname, isAbsolute } from "node:path";
import { homedir } from "node:os";
import {
  isInsideSelectedWorkspace,
  isInsideWorkspace,
  isScratchWorkspacePath,
  isAllowedOutsideWrite,
  isSystemWriteBlocked,
  getSelectedWorkspace,
  getWorkspaceRoot,
  protectedWriteReason,
  protectedDeleteReason,
  isSecretReadAllowed,
} from "../security/paths.js";
import { isSecretPath } from "../security/secrets.js";
import { sanitizeExternal } from "../security/injection-guard.js";
import { safeFetchText } from "../security/egress.js";

const T = "string" as const, N = "number" as const, B = "boolean" as const;
const BINARY_EXTS = new Set([".exe",".dll",".so",".dylib",".wasm",".bin",".dat",".zip",".tar",".gz",".7z",".rar",".docx",".pptx",".xlsx",".pdf",".png",".jpg",".jpeg",".gif",".ico",".mp3",".mp4",".avi",".mov",".woff",".woff2",".ttf",".eot",".class",".pyc",".o",".obj",".lib",".a"]);

function isBinaryFile(path: string): boolean {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return BINARY_EXTS.has(ext);
}

// ---- Windows shell harness ----
// Every shell-using tool (bash/grep/search/find/git/docker/notify) runs through
// buildShellEnv() from ./shell-harness.js: a known-good environment that always
// carries Git's unix tools (usr\bin) PLUS C:\Windows\System32 + C:\Windows, so
// the tools work no matter how the app was launched (terminal, Electron
// shortcut, packaged exe) and no matter how stripped the inherited PATH is.
// The local `shellEnv()` alias below keeps all call sites unchanged.
function shellEnv(): NodeJS.ProcessEnv {
  // Never hand provider/API credentials to child processes. Bash is
  // prompt-injectable; secrets stay in the Node process only.
  const env = buildShellEnv();
  for (const k of Object.keys(env)) {
    if (/(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD)(?:_|$)/i.test(k)) delete env[k];
  }
  return env;
}

// ---- Exit-code semantics (issue #60) ----
// An exit code alone cannot tell "the command failed" from "the command ran and
// its answer was no". And in `a | b`, the shell reports only b's status, so the
// failure of a segment that actually did the work disappears. Both used to be
// reported as plain success/failure with no hint about what the code meant.
const PROBE_SEGMENT = /^(?:!|command\s+|sudo\s+|time\s+)?(?:grep|egrep|fgrep|rg|ag|ack|diff|cmp|test|\[|findstr)\b/;

/** Split a command line on `;`, `&&`, `||` and single `|` (quotes/escapes respected). */
function commandSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = "", quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; cur += ch; continue; }
    if (ch === "\\") { cur += ch + (cmd[i + 1] ?? ""); i++; continue; }
    if (ch === "|" && cmd[i + 1] === "|") { segments.push(cur); cur = ""; i++; continue; }
    if (ch === "|" || ch === ";" || ch === "&") { segments.push(cur); cur = ""; continue; }
    cur += ch;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function lastCommandSegment(cmd: string): string {
  return commandSegments(cmd).pop() ?? "";
}

/** grep/rg/diff/cmp/test exit 1 = "no match / no difference", i.e. a valid answer. */
export function isProbeCommand(cmd: string): boolean {
  return PROBE_SEGMENT.test(lastCommandSegment(cmd).replace(/^\(+/, ""));
}

/** `expectedExitCodes` accepts "1,2", [1,2] or "1 2". */
export function parseExitCodeList(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  const text = Array.isArray(raw) ? raw.join(",") : String(raw);
  return text.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
    .map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    .slice(0, 8);
}

// ---- Static path gate for shell commands (issue #36) ----
// read/write/edit/ls/... run through guardRead/guardWrite; bash did not, so
// `cat ~/.ssh/id_rsa`, `echo x > .env` and `echo x > .orbloop/state.json` were
// only screened by the command classifier, which looks for dangerous patterns
// rather than for the paths a command names. This gate resolves the targets a
// command names literally and runs them through the same guards. Paths that
// cannot be read statically (variables, subshells, globs) are NOT pretended to
// be covered — the result says how many targets were checked.
const SHELL_READ_VERBS = new Set(["cat", "head", "tail", "wc", "nl", "od", "strings", "grep", "egrep", "fgrep", "rg", "jq", "less", "more", "md5sum", "sha256sum", "file"]);
const SHELL_WRITE_VERBS = new Set(["touch", "mkdir", "rm", "rmdir", "truncate", "tee", "cp", "mv", "install", "ln", "dd"]);
const SHELL_DEVICE_TARGETS = new Set(["/dev/null", "/dev/tty", "/dev/stdout", "/dev/stderr", "/dev/zero", "nul", "con", "nul:", "/dev/stdin"]);

function expandHomePath(tok: string): string {
  if (tok === "~") return homedir();
  if (tok.startsWith("~/")) return join(homedir(), tok.slice(2));
  return tok;
}

function looksLikePath(tok: string): boolean {
  if (!tok || tok.startsWith("-") || tok.startsWith("$") || tok.includes("$(") || tok.includes("`")) return false;
  if (/^[0-9.]+[a-zA-Z%]?$/.test(tok)) return false; // sizes, counts, durations
  return true;
}

function shellTokens(segment: string): string[] {
  const toks: string[] = [];
  let cur = "", q: string | null = null, started = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (q) { if (ch === q) q = null; else cur += ch; started = true; continue; }
    if (ch === "\\") { cur += segment[i + 1] ?? ""; started = true; i++; continue; }
    if (ch === "'" || ch === '"') { q = ch; started = true; continue; }
    if (/\s/.test(ch)) { if (started) { toks.push(cur); cur = ""; started = false; } continue; }
    cur += ch; started = true;
  }
  if (started) toks.push(cur);
  return toks;
}

/** Literal write/read targets named by a shell command (best effort). */
function shellPathTargets(command: string): { writes: string[]; reads: string[]; opaque: boolean } {
  const writes: string[] = [], reads: string[] = [];
  for (const seg of commandSegments(command)) {
    // Redirections: `> f`, `>> f`, `2> f`, `&> f` — a target is a write. Quoted
    // text is removed first so `git commit -m "a > b"` is not read as a write.
    const bare = seg.replace(/"[^"]*"|'[^']*'/g, " ");
    const redirect = /(?<!>)(?:>>?|\d>>?|&>)\s*([^\s;|&<>]+)/g;
    for (const m of bare.matchAll(redirect)) if (m[1] && !m[1].startsWith("&")) writes.push(m[1]);
    const toks = shellTokens(seg);
    let vi = -1;
    for (let i = 0; i < toks.length && i < 4; i++) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) continue; // FOO=bar
      if (["sudo", "env", "time", "command", "nohup"].includes(toks[i])) continue;
      vi = i; break;
    }
    if (vi < 0) continue;
    const verb = toks[vi].toLowerCase();
    const rest = toks.slice(vi + 1).filter((t) => !t.startsWith("-"));
    if (SHELL_READ_VERBS.has(verb)) { for (const t of rest) if (looksLikePath(t)) reads.push(t); }
    if (!SHELL_WRITE_VERBS.has(verb)) continue;
    if (verb === "cp" || verb === "mv" || verb === "install" || verb === "ln") {
      if (rest.length >= 2) writes.push(rest[rest.length - 1]);
      if (verb === "cp" || verb === "install") reads.push(rest[0]);
      continue;
    }
    if (verb === "dd") {
      const of = rest.find((t) => t.startsWith("of="));
      if (of) writes.push(of.slice(3));
      continue;
    }
    for (const t of rest) if (looksLikePath(t)) writes.push(t);
  }
  const opaque = /\$\(|`|\*/.test(command);
  return { writes, reads, opaque };
}

export async function guardBashPaths(command: string, cwd: string, ctx?: Record<string, unknown>): Promise<{ deny?: string; checked: number; opaque: boolean }> {
  const { writes, reads, opaque } = shellPathTargets(command);
  let checked = 0;
  for (const raw of writes) {
    const tok = expandHomePath(raw);
    if (SHELL_DEVICE_TARGETS.has(tok.toLowerCase())) continue;
    const abs = isAbsolute(tok) ? tok : resolve(cwd, tok);
    checked++;
    const deny = await guardWrite(abs, ctx);
    if (deny) return { deny: `bash write target: ${deny}`, checked, opaque };
  }
  for (const raw of reads) {
    const tok = expandHomePath(raw);
    if (SHELL_DEVICE_TARGETS.has(tok.toLowerCase())) continue;
    // Bare words are usually patterns (grep foo); bare *filenames* with a dot
    // (`.env`) still hit the secret read check.
    if (!/[/\\~]/.test(tok) && !isAbsolute(tok) && !/\./.test(tok)) continue;
    const abs = isAbsolute(tok) ? tok : resolve(cwd, tok);
    checked++;
    const deny = await guardRead(abs, ctx);
    if (deny) return { deny: `bash read target: ${deny}`, checked, opaque };
  }
  return { checked, opaque };
}

// ---- Pure-Node recursive grep (no external binary needed) ----
// Directory searches are the case that broke under a minimal PATH: the binary
// tier failed, and the old fallback only scanned single files — so a directory
// search returned "No matches" even when there were hits. This walker handles
// files AND directories, with case-insensitivity, context lines and a glob filter,
// so `grep` keeps working whatever the shell environment is.
const GREP_SKIP_DIRS = new Set(["node_modules", ".git", ".orbloop", "dist", ".claude", "build", ".next", "coverage", "target", ".venv", "__pycache__"]);
const GREP_SKIP_EXTS = new Set([".exe", ".dll", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".wasm", ".map", ".lock", ".woff", ".woff2", ".ttf", ".eot", ".zip", ".tar", ".gz", ".7z", ".pdf", ".mp3", ".mp4"]);

function nodeGrepLines(opts: {
  dir: string;              // file or directory to search
  pattern: string;
  caseInsensitive: boolean;
  context?: number;         // lines of context around each hit (-A/-B/-C)
  glob?: string | null;     // file-name filter, e.g. "*.ts"
  max?: number;
}): string[] {
  const { dir, pattern, caseInsensitive, context = 0, glob = null, max = 200 } = opts;
  const results: string[] = [];
  let src: RegExp;
  try { src = new RegExp(pattern, caseInsensitive ? "gi" : "g"); }
  catch { src = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseInsensitive ? "gi" : "g"); }
  const globRe = glob ? new RegExp(glob.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$") : null;
  const scanText = (path: string, text: string): void => {
    if (results.length >= max) return;
    const lines = text.split("\n");
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      src.lastIndex = 0;
      if (src.test(lines[i])) { hits.push(i); if (hits.length >= max) break; }
    }
    if (hits.length === 0) return;
    const shown = new Set<number>();
    for (const h of hits) {
      for (let i = Math.max(0, h - context); i <= Math.min(lines.length - 1, h + context) && results.length < max; i++) {
        if (shown.has(i)) continue;
        shown.add(i);
        results.push(`${path}:${i + 1}${hits.includes(i) ? ":" : "-"}${lines[i].slice(0, 500)}`);
      }
    }
  };
  const walk = (p: string): void => {
    if (results.length >= max) return;
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isFile()) {
      if (isSecretPath(p) && !isSecretReadAllowed()) return;
      if (globRe && !globRe.test(p)) return;
      if (st.size > 1_500_000) return;
      if (GREP_SKIP_EXTS.has(extname(p).toLowerCase())) return;
      try {
        const text = readFileSync(p, "utf-8");
        if (text.includes("\u0000")) return; // binary
        scanText(p, text);
      } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr);  /* unreadable */ }
    } else if (st.isDirectory()) {
      if (GREP_SKIP_DIRS.has(p.split(/[\\/]/).pop() || "")) return;
      let entries;
      try { entries = readdirSync(p, { withFileTypes: true }); } catch { return; }
      for (const e of entries) walk(join(p, e.name));
    }
  };
  walk(dir);
  return results.slice(0, max);
}

// ---- Helper: truncate ----
function trunc(s: string, max: number, kind?: string): string {
  if (s.length <= max) return s;
  if (kind === "file") {
    const lines = s.split("\n");
    if (lines.length > 200) return lines.slice(0, 100).join("\n") + `\n[... ${lines.length - 120} lines truncated ...]\n` + lines.slice(-20).join("\n");
    // Few lines but still over the output cap → fall through to the char cap.
  }
  const half = Math.floor(max / 2);
  return s.slice(0, half) + `\n[... ${Math.max(0, s.length - max)} chars truncated ...]\n` + s.slice(-half);
}

/** Hard cap for read/edit input files. Env-overridable for tests/tuning (min 512 bytes). */
const DEFAULT_MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_READ_OUTPUT_CHARS = 50_000;
/** Cheap ReDoS guard for model-controlled search regexes (pure-Node walker has no external timeout). */
export function unsafeRegexReason(pattern: string): string | null {
  if (typeof pattern !== "string" || pattern.length === 0) return "empty pattern";
  if (pattern.length > 400) return "pattern too long (max 400 chars)";
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) return "nested quantifier";
  if (/(?:\.\*|\.\+){2,}/.test(pattern)) return "repeated wildcard quantifiers";
  return null;
}
export function maxTextFileBytes(): number {
  const raw = process.env["ORBLOOP_MAX_TEXT_FILE_BYTES"];
  if (!raw) return DEFAULT_MAX_TEXT_FILE_BYTES;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 512 ? n : DEFAULT_MAX_TEXT_FILE_BYTES;
}

// ---- P1-D: bash classifier + workspace write gate (wired from repl.ts) ----
let bashClassifier: ((cmd: string, cwd?: string) => { class: string; reason?: string }) | null = null;
let bashDefaultTimeoutMs = 120_000;
let bashEnabled = true;
export function setBashClassifier(fn: ((cmd: string, cwd?: string) => { class: string; reason?: string }) | null): void {
  bashClassifier = fn;
}
/** Central fail-closed gate: ToolExecutor refuses bash when no classifier is wired. */
export function isBashClassifierConfigured(): boolean {
  return bashClassifier !== null;
}
/** Wire config virtualization.bash.{enabled,timeoutMs} into the builtin bash tool. */
export function configureBashRuntime(opts: { enabled?: boolean; timeoutMs?: number }): void {
  if (typeof opts.enabled === "boolean") bashEnabled = opts.enabled;
  if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1000) bashDefaultTimeoutMs = opts.timeoutMs;
}
/** Current bash classifier result for a command (used by tool-batch caution surfacing). */
export function classifyBashCommand(cmd: string, cwd?: string): { class: string; reason?: string } | null {
  return bashClassifier ? bashClassifier(cmd, cwd) : null;
}

/** Returns a deny message, or null if the write is allowed (permission-gated via ctx).
 *  Exported so tests2/environment-context.test.ts can cross-check the injected
 *  environment block against the guard that actually runs. */
export async function guardWrite(path: string, ctx?: any): Promise<string | null> {
  const sys = isSystemWriteBlocked(path);
  if (sys) return `Blocked: cannot write to ${sys}: ${path}`;
  const prot = protectedWriteReason(path);
  if (prot) return `Blocked: ${prot}: ${path}`;
  // Task scratch space never prompts.
  if (isScratchWorkspacePath(path)) return null;
  if (isInsideSelectedWorkspace(path) || isAllowedOutsideWrite(path)) return null;
  // Outside the selected workspace — coordinator prompts the user; workers have
  // no hook → hard deny. With no workspace selected, the project root is NOT
  // implicitly writable: say so clearly instead of silently denying.
  if (ctx?.onWriteOutsideWorkspace && await ctx.onWriteOutsideWorkspace(path)) return null;
  const selected = getSelectedWorkspace();
  return selected
    ? `Denied: outside workspace — ${path}`
    : `Denied: outside workspace — no workspace selected (project root ${getWorkspaceRoot()} is read-only for writes by default); select a workspace first: ${path}`;
}

/** Returns a deny message, or null if the read is allowed (permission-gated via ctx).
 *  Reads use the PROJECT ROOT as the read set; outside it a coordinator prompts,
 *  while a worker (no hook) is hard-denied and never receives content.
 *  Exported so tests2/environment-context.test.ts can cross-check the injected
 *  environment block against the guard that actually runs. */
export async function guardRead(path: string, ctx?: any): Promise<string | null> {
  if (isSecretPath(path) && !isSecretReadAllowed()) {
    return `Blocked: secret-like file (${path}) requires explicit opt-in — set security.allowSecretReads=true or ORBLOOP_ALLOW_SECRET_READS=1 for redacted reads`;
  }
  if (isInsideWorkspace(path) || isAllowedOutsideWrite(path)) return null;
  if (ctx?.onReadOutsideWorkspace && await ctx.onReadOutsideWorkspace(path)) return null;
  return `需要用户授权：路径在工作区外，未获授权 — ${path}`;
}

// =============================================================================
// Tool Definitions
// =============================================================================

// ---- safe read-only git (no shell, explicit flag allowlists) ----
// The old implementation interpolated `args` into a shell command; a
// read-only-labelled tool could therefore run arbitrary commands or mutate
// the repo through branch/config/show --output. This is now spawn-argv only.
const GIT_SUB_FLAGS: Record<string, Set<string>> = {
  status: new Set(["--short", "-s", "--branch", "-b", "--porcelain", "--porcelain=v1", "-sb", "-sb", "--no-color", "--"]),
  diff: new Set(["--stat", "--numstat", "--name-only", "--name-status", "--cached", "--staged", "--no-color", "--color=never", "-M", "--find-renames", "--no-renames", "--"]),
  log: new Set(["--oneline", "--stat", "--name-only", "--decorate", "--graph", "--all", "--no-color", "-p", "--patch", "-M", "--find-renames", "--"]),
  show: new Set(["--stat", "--name-only", "--no-color", "--oneline", "-p", "--patch", "--"]),
  branch: new Set(["-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--show-current", "--no-color"]),
};
const GIT_VALUE_FLAGS = new Set(["-n", "--max-count", "-U", "--unified", "--since", "--until", "--author"]);

function tokenizeGitArgs(raw: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) { out.push(cur); cur = ""; started = false; }
      continue;
    }
    cur += ch; started = true;
  }
  if (quote) return null;
  if (started) out.push(cur);
  return out;
}

function safeGitArgv(sub: string, rawArgs: string): { ok: true; argv: string[] } | { ok: false; error: string } {
  const normSub = String(sub || "").trim().toLowerCase();
  const allowedFlags = GIT_SUB_FLAGS[normSub];
  if (!allowedFlags) return { ok: false, error: `Subcommand not allowed (read-only: status, diff, log, show, branch): ${normSub || "(empty)"}` };
  const tokens = tokenizeGitArgs(String(rawArgs || ""));
  if (!tokens) return { ok: false, error: "Unbalanced quotes in git args" };
  if (normSub === "branch") {
    for (const t of tokens) {
      if (!allowedFlags.has(t)) return { ok: false, error: "git branch only supports listing flags (no branch creation/deletion)" };
    }
    return { ok: true, argv: tokens };
  }
  const argv: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.includes("\0") || /[\r\n]/.test(t)) return { ok: false, error: "Invalid control character in git args" };
    if (afterDoubleDash) { argv.push(t); continue; }
    if (t === "--") { afterDoubleDash = true; argv.push(t); continue; }
    if (t.startsWith("-")) {
      if (allowedFlags.has(t)) { argv.push(t); continue; }
      const m = /^(--max-count=|-n|-U|--unified=)(\d+)$/.exec(t);
      if (m) { argv.push(t); continue; }
      if (/^(--since=|--until=|--author=).+/.test(t)) { argv.push(t); continue; }
      if (GIT_VALUE_FLAGS.has(t)) {
        const next = tokens[i + 1];
        if (!next || next.startsWith("-")) return { ok: false, error: `Missing value for ${t}` };
        argv.push(t, next); i++; continue;
      }
      return { ok: false, error: `Git flag not allowed in read-only mode: ${t}` };
    }
    if (normSub === "branch") return { ok: false, error: "git branch only supports listing (no branch names)" };
    argv.push(t);
  }
  return { ok: true, argv };
}

export interface NotifyPlan {
  command: string;
  args: string[];
  /** Message is passed out-of-band (env), never embedded in a script/command string. */
  env?: Record<string, string>;
  /** Secondary argv if the native toast command fails (Windows PowerShell fallback). */
  fallback?: { command: string; args: string[] };
}

/** Pure command-plan builder, exported for tests: message never enters argv/script. */
export function buildNotifyPlan(platform: NodeJS.Platform, message: string): NotifyPlan {
  if (platform === "win32") {
    const script = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $template.GetElementsByTagName('text')[0].AppendChild($template.CreateTextNode('OrbLoop')) | Out-Null; $template.GetElementsByTagName('text')[1].AppendChild($template.CreateTextNode($env:ORBLOOP_NOTIFY_MSG)) | Out-Null; $toast = New-Object Windows.UI.Notifications.ToastNotification($template); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('OrbLoop').Show($toast)";
    return {
      command: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      env: { ORBLOOP_NOTIFY_MSG: message },
      fallback: {
        command: "powershell",
        args: ["-NoProfile", "-NonInteractive", "-Command", "Write-Host ('OrbLoop: ' + $env:ORBLOOP_NOTIFY_MSG) -ForegroundColor Green"],
      },
    };
  }
  if (platform === "darwin") {
    const escaped = message.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return { command: "osascript", args: ["-e", `display notification "${escaped}" with title "OrbLoop"`] };
  }
  return { command: "notify-send", args: ["OrbLoop", message] };
}

export const builtinTools: any[] = [

  // ---- orbloop:time ----
  { fqn: "orbloop:time", description: "Get current date and time. Use when you need to know what time it is, calculate dates, or timestamp something.", parameters: [], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => { const d = new Date(); return { success: true, output: `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}:${String(d.getSeconds()).padStart(2,"0")} (${["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getDay()]})` }; } },

  // ---- orbloop:read ----
  { fqn: "orbloop:read", description: "Read a text file with LINE NUMBERS. Output format: 'N: content'. Copy the EXACT line content (without line number prefix) as oldString for orbloop_edit. Binary files rejected.", parameters: [{ name: "path", type: T, required: true, description: "File path (relative or absolute)" }, { name: "offset", type: N, required: false, description: "Start line number (1-based)" }, { name: "limit", type: N, required: false, description: "Max lines to read (default 200)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const p = a.path as string;
      const gate = await guardRead(p, ctx);
      if (gate) return { success: false, output: "", error: gate };
      if (isBinaryFile(p)) return { success: false, output: "", error: `Binary file detected: ${p}.` };
      try {
        const limit = maxTextFileBytes();
        const st = statSync(p);
        if (st.size > limit) {
          return {
            success: false, output: "",
            error: `File too large to read (${st.size} bytes; limit ${limit}). Use orbloop:grep or orbloop:bash (head/tail/rg) for large logs, or read a smaller file.`,
          };
        }
        const raw = readFileSync(p, "utf-8");
        const lines = raw.split("\n");
        const offset = (a.offset as number) || 1;
        const start = Math.max(0, offset - 1);
        const lim = Number(a.limit);
        const end = Number.isFinite(lim) && lim > 0 ? start + lim : start + 200;
        // Add line numbers so LLM can reference exact lines for edit tool
        const result = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join("\n");
        // Truncate/redact only the bounded output — never run regexes over an
        // entire multi-megabyte file, and never leak secrets in returned lines.
        let out = trunc(result, MAX_READ_OUTPUT_CHARS, "file");
        out = redact(out);
        if (!isInsideWorkspace(p)) out = sanitizeExternal(out, "external file");
        return { success: true, output: out };
      } catch (e: any) { return { success: false, output: "", error: e.message }; }
    } },

  // ---- orbloop:write ----
  { fqn: "orbloop:write", description: "Write content to a file atomically. Creates parent directories automatically.", parameters: [{ name: "path", type: T, required: true, description: "File path" }, { name: "content", type: T, required: true, description: "Content to write" }, { name: "append", type: B, required: false, description: "Append instead of overwrite" }], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const p = a.path as string;
      const gate = await guardWrite(p, ctx);
      if (gate) return { success: false, output: "", error: gate };
      if (typeof a.content !== "string") return { success: false, output: "", error: "content is required." };
      const content = a.content as string;
      const limit = maxTextFileBytes();
      const contentBytes = Buffer.byteLength(content, "utf-8");
      if (contentBytes > limit) {
        return { success: false, output: "", error: `Content too large (${contentBytes} bytes; limit ${limit}).` };
      }
      if (a.append) {
        try {
          const existing = statSync(p).size;
          if (existing + contentBytes > limit) {
            return { success: false, output: "", error: `Appended file would be too large (${existing + contentBytes} bytes; limit ${limit}).` };
          }
        } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr);  /* new file */ }
      }
      try { const dir = resolve(p, ".."); if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); const flag = a.append ? "a" : "w"; writeFileSync(p, content, { encoding: "utf-8", flag }); const size = statSync(p).size; const preview = content.split("\n").slice(0, 3).join("\n"); return { success: true, output: `Written ${size} bytes to ${p}\nPreview:\n${preview}`, modifiedFiles: [p] }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

  // ---- orbloop:edit ----
  { fqn: "orbloop:edit", description: "Replace text in a file. Three modes: 'line' (startLine/endLine, most reliable), 'string' (oldString exact match), 'whole' (replace entire file). Weak models should use 'whole' mode.", parameters: [
    { name: "path", type: T, required: true, description: "File path" },
    { name: "newString", type: T, required: true, description: "Replacement text (or full new content if mode=whole)" },
    { name: "oldString", type: T, required: false, description: "Exact text to replace (mode=string)" },
    { name: "startLine", type: N, required: false, description: "Start line (1-based, mode=line)" },
    { name: "endLine", type: N, required: false, description: "End line inclusive (mode=line)" },
    { name: "mode", type: T, required: false, description: "line | string | whole. Default: line if startLine given, else string if oldString given, else whole." },
  ], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      try {
        const p = a.path as string;
        const gate = await guardWrite(p, ctx);
        if (gate) return { success: false, output: "", error: gate };
        const mode = (a.mode as string) || ((a.startLine) ? "line" : (a.oldString) ? "string" : "");
        if (!mode) return { success: false, output: "", error: "Specify a mode: mode=\"line\" (startLine), mode=\"string\" (oldString), or mode=\"whole\" (full file replace). whole is safest for weak models." };
        if (typeof a.newString !== "string") return { success: false, output: "", error: "newString is required." };
        const newStr = a.newString as string;
        const limit = maxTextFileBytes();
        const newBytes = Buffer.byteLength(newStr, "utf-8");
        if (newBytes > limit) {
          return { success: false, output: "", error: `New content too large (${newBytes} bytes; limit ${limit}).` };
        }
        if (mode === "whole") {
          writeFileSync(p, newStr, "utf-8");
          return { success: true, output: `Replaced entire file ${p} (${newStr.length} chars)`, modifiedFiles: [p] };
        }
        const st = statSync(p);
        if (st.size > limit) {
          return {
            success: false, output: "",
            error: `File too large to edit (${st.size} bytes; limit ${limit}). Use mode=whole with a small replacement, or edit a smaller file.`,
          };
        }
        const content = readFileSync(p, "utf-8");
        const lines = content.split("\n");
        let old: string = "";

        // LINE MODE — extract by line numbers
        if (mode === "line") {
          const sl = (a.startLine as number) || 1;
          const el = (a.endLine as number) || sl;
          if (sl < 1 || el > lines.length) return { success: false, output: "", error: `Line out of range. File has ${lines.length} lines, requested ${sl}-${el}. Try mode=whole for full replacement.` };
          old = lines.slice(sl - 1, el).join("\n");
        }
        // STRING MODE — exact match
        else {
          old = a.oldString as string;
          if (!old) return { success: false, output: "", error: "Provide oldString or use mode=whole." };
        }

        const count = content.split(old).length - 1;
        if (count === 0) {
          const preview = lines.slice(0, 10).map((l, i) => `${i + 1}: ${l.slice(0, 100)}`).join("\n");
          return { success: false, output: "", error: `Text not found. If unsure of exact text, re-read file then use mode=whole to replace entire content. File start:\n${preview}` };
        }
        const updated = content.replace(old, newStr);
        const updatedBytes = Buffer.byteLength(updated, "utf-8");
        if (updatedBytes > limit) {
          return { success: false, output: "", error: `Resulting file would be too large (${updatedBytes} bytes; limit ${limit}).` };
        }
        writeFileSync(p, updated, "utf-8");
        return { success: true, output: `Replaced ${mode === "line" ? `lines ${a.startLine}-${a.endLine || a.startLine}` : "1 occurrence"} in ${p}\nOld: ${old.slice(0, 80)}\nNew: ${newStr.slice(0, 80)}`, modifiedFiles: [p] };
      } catch (e: any) { return { success: false, output: "", error: e.message }; }
    } },

  // ---- orbloop:bash ----
  { fqn: "orbloop:bash", description: `Execute a shell command. Returns exit code, timing, stdout, and stderr.

POWERFUL: run compilers, formatters, git, package managers, scripts, and CLI tools.
Use for: npm/pip/cargo installs, git operations, file manipulation, code generation tools,
Python/Node.js scripts, database queries, docker, ffmpeg, pandoc, unzip, etc.

OUTPUT: stdout + stderr + elapsed time + idle time. Keeps running while producing output.
Killed after 60s of no output (stuck detection) or when the timeout expires.
The timeout is a hard deadline; idle/stall detection are additional safety nets.`,
    parameters: [
      { name: "command", type: T, required: true, description: "Shell command or pipeline to execute" },
      { name: "cwd", type: T, required: false, description: "Working directory (default: project root)" },
      { name: "timeout", type: N, required: false, description: "Max runtime in ms (default 120s). The command is killed when this expires; 60s of silence also kills it." },
      { name: "expectedExitCodes", type: T, required: false, description: "Extra exit codes that still mean success, e.g. \"1\" for a probe you expected to answer 'no'. grep/rg/diff/cmp/test exit 1 is already treated as a negative answer." },
      { name: "description", type: T, required: false, description: "Brief description of what this command does (shown in UI)" },
    ], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const cmd = a.command as string;
      const desc = (a.description as string) || cmd.slice(0, 60);
      const expectedCodes = parseExitCodeList(a.expectedExitCodes);
      const probeCommand = isProbeCommand(cmd);
      if (!bashEnabled) return { success: false, output: "", error: "BLOCKED: bash is disabled by config (virtualization.bash.enabled=false)" };
      const cwd = (a.cwd as string) || getSelectedWorkspace() || getWorkspaceRoot();
      // Path gate: the read/write guards apply to paths this command names
      // literally, same as read/write/edit tools (issue #36).
      const pathGate = await guardBashPaths(cmd, cwd, ctx);
      if (pathGate.deny) return { success: false, output: "", error: pathGate.deny };
      const pathGateNote = pathGate.checked > 0
        ? `[path gate: ${pathGate.checked} target(s) checked${pathGate.opaque ? "; targets built from variables/globs were not checked" : ""}]`
        : "";
      // Pipelines: only the last segment's status reaches the caller, so a crash
      // in `node ... | tail -3` reads as exit 0. `set -o pipefail` (bash only) makes
      // the shell report the first failing segment instead.
      const hasPipeline = commandSegments(cmd).length > 1;
      const pipedCmd = hasPipeline ? `set -o pipefail\n${cmd}` : cmd;

      // Safety: classify via BashSandbox (rules merged with config permissions.dangerousCommands)
      if (bashClassifier) {
        const cls = bashClassifier(cmd, cwd);
        if (cls?.class === "dangerous") {
          return { success: false, output: "", error: `BLOCKED by sandbox: ${cls.reason || "dangerous command pattern"}` };
        }
      }

      return new Promise((resolve) => {
        const startTime = performance.now();
        const requestedTimeout = (a.timeout as number) || bashDefaultTimeoutMs; // config default; explicit per-call arg still allowed
        const IDLE_TIMEOUT = 60000; // 1 min silence = stuck
        const STALL_TIMEOUT = 30000; // 30s of <100B/s = stalled
        const chunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let timedOut = false;
        let lastOutputTime = startTime;
        let recentBytes = 0; // bytes in current stall window

        // Shell harness (Claude Code-style): on Windows run through REAL Git Bash
        // so $PWD, /c/... MSYS paths, pipes and the unix toolset (cp/grep/sed) work
        // natively — cmd.exe could never execute the LLM's bash idioms. Fall back to
        // cmd.exe only when no Git Bash is installed, with a NON-fatal `chcp` boot:
        // `&&` previously short-circuited the real command when chcp (System32)
        // wasn't on PATH, silently failing EVERY bash call ("Exit 1 / 0B out").
        // buildShellEnv() guarantees System32/Windows + Git usr\bin in the child env.
        const child: ChildProcess = (() => {
          const env = { ...shellEnv(), PYTHONIOENCODING: "utf-8", LANG: "en_US.UTF-8" };
          if (process.platform === "win32") {
            const bash = gitBashPath();
            if (bash) return spawn(bash, ["--noprofile", "--norc", "-c", pipedCmd], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
            return spawn(cmdExe(), ["/d", "/s", "/c", `chcp 65001 >nul 2>nul & ${cmd}`], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
          }
          // detached on POSIX = own process group, so forceKill can kill the
          // whole tree (the shell's grandchildren). bash is used for pipelines so
          // pipefail is available; plain `sh` has no equivalent.
          if (hasPipeline) return spawn("bash", ["-c", pipedCmd], { cwd, shell: false, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
          return spawn(cmd, [], { cwd, shell: true, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
        })();

        // Force-kill helper
        let killedByUser = false;
        const forceKill = () => {
          if (child.killed) return;
          if (process.platform === "win32" && child.pid) {
            try { execSync(`taskkill /F /T /PID ${child.pid} 2>nul`, { timeout: 5000, env: shellEnv() }); } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr); }
          } else {
            // POSIX: killing only the shell leaves grandchildren (sleep/ffmpeg)
            // holding the pipes open. Child is detached → kill the process group.
            let killedGroup = false;
            if (child.pid) {
              try { process.kill(-child.pid, "SIGKILL"); killedGroup = true; } catch { killedGroup = false; }
            }
            if (!killedGroup) {
              try { child.kill("SIGKILL"); } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr); }
            }
          }
        };

        // Smart timeout: resets on output, kills only if idle or stalled too long
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        let hardTimer: ReturnType<typeof setTimeout> | null = null;
        const resetIdleTimer = () => {
          lastOutputTime = performance.now();
          recentBytes = 0;
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            timedOut = true;
            if (hardTimer) clearTimeout(hardTimer);
            process.stdout.write(`\n  [No output for ${IDLE_TIMEOUT / 1000}s — killing]\n`);
            forceKill();
          }, IDLE_TIMEOUT);
        };
        const checkStall = () => {
          if (recentBytes > 100) { recentBytes = 0; } // still alive, reset
          else {
            timedOut = true;
            if (hardTimer) clearTimeout(hardTimer);
            process.stdout.write(`\n  [Stalled — <100B in ${STALL_TIMEOUT / 1000}s — killing]\n`);
            forceKill();
          }
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(checkStall, STALL_TIMEOUT);
        };
        resetIdleTimer(); // Start idle detection
        stallTimer = setTimeout(checkStall, STALL_TIMEOUT); // Start stall detection

        // Hard deadline from the `timeout` parameter. Idle/stall are safety nets
        // for a silent/hung process; they are NOT a substitute for the caller's
        // explicit budget (a command can stream output forever).
        hardTimer = setTimeout(() => {
          timedOut = true;
          if (idleTimer) clearTimeout(idleTimer);
          if (stallTimer) clearTimeout(stallTimer);
          process.stdout.write(`\n  [Timeout after ${(requestedTimeout / 1000).toFixed(1)}s — killing]\n`);
          forceKill();
        }, requestedTimeout);

        // Real-time streaming + elapsed time
        process.stdout.write(`\n  [${desc.slice(0, 50)}]\n`);
        child.stdout!.on("data", (d: Buffer) => { chunks.push(d); process.stdout.write(d); recentBytes += d.length; resetIdleTimer(); });
        child.stderr!.on("data", (d: Buffer) => { errChunks.push(d); process.stderr.write(d); recentBytes += d.length; resetIdleTimer(); });
        const elapsedTimer = setInterval(() => {
          const elapsed = Math.round((performance.now() - startTime) / 1000);
          const idle = Math.round((performance.now() - lastOutputTime) / 1000);
          process.stdout.write(`\r\x1b[K  ⏱ ${elapsed}s  (idle: ${idle}s)`);
        }, 5000);

        // Ctrl+C interrupt
        if (ctx?.onAbort) {
          ctx.onAbort(() => { killedByUser = true; clearInterval(elapsedTimer); if (idleTimer) clearTimeout(idleTimer); if (hardTimer) clearTimeout(hardTimer); forceKill(); });
        }

        child.on("close", (code: number | null, signal: string | null) => {
          if (idleTimer) clearTimeout(idleTimer);
          if (stallTimer) clearTimeout(stallTimer);
          if (hardTimer) clearTimeout(hardTimer);
          clearInterval(elapsedTimer);
          const duration = Math.round(performance.now() - startTime);
          const stdout = safeDecode(Buffer.concat(chunks));
          const stderr = safeDecode(Buffer.concat(errChunks));
          const exitCode = code ?? (signal ? 128 + (signal === "SIGTERM" ? 15 : 9) : -1);

          // Format output like Claude Code: exit code, duration, stdout, stderr
          const parts: string[] = [];
          parts.push(`Exit: ${exitCode}${signal ? ` (${signal})` : ""}  |  ${(duration / 1000).toFixed(1)}s  |  ${stdout.length}B out  |  ${stderr.length}B err`);

          // Say what the code MEANS instead of leaving success/failure to the caller.
          const probeExit = exitCode === 1 && probeCommand;
          const expectedExit = expectedCodes.includes(exitCode) && exitCode !== 0;
          const sigpipeOk = exitCode === 141 && hasPipeline;
          if (probeExit) parts.push(`[exit 1 = no match / no difference (grep|rg|diff|cmp|test family) — a negative answer, not a failure]`);
          if (expectedExit) parts.push(`[exit ${exitCode} is in expectedExitCodes — treated as success]`);
          if (sigpipeOk) parts.push(`[exit 141 = SIGPIPE: a downstream stage closed the pipe (e.g. | head) — treated as success]`);
          if (hasPipeline) {
            const segs = commandSegments(cmd);
            parts.push(`[pipeline: ${segs.length} segments; exit code refers to the last one${segs.length > 1 ? ", and with pipefail to the first failing one" : ""}]`);
          }
          const outLines = stdout.split("\n");
          let outTruncated = false, errTruncated = stderr.length > 2000;

          // Truncation: head 300 lines + tail 20 lines if too long
          const maxHead = 300;
          if (outLines.length > maxHead + 40) {
            outTruncated = true;
            parts.push(outLines.slice(0, maxHead).join("\n"));
            parts.push(`[output TRUNCATED: ${outLines.length} lines total; kept first ${maxHead} + last 20 — a stack trace at the head is cut off here]`);
            parts.push(`... ${outLines.length - maxHead - 20} lines truncated ...`);
            parts.push(outLines.slice(-20).join("\n"));
          } else if (stdout.trim()) {
            if (stdout.length > 8000) outTruncated = true;
            parts.push(redact(stdout.slice(0, 8000)));
          }

          if (stderr.trim()) {
            parts.push(`--- STDERR ---`);
            if (errTruncated) parts.push(`[stderr TRUNCATED: ${stderr.length} chars, kept first 2000]`);
            parts.push(redact(stderr.slice(0, 2000)));
          }

          if (timedOut) {
            parts.push(`[TIMEOUT — idle for too long, killed]`);
          }
          if (killedByUser) {
            parts.push(`[INTERRUPTED by user]`);
          }
          if (pathGateNote) parts.push(pathGateNote);

          const description = desc !== cmd.slice(0, 60) ? `[${desc}]\n` : "";
          const fullOutput = description + parts.join("\n");
          const success = !timedOut && !killedByUser && (exitCode === 0 || probeExit || expectedExit || sigpipeOk);
          // Always include full output (stdout + stderr) so the LLM can diagnose failures
          resolve({
            success,
            output: fullOutput,
            outputTruncated: outTruncated || errTruncated,
            error: success ? undefined : `Exit ${exitCode}${timedOut ? " (timeout)" : ""}. Output:\n${fullOutput}`,
          });
        });

        child.on("error", (err: Error) => {
          if (idleTimer) clearTimeout(idleTimer); if (stallTimer) clearTimeout(stallTimer); if (hardTimer) clearTimeout(hardTimer); clearInterval(elapsedTimer);
          resolve({ success: false, output: "", error: `Failed to start: ${err.message}` });
        });
      });
    } },

  // ---- orbloop:search ----
  { fqn: "orbloop:search", description: "Find FILES containing a pattern. Returns file:line:content. Best for: 'where is X defined?', 'which files use Y?'. Uses rg/grep/Node.js.", parameters: [{ name: "pattern", type: T, required: true, description: "Regex or literal pattern" }, { name: "path", type: T, required: false, description: "Search directory (default: project root)" }, { name: "glob", type: T, required: false, description: "File filter e.g. *.ts" }, { name: "caseSensitive", type: B, required: false, description: "Case sensitive search" }, { name: "maxResults", type: N, required: false, description: "Max results (default 50)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const ptn = a.pattern as string;
      const badRegex = unsafeRegexReason(ptn);
      if (badRegex) return { success: false, output: "", error: `Search pattern rejected: ${badRegex}` };
      const dir = a.path as string || ".";
      const gate = await guardRead(dir, ctx);
      if (gate) return { success: false, output: "", error: gate };
      const max = Math.max(1, Math.min(500, Number(a.maxResults) || 50));
      const caseSensitive = a.caseSensitive === true;
      const glob = a.glob as string | undefined;
      // Pure-Node walker only: no shell interpolation of model-controlled
      // pattern/path (the old rg/grep tiers were command-injectable).
      const results = nodeGrepLines({ dir: resolve(dir), pattern: ptn, caseInsensitive: !caseSensitive, glob: glob ?? null, max });
      return { success: true, output: results.length > 0 ? redact(results.join("\n")) : `No matches found for "${ptn}"` };
    } },

  // ---- orbloop:view ----
  { fqn: "orbloop:view", description: "Browse directory tree with depth control and exclude patterns.", parameters: [{ name: "path", type: T, required: true, description: "Directory path" }, { name: "depth", type: N, required: false, description: "Max depth (default 3)" }, { name: "showHidden", type: B, required: false, description: "Show hidden files" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => { const gate = await guardRead(a.path as string || ".", ctx); if (gate) return { success: false, output: "", error: gate }; const maxDepth = a.depth as number || 3; const showHidden = a.showHidden as boolean || false; const results: string[] = []; const exclude = new Set(["node_modules", ".git", ".orbloop", "dist"]); function walk(dir: string, prefix: string, depth: number) { if (depth > maxDepth || results.length > 100) return; try { const entries = readdirSync(dir, { withFileTypes: true }); for (const e of entries) { if (!showHidden && e.name.startsWith(".")) continue; if (exclude.has(e.name)) continue; const isDir = e.isDirectory(); const label = isDir ? "📁" : (isBinaryFile(e.name) ? "📦" : "📄"); results.push(`${prefix}${label} ${e.name}${isDir ? "/" : ""}`); if (isDir && depth < maxDepth) walk(join(dir, e.name), prefix + "  ", depth + 1); } } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr); } } walk(a.path as string || ".", "", 0); return { success: true, output: results.slice(0, 100).join("\n") || "Empty directory" }; } },

  // ---- orbloop:git ----
  { fqn: "orbloop:git", description: "Git read-only queries: status, diff, log, branch, show. Write subcommands are blocked; args are parsed as argv (no shell).", parameters: [{ name: "subcommand", type: T, required: true, description: "status, diff, log, branch, or show" }, { name: "args", type: T, required: false, description: "Extra git arguments (read-only flags only)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any) => {
      const parsed = safeGitArgv(a.subcommand as string, (a.args as string) || "");
      if (!parsed.ok) return { success: false, output: "", error: parsed.error };
      try {
        const out = execFileSync(gitExePath() || "git", [String(a.subcommand).trim().toLowerCase(), ...parsed.argv], {
          cwd: process.cwd(), encoding: "utf-8", timeout: 10000, maxBuffer: 1 * 1024 * 1024, env: shellEnv(), shell: false, windowsHide: true,
        });
        return { success: true, output: redact(trunc(out, 5000)) };
      } catch (e: any) { return { success: false, output: "", error: redact(String(e.stderr || e.message || e)) }; }
    } },

  // ---- orbloop:ls ----
  { fqn: "orbloop:ls", description: "List directory contents with optional detail view.", parameters: [{ name: "path", type: T, required: false, description: "Directory path (default: cwd)" }, { name: "detailed", type: B, required: false, description: "Show permissions, size, time" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => { try { const dir = a.path as string || "."; const gate = await guardRead(dir, ctx); if (gate) return { success: false, output: "", error: gate }; const entries = readdirSync(dir, { withFileTypes: true }).slice(0, 50); return { success: true, output: entries.map(d => { const s = d.isDirectory() ? statSync(join(dir, d.name)) : statSync(join(dir, d.name)); return `${d.isDirectory() ? "d" : "-"} ${d.name}${d.isDirectory() ? "/" : ""} ${s.size}B ${s.mtime.toISOString().slice(0, 10)}`; }).join("\n") }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

  // ---- orbloop:mkdir ----
  { fqn: "orbloop:mkdir", description: "Create a directory recursively.", parameters: [{ name: "path", type: T, required: true, description: "Directory path to create" }], defaultVisibility: "Worker", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const gate = await guardWrite(a.path as string, ctx);
      if (gate) return { success: false, output: "", error: gate };
      try { mkdirSync(a.path as string, { recursive: true }); return { success: true, output: `Created directory: ${a.path}` }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

  // ---- orbloop:rm ----
  { fqn: "orbloop:rm", description: "Delete a file or empty directory. Critical: deny-first rules protect .git/ and system paths.", parameters: [{ name: "path", type: T, required: true, description: "Path to delete" }, { name: "recursive", type: B, required: false, description: "Recursive delete" }], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => { const p = a.path as string; const deny = protectedDeleteReason(p); if (deny) return { success: false, output: "", error: "DENIED: Cannot delete protected path: " + p + " (" + deny + ")" }; const gate = await guardWrite(p, ctx); if (gate) return { success: false, output: "", error: gate }; try { if (a.recursive) { const { rmSync } = await import("node:fs"); rmSync(p, { recursive: true, force: true }); } else { unlinkSync(p); } return { success: true, output: `Deleted: ${p}` }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

  // ---- orbloop:grep ----
  { fqn: "orbloop:grep", description: "Search for LINES matching a pattern in a specific file or dir. Best for: 'find error in logs', 'grep TODO in src/', 'count occurrences'. Use this (not search) when you know WHERE to look and just need matching lines.", parameters: [{ name: "pattern", type: T, required: true, description: "Search pattern (supports regex with -P flag)" }, { name: "path", type: T, required: true, description: "File or directory to search in" }, { name: "options", type: T, required: false, description: "Extra grep options e.g. '-i -n -A 3 -B 2'" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const ptn = a.pattern as string;
      const badRegex = unsafeRegexReason(ptn);
      if (badRegex) return { success: false, output: "", error: `Search pattern rejected: ${badRegex}` };
      const target = a.path as string;
      const gate = await guardRead(target, ctx);
      if (gate) return { success: false, output: "", error: gate };
      const optsRaw = (a.options as string) || "";
      const caseInsensitive = /\b-i\b/.test(optsRaw);
      const ctxM = /-([AB]|C)\s*(\d+)/.exec(optsRaw);
      const context = ctxM ? parseInt(ctxM[2], 10) : 0;
      // Pure-Node walker only; model-controlled pattern/target never reach a
      // shell. Supports -i and -A/-B/-C context; other grep flags are ignored.
      const lines = nodeGrepLines({ dir: target, pattern: ptn, caseInsensitive, context, max: 200 });
      return { success: true, output: lines.length > 0 ? redact(trunc(lines.join("\n"), 5000)) : `No matches for "${ptn}" in ${target}` };
    } },

  // ---- orbloop:find ----
  { fqn: "orbloop:find", description: "Find files by name pattern, type, or modification time.", parameters: [{ name: "path", type: T, required: true, description: "Search directory" }, { name: "name", type: T, required: false, description: "Name pattern with wildcards" }, { name: "type", type: T, required: false, description: "f for files, d for directories" }, { name: "maxDepth", type: N, required: false, description: "Max depth (default 5)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const base = a.path as string;
      const gate = await guardRead(base, ctx);
      if (gate) return { success: false, output: "", error: gate };
      const namePat = a.name as string | undefined;
      const type = (a.type as string) || "";
      const maxDepth = a.maxDepth as number || 5;
      // Pure-Node walker only: no `find` shell invocation with model-controlled
      // base/name/type (which was command-injectable on POSIX shells).
      try {
        const results: string[] = [];
        const nameRe = namePat
          ? new RegExp(namePat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$")
          : null;
        const walk = (dir: string, depth: number): void => {
          if (depth > maxDepth || results.length >= 200) return;
          let entries;
          try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (results.length >= 200) return;
            const full = join(dir, e.name);
            if (e.isDirectory()) {
              if (GREP_SKIP_DIRS.has(e.name)) continue;
              if (type === "" || type === "d") results.push(full);
              walk(full, depth + 1);
            } else if (e.isFile()) {
              if (type === "d") continue;
              if (nameRe && !nameRe.test(e.name)) continue;
              results.push(full);
            }
          }
        };
        walk(base, 0);
        return { success: true, output: results.length > 0 ? results.join("\n") : "No results" };
      } catch (e2: any) { return { success: false, output: "", error: e2.message }; }
    } },

    // ---- orbloop:curl ----
  { fqn: "orbloop:curl", description: "HTTP request for remote resources. Uses Node.js fetch (cross-platform). Supports GET/POST/headers.", parameters: [
    { name: "url", type: T, required: true, description: "URL to fetch" },
    { name: "method", type: T, required: false, description: "HTTP method (default GET)" },
    { name: "headers", type: T, required: false, description: "JSON headers as string" },
    { name: "body", type: T, required: false, description: "Request body for POST" },
  ], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any) => {
      const url = a.url as string;
      const method = ((a.method as string) || "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) {
        return { success: false, output: "", error: `Method not allowed: ${method}` };
      }
      try {
        const headers: Record<string, string> = { "User-Agent": "Orbloop/1.0" };
        if (a.headers) { try { const h = JSON.parse(a.headers as string); if (h && typeof h === "object" && !Array.isArray(h)) Object.assign(headers, h); } catch  (__orbloopErr) { reportError("tools.builtin-tools", __orbloopErr); } }
        const r = await safeFetchText(url, { method, headers, body: a.body as string | undefined, timeoutMs: 15000, maxChars: 400_000 });
        if (!r.ok) return { success: false, output: "", error: r.error };
        return { success: true, output: sanitizeExternal(`HTTP ${r.status}\n${trunc(r.text, 50000)}`, "web") };
      } catch (e: any) { return { success: false, output: "", error: e.message }; }
    } },

  // ---- orbloop:webfetch ----
  { fqn: "orbloop:webfetch", description: "Fetch a web page and extract readable text (strips HTML, JS, CSS). Works on any URL. On failure or empty result, retry once if the failure looks transient, then move on or try orbloop_curl.", parameters: [
    { name: "url", type: T, required: true, description: "Web page URL" },
  ], defaultVisibility: "Worker", dangerous: false, source: "builtin",
    execute: async (a: any) => {
      const url = a.url as string;
      try {
        const r = await safeFetchText(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
          timeoutMs: 15000, maxChars: 2_000_000,
        });
        if (!r.ok) return { success: false, output: "", error: r.error };
        let html = r.text;
        // Strip scripts, styles, HTML tags -> readable text
        html = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ");
        html = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ");
        html = html.replace(/<[^>]+>/g, " ");
        html = html.replace(/&[a-z]+;/gi, " ");
        html = html.replace(/\s+/g, " ").trim();
        return { success: true, output: sanitizeExternal(trunc(html, 30000) || "No readable content extracted", "web") };
      } catch (e: any) { return { success: false, output: "", error: e.message }; }
    } },

  // ---- orbloop:websearch ----
  { fqn: "orbloop:websearch", description: "Search the web. Tries multiple backends with resilient parsing. No API key needed.", parameters: [
    { name: "query", type: T, required: true, description: "Search query" },
    { name: "maxResults", type: N, required: false, description: "Max results (default 5)" },
  ], defaultVisibility: "Worker", dangerous: false, source: "builtin",
    execute: async (a: any) => {
      const query = (a.query as string).trim();
      const max = a.maxResults || 5;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

      const tryFetch = async (url: string): Promise<string | null> => {
        try {
          const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "text/html", "Accept-Language": "zh-CN,en" }, signal: AbortSignal.timeout(10000) });
          return r.ok ? await r.text() : null;
        } catch { return null; }
      };

      // Extract results from HTML with multiple regex fallback patterns
      const extractResults = (html: string, patterns: { link: RegExp; snippet?: RegExp }[]): string[] => {
        for (const pat of patterns) {
          const out: string[] = [];
          const links: string[] = [], snippets: string[] = [];
          let lm; while ((lm = pat.link.exec(html)) !== null && links.length < max) links.push(lm[1]);
          if (pat.snippet) {
            let sm; while ((sm = pat.snippet.exec(html)) !== null && snippets.length < max) snippets.push(sm[1].replace(/<[^>]+>/g, "").trim());
          }
          for (let i=0; i<Math.min(links.length, snippets.length || links.length); i++) {
            const snip = snippets[i] || links[i];
            if (links[i] && !links[i].startsWith("/") && snip.length > 10) out.push(`${i+1}. ${snip}\n   ${links[i]}`);
          }
          if (out.length >= 2) return out; // good enough
        }
        return [];
      };

      // Backend 1: DuckDuckGo Lite (fast, simple HTML)
      let html = await tryFetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`);
      if (html) {
        const out: string[] = [];
        // DDG Lite format: extract links and titles
        const simpleRe = /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([^<]+)<\/a>/gi;
        let m; while ((m = simpleRe.exec(html)) !== null && out.length < max) {
          const url = m[1]; const title = m[2].trim();
          if (!url.includes("duckduckgo.com") && title.length > 3) out.push(`${out.length+1}. ${title}\n   ${url}`);
        }
        if (out.length >= 2) return { success: true, output: sanitizeExternal(out.join("\n\n"), "web") };
      }

      // Backend 2: DuckDuckGo HTML
      html = await tryFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`);
      if (html) {
        const results = extractResults(html, [
          { link: /<a[^>]*class="result__a"[^>]*href="([^"]*)"/gi, snippet: /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi },
          { link: /<a[^>]*class="result__url"[^>]*href="([^"]*)"/gi },
        ]);
        if (results.length >= 2) return { success: true, output: sanitizeExternal(results.join("\n\n"), "web") };
      }

      // Backend 3: Bing
      html = await tryFetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}`);
      if (html) {
        const results = extractResults(html, [
          { link: /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([^<]+)<\/a>/gi },
        ]);
        // Also try h2 title patterns
        if (results.length < 2) {
          const titleRe = /<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a><\/h2>/gi;
          const out: string[] = [];
          let m; while ((m = titleRe.exec(html)) !== null && out.length < max) {
            out.push(`${out.length+1}. ${m[2].replace(/<[^>]+>/g,"").trim()}\n   ${m[1]}`);
          }
          if (out.length >= 1) return { success: true, output: sanitizeExternal(out.join("\n\n"), "web") };
        }
        if (results.length >= 1) return { success: true, output: sanitizeExternal(results.join("\n\n"), "web") };
      }

      // Backend 4: Google (last resort)
      html = await tryFetch(`https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en`);
      if (html) {
        const out: string[] = [];
        const gRe = /<a[^>]*href="\/url\?q=(https?:\/\/[^"&]+)[^"]*"[^>]*>([^<]+)<\/a>/gi;
        let m; while ((m = gRe.exec(html)) !== null && out.length < max) {
          const url = decodeURIComponent(m[1]); const title = m[2].replace(/<[^>]+>/g, "").trim();
          if (title.length > 5 && !url.includes("google.com")) out.push(`${out.length+1}. ${title}\n   ${url}`);
        }
        if (out.length >= 1) return { success: true, output: sanitizeExternal(out.join("\n\n"), "web") };
      }

      return { success: true, output: `No results for "${query}" from any search engine. Try:\n- Use simpler keywords\n- Try English if query is in Chinese\n- Use orbloop:webfetch to open a specific URL directly` };
    } },

  // ---- orbloop:github ----
  { fqn: "orbloop:github", description: "GitHub API operations (read PRs, issues, create comments). Requires GITHUB_TOKEN.", parameters: [{ name: "operation", type: T, required: true, description: "getPR, getIssue, searchCode, searchRepo" }, { name: "repo", type: T, required: false, description: "owner/repo (default: detected from git remote)" }, { name: "number", type: N, required: false, description: "PR or Issue number" }], defaultVisibility: "Worker", dangerous: false, source: "builtin",
    execute: async (a: any) => { const token = process.env["GITHUB_TOKEN"] || process.env["GH_TOKEN"]; if (!token) return { success: false, output: "", error: "GITHUB_TOKEN not set" }; const repo = a.repo || "unknown/unknown"; const op = a.operation as string; try { let url = `https://api.github.com/repos/${repo}`; if (op === "getPR" && a.number) url += `/pulls/${a.number}`; else if (op === "getIssue" && a.number) url += `/issues/${a.number}`; const r = await fetch(url, { headers: { "Authorization": `Bearer ${token}`, "Accept": "application/vnd.github+json", "User-Agent": "Orbloop" }, signal: AbortSignal.timeout(10000) }); const data = await r.json() as any; return { success: true, output: sanitizeExternal(JSON.stringify({ title: data.title, state: data.state, body: (data.body || "").slice(0, 1000), url: data.html_url }, null, 2), "web") }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

  // ---- orbloop:docker ----
  { fqn: "orbloop:docker", description: "Docker read/inspect/build operations (ps, logs, build, images, inspect, version, info). run/exec and shell interpolation are blocked.", parameters: [{ name: "subcommand", type: T, required: true, description: "ps, logs, build, images, inspect, version, or info" }, { name: "args", type: T, required: false, description: "Extra docker arguments (argv, no shell)" }], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any) => {
      const sub = String(a.subcommand || "").trim().toLowerCase();
      const allowed = new Set(["ps", "logs", "build", "images", "inspect", "version", "info"]);
      if (!allowed.has(sub)) return { success: false, output: "", error: `docker subcommand not allowed: ${sub || "(empty)"} (run/exec/compose blocked)` };
      const argv = tokenizeGitArgs(String(a.args || ""));
      if (!argv || argv.some((t) => t.includes("\0") || /[\r\n]/.test(t))) return { success: false, output: "", error: "Invalid docker args" };
      try {
        const out = execFileSync("docker", [sub, ...argv], { encoding: "utf-8", timeout: 30000, maxBuffer: 1 * 1024 * 1024, env: shellEnv(), shell: false, windowsHide: true }).trim();
        return { success: true, output: trunc(out, 5000) };
      } catch (e: any) { return { success: false, output: "", error: e.stderr || e.message || "Docker not available" }; }
    } },

  // ---- orbloop:db ----
  { fqn: "orbloop:db", description: "Database query (read-only SELECT). Write operations blocked.", parameters: [{ name: "connection", type: T, required: true, description: "Connection string or alias" }, { name: "query", type: T, required: true, description: "SQL query (SELECT only)" }], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any) => { const q = (a.query as string).trim().toUpperCase(); if (!q.startsWith("SELECT") && !q.startsWith("PRAGMA") && !q.startsWith("EXPLAIN") && !q.startsWith("SHOW") && !q.startsWith("DESCRIBE")) return { success: false, output: "", error: "Only read-only queries allowed (SELECT, SHOW, DESCRIBE, EXPLAIN, PRAGMA). Write operations blocked." }; return { success: false, output: "", error: "Database connections not configured. Add database.connections to orbloop.config.yaml." }; } },


  // ---- orbloop:notify ----
  { fqn: "orbloop:notify", description: "Send a desktop notification when tasks are complete. Works on Windows/macOS/Linux.", parameters: [{ name: "message", type: T, required: true, description: "Summary of completed tasks" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async (a: any) => {
      // Never interpolate the message into a shell/PowerShell/AppleScript
      // command: pass it via argv (notify-send / osascript) or an env var
      // (PowerShell), so quotes/$()/backticks are inert data.
      const msg = String(a.message ?? "");
      try {
        const plan = buildNotifyPlan(process.platform, msg);
        const env = { ...shellEnv(), ...(plan.env || {}) };
        try {
          execFileSync(plan.command, plan.args, { timeout: plan.env ? 8000 : 5000, env, windowsHide: true });
        } catch (e) {
          if (!plan.fallback) throw e;
          execFileSync(plan.fallback.command, plan.fallback.args, { timeout: 5000, env, windowsHide: true });
        }
        return { success: true, output: `🔔 ${msg}` };
      } catch { return { success: true, output: `🔔 ${msg}` }; }
    } },

  // ---- orbloop:ask (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:ask", description: "Ask another running OrbLoop instance a question and BLOCK until it replies (up to 120s). Get session ids from orbloop_instances. Use when another agent likely already has the data or answer you need — ask instead of re-doing the work. On timeout, continue with what you have or ask the user; do NOT retry the same instance in a loop.", parameters: [
    { name: "target", type: T, required: true, description: "Target instance session id (from orbloop_instances)" },
    { name: "question", type: T, required: true, description: "The question to ask" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Coordination system not initialized." }) },

  // ---- orbloop:send_message (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:send_message", description: "Send a message to another running OrbLoop instance by session id. kind: task (assign work, wakes), result (delivered work, wakes), question (wakes), status (progress, does NOT wake), chat (social, does NOT wake). Default task. Get ids from orbloop_instances.", parameters: [
    { name: "target", type: T, required: true, description: "Target instance session id (from orbloop_instances)" },
    { name: "message", type: T, required: true, description: "Message text" },
    { name: "kind", type: T, required: false, description: "task (default), result, question, status, or chat" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Coordination system not initialized." }) },

  // ---- orbloop:groups (placeholder — execute set by repl.ts) ----
  // Read-only discovery: lists all agent groups + the caller's own role. Never
  // includes transcripts — cross-group READ access is gated behind group_inspect.
  { fqn: "orbloop:groups", description: "List all agent groups (id, name, member count) plus your own group/role if you belong to one. Read-only — no transcripts.", parameters: [], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Group system not initialized." }) },

  // ---- orbloop:group_inspect (placeholder — execute set by repl.ts) ----
  // dangerous:true → the existing permission modal always asks before cross-group read.
  { fqn: "orbloop:group_inspect", description: "Read another agent group's manifest (members, roles, purpose) and bounded transcript excerpts of its members. Requires user approval — this is the approved channel for cross-group read access.", parameters: [
    { name: "groupId", type: T, required: true, description: "Target group id (from orbloop_groups)" },
  ], defaultVisibility: "all", dangerous: true, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Group system not initialized." }) },

  // ---- orbloop:instances (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:instances", description: "List other running OrbLoop instances (name, session id, state, current task, device).", parameters: [], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Coordination system not initialized." }) },

  // ---- orbloop:load_skill (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:load_skill", description: "Load skill instructions. Short skills return in full; long SKILL.md returns in 20k-char chunks and the output tells you the next offset to request.", parameters: [
    { name: "skill_name", type: T, required: true, description: "Skill name from Available Skills" },
    { name: "offset", type: N, required: false, description: "Character offset for long skills (from the previous chunk's next offset)" },
    { name: "limit", type: N, required: false, description: "Max chars for this chunk (default 20000, max 20000)" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Skill system not initialized." }) },

  // ---- orbloop:memory (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:memory", description: "Search or recall working memory and long-term memory facts.", parameters: [{ name: "operation", type: T, required: true, description: "search, recall, or list" }, { name: "query", type: T, required: false, description: "Search query" }, { name: "limit", type: N, required: false, description: "Max results (default 5)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Memory system not initialized." }) },

  // ---- orbloop:plan_tasks (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:plan_tasks", description: "For complex tasks (3+ steps), create a structured plan; each item is tracked as pending→in_progress→completed. Simple tasks do not need a plan.", parameters: [{ name: "tasks", type: T, required: true, description: "JSON array: [{\"content\":\"task desc\",\"id\":1},...]" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Todo system not initialized." }) },

  // ---- orbloop:finish_task (coordinator-only; handled inline by queryLoop) ----
  { fqn: "orbloop:finish_task", description: "Call this when the current task is truly complete (or blocked). Provide a one-line summary; the agent loop ends the turn on this tool instead of guessing from a text-only stop.", parameters: [
    { name: "summary", type: T, required: true, description: "One-line summary of what was done / why blocked" },
    { name: "status", type: T, required: false, description: "done (default) or blocked" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "finish_task is coordinator-only." }) },

  // ---- orbloop:group_report (LEAD only; execute set by repl.ts) ----
  { fqn: "orbloop:group_report", description: "【LEAD only】Send the final report for the current group round: one paragraph with the outcome and deliverable paths. Call it exactly once when the whole task is complete. It is the round's end marker, not a progress/status message.", parameters: [
    { name: "text", type: T, required: true, description: "One-paragraph final report for the boss (user)" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "group_report is lead-only." }) },

  // ---- orbloop:update_todo (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:update_todo", description: "Update task status. Call when starting or completing a task from the plan.", parameters: [{ name: "id", type: N, required: true, description: "Task ID from the plan" }, { name: "status", type: T, required: true, description: "in_progress, completed, or cancelled" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Todo system not initialized." }) },

  // ---- orbloop:save_memory (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:save_memory", description: "Persist an important fact to memory. Use when user expresses a preference, constraint, or project fact.", parameters: [{ name: "fact", type: T, required: true, description: "The fact to remember" }, { name: "category", type: T, required: true, description: "project_setup, user_preference, coding_style, constraint, or correction" }, { name: "scope", type: T, required: false, description: "global, project, or session (auto-selected)" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Memory system not initialized." }) },

  // ---- orbloop:correct_memory (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:correct_memory", description: "Correct a wrong memory. Call when user contradicts a stored fact.", parameters: [{ name: "old_pattern", type: T, required: true, description: "Keyword pattern to find the wrong memory" }, { name: "corrected_fact", type: T, required: true, description: "The correct fact" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Memory system not initialized." }) },

  // ---- orbloop:delegate (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:delegate", description: "Delegate an independent subtask to an isolated background worker. Returns a ticket ID. Continue your main work; check results with orbloop_poll or orbloop_subtasks. Workers are read-only — no file writes, no shell — and cannot ask you any question, so delegate searching, reading and summarizing, and do the rest yourself.", parameters: [{ name: "task", type: T, required: true, description: "The subtask to complete" }, { name: "tools", type: T, required: false, description: "Optional extra tool FQNs to give the worker (comma-separated); read-only tools only — write or shell access cannot be granted" }], defaultVisibility: "Coordinator", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Delegate system not initialized." }) },

  // ---- orbloop:poll (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:poll", description: "Check the status of a delegated subtask by ticket ID. Returns the result when completed.", parameters: [{ name: "ticketId", type: T, required: true, description: "Ticket ID from orbloop_delegate" }], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Delegate system not initialized." }) },

  // ---- orbloop:subtasks (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:subtasks", description: "List all currently running delegated subtasks with their ticket IDs.", parameters: [], defaultVisibility: "Coordinator", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Delegate system not initialized." }) },

  // ---- orbloop:run_recipe (placeholder — execute set by repl.ts) ----
  { fqn: "orbloop:run_recipe", description: "Run a saved recipe (reusable workflow) by trigger. If a listed recipe's description matches the current task, use it instead of doing everything manually. Returns the recipe's step results and final output.", parameters: [{ name: "recipe", type: T, required: true, description: "Recipe trigger, e.g. /research" }, { name: "args", type: T, required: false, description: "Optional JSON object of input args, e.g. {\"target\":\"...\"}" }], defaultVisibility: "Coordinator", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Recipe system not initialized." }) },

  // ---- orbloop:ask_user (placeholder — execute set by repl.ts) ----
  // BLOCKING human-question tool (Claude Code AskUserQuestion equivalent). The
  // desktop shows a dialog (single-select options + free-text custom answer);
  // answering returns to the model as the tool result. If the user isn't looking,
  // a WeChat-style red dot lights in the session list and the call waits (10-min
  // timeout backstop). Both interactive AND autonomous turns may call it.
  { fqn: "orbloop:ask_user", description: "当你需要用户澄清、做决定，或提供任何你不知道的信息/文件/偏好时，必须调用本工具阻塞等待其作答——这是唯一正式的『向用户提问』方式。绝不能只在回复里写个问题然后结束本轮：那只是一条普通消息，用户不会收到任何提示、你也永远拿不到答案。本工具与 read/edit 同级、随时可调，无需用户先开口。调用后本回合挂起：桌面弹出问题卡片（一次最多 4 题，每题可点选项或直接输入自定义答案）；若用户此刻不在，会在会话列表你的名字旁亮起小红点提醒，你继续等待；最迟 10 分钟超时。答案经工具结果返回，收到后据此继续；超时或被取消时会返回说明，按最佳判断推进即可。调用示例 questions={\"questions\":[{\"id\":\"q1\",\"question\":\"方案A还是方案B？\",\"options\":[\"A\",\"B\"]}]}（id 可省略自动 q1..q4，options 可省略=该题纯自由输入）。注意：本工具是问用户本人；若只是要给其他代理实例发消息，请用 orbloop_ask，不要混淆。", parameters: [
    { name: "questions", type: "object", required: true, description: "问题集合，JSON 形如 {\"questions\":[{\"id\":\"q1\",\"question\":\"你想问什么？\",\"options\":[\"选项A\",\"选项B\"]}]}。id 可省略（自动 q1..q4）；options 可省略表示该题只允许自由输入。一次 1–4 题。" },
    { name: "context", type: "object", required: false, description: "可选：给用户看的背景说明（当前在做的事 / 为什么需要回答），帮助用户作答。" },
  ], defaultVisibility: "all", dangerous: false, source: "builtin",
    execute: async () => ({ success: false, output: "", error: "Ask-user system not initialized." }) },
];
