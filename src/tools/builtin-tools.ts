import { reportError } from "../util/error-report.js";
import { redactSecrets as redact } from "../security/redact.js";
import { scrubProxyEnv } from "../security/proxy-env.js";

// =============================================================================
// OrbLoop Built-in Tools — Claude Code-compatible toolset (~20 tools)
// Each tool has: fqn, description, parameters, risk, permissions, result budget
// =============================================================================

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { execSync, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { buildShellEnv, cmdExe, gitBashPath, gitExePath } from "./shell-harness.js";
import {
  analyzeCommand,
  detectCrashSignature,
  interpretExit,
  isRuntimeHead,
  parseExitCodeList,
} from "./exit-semantics.js";
import { formatBashPathGap, judgeBashCommand } from "./bash-path-gate.js";
import { htmlToReadableText } from "./readable-text.js";
import { releaseProgressLine } from "../tui/progress-line.js";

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
import { join, resolve, extname } from "node:path";
import {
  judgeReadPath,
  judgeWritePath,
  isInsideWorkspace,
  isSecretReadAllowed,
  getSelectedWorkspace,
  getWorkspaceRoot,
  deleteVerdict,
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

// ---- search-result plumbing ----

/** Hosts that only ever serve search-page chrome: the ICP/备案 footers and the
 *  Microsoft click-through redirector that a SERP appends to every page. */
const SEARCH_CHROME_HOSTS = new Set([
  "go.microsoft.com",
  "beian.miit.gov.cn",
  "dxzhgl.miit.gov.cn",
  "beian.mps.gov.cn",
]);

/** Static-asset hosts (fonts/icons): a link here is never a result. */
const ASSET_HOST_SUFFIXES = [".gstatic.com"];

/**
 * A search engine's OWN entry points and redirect hops. The host AND the path
 * both have to match, because the domain alone says nothing: `www.google.com/
 * search?q=…` is the SERP itself, while `cloud.google.com/run/docs` and
 * `developers.google.com/…` are pages people search FOR. Filtering by domain
 * alone silently turned "Google Cloud docs" searches into "No results".
 */
const ENGINE_ENTRY_POINTS: ReadonlyArray<{ host: RegExp; path: RegExp }> = [
  { host: /^(?:www\.|cn\.|m\.)?bing\.com$/i, path: /^\/(?:search|ck\/a|images\/search|videos\/search)\b/i },
  { host: /^(?:www\.)?google\.[a-z]{2,4}(?:\.[a-z]{2,4})?$/i, path: /^\/(?:search|url|interstitial|preferences)\b/i },
  { host: /^(?:html\.|lite\.)?duckduckgo\.com$/i, path: /^\/(?:html|l)\b|^\/\?q=/i },
];

/**
 * True for a SERP's self-references and site chrome (registry footers, engine
 * search/redirect hops, static assets), false for anything that is actually a
 * result. Relative/tracking hrefs are not results either.
 */
export function isSearchChromeUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return true; }
  // Only http(s) can be a result; `javascript:void(0)` and friends parse fine.
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase();
  if (SEARCH_CHROME_HOSTS.has(host)) return true;
  if (ASSET_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
  return ENGINE_ENTRY_POINTS.some((entry) => entry.host.test(host) && entry.path.test(pathAndQuery));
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
  // The filter above reads variable NAMES, so a proxy credential — which lives
  // in the VALUE (`HTTPS_PROXY=http://user:pass@host:port`) — went through. Drop
  // only the userinfo; the child keeps the proxy address (see
  // security/proxy-env.ts, including the 407 trade-off).
  return scrubProxyEnv(env);
}

/**
 * bash for POSIX pipelines only: `set -o pipefail` has no `sh` equivalent (and
 * `/bin/sh` is dash on Debian/Ubuntu, where `set -o pipefail` is a hard error).
 * Null when bash is not installed — the caller keeps `sh -c` and the pipeline
 * status stays "last segment", with crash-signature detection as the backstop.
 */
function posixBashPath(): string | null {
  for (const p of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"]) {
    if (existsSync(p)) return p;
  }
  return null;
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
 *  The DECISION comes from judgeWritePath() in security/paths.ts — the same pure
 *  judgment bash calls without a prompt; only the approval channel is added here.
 *  Exported so tests2/environment-context.test.ts can cross-check the injected
 *  environment block against the guard that actually runs. */
export async function guardWrite(path: string, ctx?: any): Promise<string | null> {
  const verdict = judgeWritePath(path);
  if (verdict.kind === "allow") return null;
  if (verdict.kind === "deny") return verdict.reason;
  // Outside the selected workspace — coordinator prompts the user; workers have
  // no hook → hard deny.
  if (ctx?.onWriteOutsideWorkspace && await ctx.onWriteOutsideWorkspace(path)) return null;
  return verdict.reason;
}

/** Returns a deny message, or null if the read is allowed (permission-gated via ctx).
 *  Reads use the PROJECT ROOT as the read set; outside it a coordinator prompts,
 *  while a worker (no hook) is hard-denied and never receives content. Decision
 *  shared with bash via judgeReadPath().
 *  Exported so tests2/environment-context.test.ts can cross-check the injected
 *  environment block against the guard that actually runs. */
export async function guardRead(path: string, ctx?: any): Promise<string | null> {
  const verdict = judgeReadPath(path);
  if (verdict.kind === "allow") return null;
  if (verdict.kind === "deny") return verdict.reason;
  if (ctx?.onReadOutsideWorkspace && await ctx.onReadOutsideWorkspace(path)) return null;
  return verdict.reason;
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
The timeout is a hard deadline; idle/stall detection are additional safety nets.

PATH RULES: literal write/delete targets named in the command are checked with the
same rules the file tools use. Refused: system paths, .git/.orbloop/.claude/.env*,
~/.ssh, out-of-workspace targets, and \`rm -rf node_modules\` / deleting the workspace
root (use the rm tool for those — it asks for one separate confirmation). Ordinary
subdirectories (dist/, build/, tmp/) are still yours to delete. A \`find\` delete is
judged on what it acts on: its start directory, or — only when the expression's
LAST \`-maxdepth\` is 1 and the expression is a plain conjunction —
\`<start>/<pattern>\`, so \`find .
-maxdepth 1 -name '.env*' -delete\` is refused like \`rm -f ./.env*\`. A delete
WILDCARD that can reach a \`.env.\`-prefixed name needs one separate confirmation
instead: \`find . -maxdepth 1 -name '*.tmp' -delete\` (and \`'*.bak'\`, \`'*.old'\`) can
delete \`.env.tmp\` because \`find -name\` matches dot-files, and
so do \`Remove-Item -Force *.bak\` / \`cmd /c del /s *.bak\`. Bash's \`*\` does NOT
match a leading dot, so \`rm -f *.tmp\` stays allowed, and so do patterns that
cannot reach \`.env.\` (\`find . -maxdepth 1 -name 'report-*' -delete\`). That is the
deliberate cost: a routine cleanup such as \`find . -maxdepth 1 -name '*.tmp' -delete\`
no longer goes through in one step — narrow the pattern, name the files, or use
\`rm -f *.tmp\`. \`-name '*'\`
is a release-all pattern, not a narrowed cleanup: it is judged at the workspace
root and refused. \`-name\`
matches a basename at ANY depth, so \`find . -name '*.tmp' -delete\` (no
\`-maxdepth 1\`) is judged at the workspace root and refused; negation (\`! -name\`),
\`-o\`/\`-prune\`, \`-path\`/\`-regex\`-style predicates and arguments of an \`-exec\`
clause are not read as the pattern either. Only the paths the
command NAMES count: variables, \`$( )\` and globs are never refused for their
paths — they get one "not checked" line. \`xargs\` is read by its INNER command:
the literal operands written after a delete verb go through the same delete rules
as \`rm\`'s (\`xargs rm -f .env\` is refused, \`xargs -0 rm -f '*.key'\` is judged like
\`rm -f '*.key'\`, \`xargs rm -rf node_modules\` needs the rm tool, with or without
\`-n\`/\`-I\`/\`-P\`/\`-a\`), while the targets that only arrive on stdin/pipe
(\`find … | xargs rm -f\`) are the ones that get the "not checked" line. Scripts are never parsed: \`npm run clean\`,
\`sh script.sh\`, \`bash script.sh\` or \`make clean\` deletes whatever the script says
and gets no line at all. Inline code is the same blind spot, put on the record:
\`node -e "…rmSync('.git')"\` and \`python -c "shutil.rmtree('node_modules')"\` get
exactly ONE inline-code "not checked" line, no path inside the code is judged or
refused, and the write intent is recorded as \`opaque\` (post-run mtime attribution,
never a verdict). This is a guard, not a sandbox.

OVERWRITE: a write this gate allows keeps no copy of what was there. \`> file\`
(\`>>\` is a write target too, but it appends), \`truncate -s 0 file\`, \`| tee file\`,
\`cp /dev/null file\` and \`dd of=file\` are write targets named on the command line and
judged by the write rules (guarded names, system paths, out-of-workspace targets
refused as usual); of these only \`sed -i\` adds a gap line (its \`w\` command writes
files the command line never names), the other five add none. The before/after
snapshot is a VISIBILITY record either way: path / size / mtime / birthtime plus the
change list, never file content, so an overwritten file cannot be restored from it.

NOT REFUSED ON PURPOSE: a non-recursive delete whose target is computed at run time
(\`rm "$FILE"\`, \`Remove-Item $env:TEMP\\foo\`) still runs with its
\`[delete-gate: … not verified]\` first line, and \`find -exec rm {} +\` still runs
with its "not checked" line. So does \`xargs\` when the delete verb names no operand
on the command line: \`find . -name '*.key' | xargs rm -f\` has nothing but stdin's
words, and its gap line says exactly that. bash has no second confirmation channel, so
a refusal would leave these commands no executable exit (the exits this gate offers
are per command, e.g. \`git clean -fdxn\` first), and the recursive shapes that are
the real risk — \`rm -rf $DIR\`, \`xargs rm -rf\`, \`rm -rf $(pwd)/dist\` — are already
classified dangerous before this gate runs.

GIT: read by SUBCOMMAND, not by program name. Discarding uncommitted work is
REPORTED, never refused — \`git restore <path>\` (unless only \`--staged\`/\`-S\`),
\`git checkout <path>\` or \`-f\`, \`git switch -f/--force/--discard-changes\` and
\`git reset --hard\` (global options included: \`git -C . reset --hard\`,
\`git --no-pager reset --hard\`) each get one line saying the uncommitted changes will
be discarded. The before/after snapshot is VISIBILITY, a file-change record: it keeps
stat + the file list, not content, so it cannot restore a file. \`git rm\` without
\`--cached\` goes to the same delete rules as \`rm\` — its pathspecs are read with the
same wildcard prefix and guarded-name logic, so \`git rm -r ./*\`, \`git rm -r '*'\`
and \`git rm -r '*.ts'\` are judged at the workspace root and refused (a git pathspec
wildcard also crosses directories), while a specific path is allowed.
\`git rm --pathspec-from-file\` names no target on the command line and is reported
as an unverified delete. \`git rm --cached\`,
\`git restore --staged\`, \`git reset --mixed\`/\`--soft\`, a plain \`git switch\` and
\`git status\` get no line.`,
    parameters: [
      { name: "command", type: T, required: true, description: "Shell command or pipeline to execute" },
      { name: "cwd", type: T, required: false, description: "Working directory (default: project root)" },
      { name: "timeout", type: N, required: false, description: "Max runtime in ms (default 120s). The command is killed when this expires; 60s of silence also kills it." },
      { name: "expectedExitCodes", type: T, required: false, description: "Exit codes you expected, e.g. \"1\". ANNOTATION ONLY: echoed next to the status, never turns a failure into success. grep/rg/diff/cmp/test exit 1 is already reported as a negative answer." },
      { name: "description", type: T, required: false, description: "Brief description of what this command does (shown in UI)" },
    ], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const cmd = a.command as string;
      const desc = (a.description as string) || cmd.slice(0, 60);
      // One shape for every decision below (see exit-semantics.ts): which
      // statement owns the status, whether it is a `|` pipeline, and whether it
      // is a probe whose exit 1 is a negative answer rather than a failure.
      const shape = analyzeCommand(cmd);
      const declaredExpectedCodes = parseExitCodeList(a.expectedExitCodes);
      if (!bashEnabled) return { success: false, output: "", error: "BLOCKED: bash is disabled by config (virtualization.bash.enabled=false)" };
      const cwd = (a.cwd as string) || getSelectedWorkspace() || getWorkspaceRoot();
      // `;`-chains are NOT pipelines: only a real `|` statement gets pipefail.
      const script = shape.isPipeline ? `set -o pipefail\n${cmd}` : cmd;

      // Safety: classify via BashSandbox (rules merged with config permissions.dangerousCommands)
      if (bashClassifier) {
        const cls = bashClassifier(cmd, cwd);
        if (cls?.class === "dangerous") {
          return { success: false, output: "", error: `BLOCKED by sandbox: ${cls.reason || "dangerous command pattern"}` };
        }
      }

      // Path gate (issue #36): read/write/edit judge their targets with the read
      // and write guards; a shell command names its targets in the command line,
      // so the literal ones are judged the same way. It uses the guards' pure
      // DECISION only — guardWrite would ask "may I write outside the workspace?"
      // right after this tool's own approval prompt, and the answer would arrive
      // as a denial anyway. Out-of-workspace targets the command NAMES are refused
      // here instead; whatever it computes at run time only gets the gap line.
      const pathGate = judgeBashCommand(cmd, cwd);
      const pathGap = pathGate.gaps.length > 0 ? formatBashPathGap(pathGate.gaps) : "";
      // A delete the gate could not verify goes on the FIRST line (#112): at the
      // end of a long output it reads as ordinary chatter, not as "unverified".
      const deleteGate = pathGate.deleteGate ?? "";
      if (pathGate.deny) {
        return { success: false, output: "", error: [deleteGate, pathGate.deny, pathGap].filter(Boolean).join("\n") };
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
        let pipefailApplied = false; // set when the child shell really got `set -o pipefail`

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
            // cmd.exe has no pipefail; when it is the only shell the pipeline
            // status stays "last segment" and crash signatures are the backstop.
            const bash = gitBashPath();
            if (bash) {
              pipefailApplied = shape.isPipeline;
              return spawn(bash, ["--noprofile", "--norc", "-c", script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
            }
            return spawn(cmdExe(), ["/d", "/s", "/c", `chcp 65001 >nul 2>nul & ${cmd}`], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
          }
          // A pipeline needs bash (dash has no `pipefail`); plain commands keep
          // the original sh path. detached on POSIX = own process group, so
          // forceKill can kill the whole tree (the shell's grandchildren).
          if (shape.isPipeline) {
            const bash = posixBashPath();
            if (bash) {
              pipefailApplied = true;
              return spawn(bash, ["--noprofile", "--norc", "-c", script], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
            }
          }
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

        // This tool writes to the terminal itself (live stdout/stderr, the ⏱
        // line, the idle/stall notices) while the batch spinner is running.
        // Hand it the line: one erase now, then everything below prints from a
        // clean column 0 instead of being repainted over by the next frame.
        releaseProgressLine();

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

          // What the status MEANS — decided in exactly one place (exit-semantics.ts),
          // and annotated so the reader never has to guess why this is (not) a success.
          const verdict = interpretExit(shape, exitCode);
          const crash = isRuntimeHead(shape) ? detectCrashSignature(`${stdout}\n${stderr}`) : null;
          if (shape.isPipeline) {
            parts.push(pipefailApplied
              ? `[pipeline: ${shape.segments.length} segments joined by '|', pipefail is on — the status is the first failing segment's, not just the last one's]`
              : `[pipeline: ${shape.segments.length} segments joined by '|'; this shell has no pipefail, so the status is the last segment's]`);
          } else if (shape.statementCount > 1) {
            parts.push(`[${shape.statementCount} statements separated by ;/&&/|| — not a pipeline; the status belongs to the last statement only]`);
          }
          if (verdict.kind === "probe-negative") {
            parts.push(`[exit 1 = no match / no difference (grep|rg|diff|cmp|test family) — a negative ANSWER, not a failure]`);
          }
          if (verdict.kind === "sigpipe") {
            parts.push(`[exit 141 = SIGPIPE: a downstream stage closed the pipe (e.g. | head) — benign for a pipeline]`);
          }
          if (declaredExpectedCodes.includes(exitCode)) {
            parts.push(`[expectedExitCodes declared ${exitCode}: annotation only — it does NOT change success]`);
          }
          if (crash) {
            parts.push(`[CRASH SIGNATURE: ${crash} — result downgraded even though the exit code is ${exitCode}]`);
          }

          // Truncation: head 300 lines + tail 20 lines if too long
          const stdoutLines = stdout.split("\n");
          const maxHead = 300;
          if (stdoutLines.length > maxHead + 40) {
            parts.push(stdoutLines.slice(0, maxHead).join("\n"));
            parts.push(`... ${stdoutLines.length - maxHead - 20} lines truncated (kept first ${maxHead} + last 20; a stack trace at the head of stdout may be cut) ...`);
            parts.push(stdoutLines.slice(-20).join("\n"));
          } else if (stdout.trim()) {
            parts.push(redact(stdout.slice(0, 8000)));
          }

          if (stderr.trim()) {
            parts.push(`--- STDERR ---`);
            parts.push(redact(stderr.slice(0, 2000)));
          }

          if (timedOut) {
            parts.push(`[TIMEOUT — idle for too long, killed]`);
          }
          if (killedByUser) {
            parts.push(`[INTERRUPTED by user]`);
          }
          // One line, only when part of this command was invisible to the path
          // gate. A silently partial gate would read as full coverage.
          if (pathGap) parts.push(pathGap);

          const description = desc !== cmd.slice(0, 60) ? `[${desc}]\n` : "";
          const body = description + parts.join("\n");
          const fullOutput = deleteGate ? `${deleteGate}\n${body}` : body;
          const success = !timedOut && !killedByUser && verdict.kind !== "failure" && !crash;
          // Always include full output (stdout + stderr) so the LLM can diagnose failures
          resolve({
            success,
            output: fullOutput,
            error: success
              ? undefined
              : `Exit ${exitCode}${timedOut ? " (timeout)" : ""}${crash ? ` (crash detected: ${crash})` : ""}. Output:\n${fullOutput}`,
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
  { fqn: "orbloop:rm", description: "Delete a file or empty directory. Uses the same delete list as bash: .git/.orbloop/.claude/.env*, ~/.ssh and system paths are always refused; node_modules and the workspace root need one separate confirmation before they are deleted.", parameters: [{ name: "path", type: T, required: true, description: "Path to delete" }, { name: "recursive", type: B, required: false, description: "Recursive delete" }], defaultVisibility: "Worker", dangerous: true, source: "builtin",
    execute: async (a: any, ctx?: any) => {
      const p = a.path as string;
      // One judgment for bash and this tool (issue #76). "needs-approval" is the
      // node_modules / workspace-root tier: one explicit, target-named question,
      // never a silent pass and never a dead end either.
      const verdict = deleteVerdict(p);
      if (verdict.kind === "deny") {
        return { success: false, output: "", error: `DENIED: Cannot delete protected path: ${p} (${verdict.reason})` };
      }
      if (verdict.kind === "needs-approval" && !(ctx?.onProtectedDelete && await ctx.onProtectedDelete(p))) {
        return { success: false, output: "", error: `DENIED: ${verdict.reason}\n需要单独确认才能删除。出口：${verdict.exit}` };
      }
      const gate = await guardWrite(p, ctx);
      if (gate) return { success: false, output: "", error: gate };
      try { if (a.recursive) { const { rmSync } = await import("node:fs"); rmSync(p, { recursive: true, force: true }); } else { unlinkSync(p); } return { success: true, output: `Deleted: ${p}` }; } catch (e: any) { return { success: false, output: "", error: e.message }; } } },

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
  { fqn: "orbloop:webfetch", description: "Fetch a web page and return READABLE BODY TEXT (scripts, styles, tags and repeated nav/footer chrome are stripped; blocks become lines). Use orbloop_curl when you explicitly need the raw source/JSON. On failure or empty result, retry once if the failure looks transient, then move on or try orbloop_curl.", parameters: [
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
        const text = htmlToReadableText(r.text);
        return { success: true, output: sanitizeExternal(trunc(text, 30000) || "No readable content extracted", "web") };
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

      // Search-result pages carry their own footer/registry links (ICP 备案查询,
      // go.microsoft.com redirects) and search-engine self-links. A naive href
      // scrape returns those as "results": the 2026-12-30 post-mortem shows all
      // three searches answering with 4 registry links, so the model kept
      // searching and burned the turn budget. See isSearchChromeUrl() for the
      // exact rule (engine entry points only — product subdomains are results).
      const isSearchChrome = isSearchChromeUrl;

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
            if (links[i] && !links[i].startsWith("/") && !isSearchChrome(links[i]) && snip.length > 10) out.push(`${out.length+1}. ${snip}\n   ${links[i]}`);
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
          if (!isSearchChrome(url) && title.length > 3) out.push(`${out.length+1}. ${title}\n   ${url}`);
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
            if (isSearchChrome(m[1])) continue;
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
          if (title.length > 5 && !isSearchChrome(url)) out.push(`${out.length+1}. ${title}\n   ${url}`);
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
