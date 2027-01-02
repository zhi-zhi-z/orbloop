// =============================================================================
// Command action analysis (side-effect/risk table) — the semantic layer beside
// the regex denylist in bash-sandbox.ts / file-index.ts.
//
// Goals:
//  - recognize destructive commands across bash / cmd / PowerShell, including
//    simple wrappers (bash -c, cmd /c, powershell -Command, sudo, env, xargs);
//  - resolve recursive-delete operands and classify their paths with
//    security/paths.ts + secret-path rules: deleting inside the workspace is
//    caution, deleting home / outside workspace / system / credentials is
//    dangerous (unresolved operands fail closed);
//  - give file-index a more precise "may this command write files?" answer.
//
// The regex denylist remains the floor: callers combine OR-wise and never
// downgrade a regex result. If bash/PowerShell semantics cannot be parsed, the
// regex fallback still applies; recursive-delete unresolved targets fail closed.
// =============================================================================
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  canonicalPath,
  getSelectedWorkspace,
  getWorkspaceRoot,
  getAllowedWriteRoots,
  isSystemWriteBlockedNormalized,
  PROTECTED_DELETE_SEGMENTS,
  PROTECTED_WRITE_SEGMENTS,
  PROTECTED_WRITE_PREFIXES,
} from "./paths.js";
import { isSecretPath } from "./secrets.js";

export type WriteIntent = "none" | "write" | "opaque";
export type SnapshotMode = "none" | "post-only" | "before-after";

export interface ActionContext {
  cwd?: string;
  workspaceRoot?: string;
  home?: string;
}

export interface ActionAnalysis {
  dangerous?: string;
  caution?: string;
  writeIntent: WriteIntent;
  /** How tool-batch should attribute files written by this command.
   *  none = known outputs are already registered by registerBashCommand;
   *  post-only = single mtime post-scan (opaque writers);
   *  before-after = exact diff for mtime-preserving / unparsed commands. */
  snapshotMode: SnapshotMode;
}

interface Segment {
  text: string;
}

function splitTopLevel(command: string): { segments: string[]; hasSubshell: boolean; balanced: boolean } {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let dollarParen = 0;
  let hasSubshell = false;
  const push = () => { if (cur.trim()) segments.push(cur.trim()); cur = ""; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (escaped) { cur += ch; escaped = false; continue; }
    if (quote === "'") { cur += ch; if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\") { cur += ch; escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "`") { hasSubshell = true; cur += ch; continue; }
    if (ch === "$" && next === "(") { dollarParen++; hasSubshell = true; cur += ch + next; i++; continue; }
    if (dollarParen > 0) {
      if (ch === "(") dollarParen++;
      if (ch === ")") dollarParen--;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") { push(); continue; }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) { push(); i++; continue; }
    if (ch === "|") { push(); continue; }
    if (ch === "&" && command[i - 1] !== ">" && next !== ">") { push(); continue; }
    cur += ch;
  }
  push();
  return { segments, hasSubshell, balanced: quote === null && !escaped && dollarParen === 0 };
}

interface Tokenized {
  tokens: string[];
  /** Per token, per character of that token: true when the character came from
   *  inside a quoted span. The tokenizer drops the quotes themselves, so this is
   *  the only record of "quoted vs bare" left for the PowerShell comma split
   *  (#127) — `'logs,node_modules'` is ONE path, `logs,node_modules` is two. */
  quoted: boolean[][];
  redirects: string[];
  hasSubshell: boolean;
}

/** Quote-aware tokenizer for one command segment. Preserves Windows
 *  backslashes (a backslash only escapes whitespace/quotes/backslash outside
 *  quotes) and extracts > / >> redirection targets. */
function tokenizeSegment(segment: string): Tokenized {
  const tokens: string[] = [];
  const quoted: boolean[][] = [];
  const redirects: string[] = [];
  let cur = "";
  let curQuoted: boolean[] = [];
  let quote: "'" | '"' | null = null;
  let hasSubshell = false;
  let expectRedirect: string | null = null; // "write" | "read"
  const add = (text: string, isQuoted: boolean) => {
    cur += text;
    for (let k = 0; k < text.length; k++) curQuoted.push(isQuoted);
  };
  const flush = () => {
    if (cur) { tokens.push(cur); quoted.push(curQuoted); cur = ""; curQuoted = []; }
  };
  const finishRedirect = () => {
    if (!expectRedirect) return;
    if (cur && !(expectRedirect === "write" && cur.startsWith("&"))) {
      if (expectRedirect === "write") redirects.push(cur);
    }
    cur = "";
    curQuoted = [];
    expectRedirect = null;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") { if (ch === "'") quote = null; else add(ch, true); continue; }
    if (quote === '"') {
      if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) { add(next, true); i++; continue; }
      if (ch === '"') { quote = null; continue; }
      if (ch === "`") hasSubshell = true;
      if (ch === "$" && next === "(") hasSubshell = true;
      add(ch, true);
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "\\") {
      if (next === " " || next === "\t" || next === '"' || next === "'" || next === "\\") { add(next, false); i++; }
      else add(ch, false);
      continue;
    }
    if (ch === "`") { hasSubshell = true; add(ch, false); continue; }
    if (ch === "$" && next === "(") { hasSubshell = true; add(ch, false); continue; }
    if (ch === ">" || ch === "<") {
      // fd prefix like 2> or &> belongs to the redirection, not the command.
      if (/^\d+$/.test(cur)) { cur = ""; curQuoted = []; }
      flush();
      let op = ch;
      if (next === ch) { op += next; i++; }
      if (next === "&" && ch === ">") { op += "&"; i++; expectRedirect = "fd"; continue; }
      expectRedirect = ch === ">" ? "write" : "read";
      continue;
    }
    if (/\s/.test(ch)) {
      if (expectRedirect) { if (cur) finishRedirect(); } else flush();
      continue;
    }
    if (expectRedirect) { add(ch, false); continue; }
    add(ch, false);
  }
  if (expectRedirect) finishRedirect(); else flush();
  return { tokens, quoted, redirects, hasSubshell };
}

const READ_ONLY_VERBS = new Set([
  "ls", "dir", "cat", "type", "echo", "printf", "pwd", "cd", "set-location", "push-location", "pop-location",
  "grep", "egrep", "fgrep", "findstr", "rg", "head", "tail", "less", "more", "stat", "file", "which", "where", "whereis",
  "whoami", "hostname", "uname", "date", "sleep", "true", "false", "test", "[", "diff", "cmp", "sort", "uniq", "wc", "cut", "tr",
  "clear", "cls", "watch",
]);

const WRITE_VERBS = new Set([
  "cp", "copy", "copy-item", "mv", "move", "move-item", "ren", "rename", "rename-item", "ln", "touch", "tee", "dd", "install", "rsync", "scp", "robocopy",
  "xcopy", "mkdir", "rmdir", "rm", "unlink", "del", "erase", "rd", "remove-item", "ri", "rimraf", "chmod", "chown",
  "tar", "zip", "unzip", "7z", "7za", "gzip", "gunzip", "xz", "bzip2", "bunzip2", "rar", "unrar",
  "convert", "magick", "mogrify", "composite", "ffmpeg", "cwebp", "dwebp", "gifski", "pngquant", "optipng", "jpegoptim", "pngcrush",
  "sox", "lame", "gs", "dot", "pdftoppm", "pdftocairo", "openssl",
  "wget", "curl", "aria2c", "pandoc", "latex", "pdflatex", "xelatex", "groff",
]);

/** Verbs whose produced output operands bashCandidates() extracts reliably. */
const KNOWN_OUTPUT_VERBS = new Set([
  "cp", "copy", "copy-item", "mv", "move", "move-item", "touch", "tee", "ln", "dd", "install",
  "ffmpeg", "convert", "magick", "mogrify", "composite", "cwebp", "dwebp", "sox", "lame",
  "pdftoppm", "pdftocairo", "pngquant", "optipng", "jpegoptim", "gifski",
]);

/** Commands that may preserve old mtimes (mtime-only post-scan cannot see them). */
const MTIME_PRESERVING_VERBS = new Set([
  "mv", "move", "move-item", "copy-item", "tar", "zip", "unzip", "7z", "7za", "rar", "unrar",
  "rsync", "robocopy", "xcopy", "install",
]);

/** Move/rename verbs remove the source path. A post-only mtime scan cannot see
 *  a removed file, so these always need a before/after diff (even as a single
 *  simple command, which otherwise takes the known-output fast path). */
const MOVE_VERBS = new Set(["mv", "move", "move-item", "ren", "rename", "rename-item"]);

/** Git write subcommands that can remove or replace tracked/untracked files;
 *  `git status/diff/log` are read-only and never reach this check. */
const GIT_MAY_DELETE_SUBS = new Set([
  "mv", "rm", "checkout", "switch", "restore", "reset", "clean", "stash",
  "merge", "rebase", "pull", "cherry-pick", "revert", "apply", "am",
]);

/** Deletion verbs: write intent + BEFORE/AFTER snapshot (mtime-only post-scan
 *  can never see a removed file). */
const DELETE_VERBS = new Set(["rm", "unlink", "rmdir", "rimraf", "del", "erase", "rd", "remove-item", "ri", "shred"]);

/** PowerShell delete verbs (#125). Their operand is routinely a sub-expression
 *  (`-Path (Join-Path …)`), a variable (`$env:X`) or pipeline input rather than a
 *  path list, so the delete scan reports them as unverified instead of reading
 *  the tokenizer's fragments as in-workspace paths. */
const POWERSHELL_DELETE_VERBS = new Set(["remove-item", "ri"]);

/** The same verbs PLUS PowerShell's own aliases for `Remove-Item` (#127 review).
 *  `rm` in POSIX and `del`/`erase`/`rd`/`rmdir` in cmd take plain paths, so these
 *  words only read as PowerShell deletes inside a `powershell`/`pwsh -Command`
 *  string — see `deleteSpecFor()`'s `powerShell` option. */
const POWERSHELL_DELETE_ALIASES = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);

/** An operand the tokenizer split out of a PowerShell expression. */
function isPowerShellExpression(raw: string): boolean {
  const t = raw.trim();
  return t.startsWith("(") || t.startsWith("@(") || t.includes(")") || t.includes("$") || t.includes("::");
}

/**
 * The words one PowerShell operand stands for (#127). PowerShell's `,` operator
 * builds an array, so `build,node_modules` is two paths — but a comma INSIDE a
 * quoted span is part of the value (`'logs,node_modules'` is ONE path), and so is
 * a comma inside parentheses (`(Join-Path 'sub' 'x'),node_modules` splits only at
 * the top level). The tokenizer already removed the quotes, where those two forms
 * collapse into the same string, so the split reads its per-character quoted
 * flags (`mask`) instead.
 *
 * Fail-closed by construction: a word whose quoting is not recoverable (written
 * both quoted and bare, or produced by a form the tokenizer did not emit, e.g.
 * `-Path:a,b`) is split on every comma — the pre-#127 reading, so it can only
 * refuse more, never allow quietly; an operand whose commas are swallowed by a
 * parenthesis left open returns null and the caller reports it as unverified.
 */
function powerShellWords(raw: string, masks?: ReadonlyMap<string, boolean[] | null>): string[] | null {
  const mask = masks?.get(raw);
  if (!mask) return raw.split(",").filter((w) => w.trim());
  const words: string[] = [];
  let start = 0;
  let depth = 0;
  let hidden = false;
  for (let i = 0; i < raw.length; i++) {
    if (mask[i]) continue; // inside a quoted span: the comma is a file-name character
    const ch = raw[i];
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { if (depth > 0) depth--; continue; }
    if (ch !== ",") continue;
    if (depth > 0) { hidden = true; continue; } // `(Join-Path …)` keeps its own commas
    const word = raw.slice(start, i).trim();
    if (word) words.push(word);
    start = i + 1;
  }
  // A `(` the tokenizer left open (it splits expressions on spaces) is reported
  // as an unverified piece by the caller — unless its commas were swallowed with
  // it, in which case the pieces themselves are unknown.
  if (depth !== 0 && hidden) return null;
  const last = raw.slice(start).trim();
  if (last) words.push(last);
  return words;
}

/** The clauses that run an inner command. Their argv belongs to that command,
 *  never to find's own expression (#125 review). */
const FIND_EXEC_VERBS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** A clause ends at `;` or `+`. The tokenizer only folds the escapes that mean
 *  something to a shell, so the usual spelling arrives as the two-character word
 *  `\;` — matching it here is what keeps a clause from swallowing the rest of the
 *  expression (`find . -exec echo {} \; -delete`). */
const FIND_CLAUSE_END = new Set([";", "\\;", "+"]);

/** Predicates whose following word(s) are DATA — a name, a pattern, a number, a
 *  file to write to — never an operator, mapped to how many words they own. GNU
 *  find accepts `-name '-exec'` (it names a file called `-exec`), so the value has
 *  to be consumed BEFORE the clause check: reading it as a clause operator
 *  swallowed the rest of the expression and `find . -maxdepth 1 -name '-exec' -o
 *  -name '.env*' -delete` deleted `.env.local`/`.env.production` while the gate saw
 *  no delete at all (#130 review, third round — a regression from skipping
 *  `-exec` argv).
 *
 *  The file-writing actions own a FILE argument, so `find . -maxdepth 1 -fprint
 *  -exec -delete` writes to a file named `-exec` and then DELETES every match —
 *  same shape, one round later (#130 review, fourth round). `-fprintf` owns TWO
 *  words (FILE, FORMAT): consuming only the first leaves `-exec` in FORMAT
 *  position looking like a clause operator again. `-maxdepth`/`-mindepth`
 *  numbers and the reference words of `-newerXY`/`-anewer`/`-cnewer` are consumed
 *  by the same rule; where a value is invalid find itself refuses to run, so
 *  reading one word too many can only make the gate stricter, never looser. */
const FIND_ARG_PREDICATES = new Map<string, number>([
  ...["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
    "-regex", "-iregex", "-lname", "-ilname", "-type", "-xtype",
    "-size", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin",
    "-newer", "-perm", "-user", "-group", "-uid", "-gid", "-inum",
    "-links", "-fstype", "-printf", "-fprint", "-fprint0", "-fls",
    "-maxdepth", "-mindepth", "-regextype", "-samefile", "-context",
    "-files0-from", "-anewer", "-cnewer",
  ].map((predicate): [string, number] => [predicate, 1]),
  ["-fprintf", 2],
]);

/** `-newerXY` (X, Y ∈ aBcmt) takes one reference word; with a file-type Y that
 *  word is a FILE, so `-neweram -exec -delete` reads `-exec` as the reference and
 *  still deletes. */
const FIND_NEWER_XY = /^-newer[aBcmt][aBcmt]$/;

/** How many words the predicate owns — 0 for an operator like `-delete`. */
function findPredicateArgCount(predicate: string): number {
  const owned = FIND_ARG_PREDICATES.get(predicate);
  if (owned !== undefined) return owned;
  return FIND_NEWER_XY.test(predicate) ? 1 : 0;
}

/** Every `-exec`/`-execdir`/`-ok`/`-okdir` clause of a find command, as its inner
 *  argv. GNU find runs the clauses in order, so `-exec echo {} \; -exec rm {} +`
 *  deletes through the SECOND one — reading only the first is how `find
 *  <protected> -exec echo {} \; -exec rm {} +` slipped past the gate (#127
 *  review). */
function findExecClauses(args: string[]): string[][] {
  const clauses: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!FIND_EXEC_VERBS.has(args[i])) continue;
    const after = args.slice(i + 1);
    const end = after.findIndex((a) => FIND_CLAUSE_END.has(a));
    clauses.push(skipPrefixes(end >= 0 ? after.slice(0, end) : after).rest);
  }
  return clauses;
}

/** The words of the find EXPRESSION, with every clause's inner argv dropped
 *  (#125 review). The clause marker itself stays, so the structure check still
 *  sees that a clause is there.
 *
 *  `find . -exec echo -name '*.tmp' \; -delete` has NO `-name` predicate: that
 *  word is echo's argument, and reading it as find's made the gate see a narrow
 *  pattern while `-delete` walked the whole tree.
 *
 *  A predicate with arguments owns the words after it, so `-name '-exec'` is a
 *  pattern and `-fprint -exec` a file to write (#130 review, third and fourth
 *  rounds: `FIND_ARG_PREDICATES`). */
function findExpressionWords(args: string[]): string[] {
  return findExpressionScan(args).words;
}

/** The same walk, also reporting whether the clause markers and `-delete` were
 *  seen in OPERATOR position. `-name '-exec'` / `-fprint -exec` put those words in
 *  the expression as DATA, so "the word is in `words`" cannot answer either
 *  question (#130 review, third and fourth rounds). `find . -maxdepth 1 -fprint
 *  -delete` writes to a file named `-delete` and deletes nothing. */
function findExpressionScan(args: string[]): { words: string[]; exec: boolean; del: boolean } {
  const words: string[] = [];
  let exec = false;
  let del = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    words.push(a);
    const owned = findPredicateArgCount(a);
    for (let n = 0; n < owned && i + 1 < args.length; n++) words.push(args[++i]);
    if (owned > 0) continue;
    if (a === "-delete") del = true;
    if (!FIND_EXEC_VERBS.has(a)) continue;
    exec = true;
    while (++i < args.length && !FIND_CLAUSE_END.has(args[i])) { /* inner argv */ }
  }
  return { words, exec, del };
}

function findDeletesOwn(args: string[]): boolean {
  if (findExpressionScan(args).del) return true;
  return findExecClauses(args).some((inner) => inner.length > 0 && DELETE_VERBS.has(basenameLower(inner[0])));
}

/**
 * How a `find` delete reads, for the bash gate's gap line (#125): whether the
 * command deletes at all, and whether the words the delete gate judged were
 * `<start>/<pattern>` (`byPattern`) or the start directory itself. Kept next to
 * the reading so the gap line cannot claim a scope the gate did not use.
 */
export function readFindDelete(args: string[]): { deletes: boolean; byPattern: boolean; exec: boolean; ownDelete: boolean } {
  const { exec, del } = findExpressionScan(args);
  return {
    deletes: findDeletesOwn(args),
    byPattern: findNamePatterns(args).length > 0 && findSelection(args) === "scoped",
    // Only a clause marker in OPERATOR position earns the `-exec` gap line —
    // `-name '-exec'` is a pattern, not an inner command (#130 review, third
    // round).
    exec,
    // `deletes` is true for BOTH a find's own `-delete` and a delete verb inside
    // `-exec`, but the two constructs are reported differently: the `-delete` gap
    // line describes find's own predicate, the `-exec` line describes an inner
    // command nobody read. Callers that print the first one need this field, or
    // `find build -exec rm {} +` claims a `-delete` that is not on the command
    // line (#112 group 1).
    ownDelete: del,
  };
}

/** The starting points of a find command: the words before its expression, with
 *  GNU find's leading global options (`-H`/`-L`/`-P`, `-D debugopts`, `-Olevel`)
 *  skipped — `find -L build …` starts at `build`, not at the workspace root
 *  (#127 review). */
function findStartDirs(args: string[]): string[] {
  const starts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-H" || a === "-L" || a === "-P") continue;
    if (a === "-D") { i++; continue; } // `-D debugopts` takes its own word
    if (/^-D./.test(a)) continue;
    if (/^-O\d*$/.test(a)) continue; // `-O1`/`-O2`/`-O3` optimisation level
    // The expression starts at the first predicate. `(`, `)` and `!` are
    // escaped in find (`\(`, `\)`, `\!`), and reading one as a start directory
    // made `find . \( -name '*.tmp' \) -delete` look like it starts at `\(`.
    const word = findWord(a);
    if (a.startsWith("-") || word === "!" || word === "(" || word === ")") break;
    starts.push(a);
  }
  return starts.length > 0 ? starts : ["."];
}

/** The `-name`/`-iname` patterns of a find expression. Both are read the same
 *  way: the gate matches a pattern case-insensitively (the reading `rm` gets), so
 *  `-iname .ENV*` and `-name .env*` land on the same guarded name.
 *  `findExpressionWords()` keeps `-exec` argv out of the scan (#125 review). */
function findNamePatterns(args: string[]): string[] {
  const words = findExpressionWords(args);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== "-name" && words[i] !== "-iname") continue;
    if (i + 1 < words.length) out.push(words[++i]);
  }
  return out;
}

/** find refuses escaped metacharacters, so `\(`, `\)`, `\!` reach the analyzer
 *  with the backslash still on them; compare without it. */
function findWord(word: string): string {
  return word.replace(/^\\+/, "");
}

/** Words that turn the `-name`/`-iname` list into a PREDICATE instead of the
 *  delete set (#125 review): a negation, a disjunction, a prune or a group. With
 *  one of these written, `find . ! -name '*.keep' -delete` deletes the
 *  COMPLEMENT of what the pattern shows (`find . -name '*.tmp' -o -delete`
 *  deletes everything), so the pattern says nothing about what is removed. */
const FIND_COMPLEX_WORDS = new Set(["!", "-not", "-o", "-or", "-prune", "(", ")", ","]);

/** Predicates that select on the PATH, not on the file name. They are not read,
 *  and they can point the delete INTO a subtree the composed `<start>/<pattern>`
 *  word never names — `find . -name '*.tmp' -path './node_modules/*' -delete`
 *  removes only protected files while the pattern reads as a root-level cleanup
 *  (#125 review). */
const FIND_PATH_PREDICATES = new Set(["-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname"]);

/**
 * What the `-name`/`-iname` list is, given the expression around it (#125
 * review). `-name` matches a BASENAME AT ANY DEPTH, so `<start>/<pattern>` only
 * describes what `-delete` removes when the selection is confined to the start
 * directory's own entries AND the expression is a plain conjunction:
 *
 *  - `scoped`: the LAST `-maxdepth` is 1 and there is no structure →
 *    `<start>/<pattern>` IS the delete set (`find . -maxdepth 1 -name '*.tmp'
 *    -delete` ↔ `rm -f ./*.tmp`, except that口径 C marks a wildcard able to reach
 *    `.env.*` as needs-approval — see `envDotNameFor()`).
 *  - `wide`: plain conjunction that can reach any depth — the pattern is a filter
 *    over the whole subtree, and `-delete` walks `node_modules`, `.git`,
 *    `.orbloop` with it.
 *  - `opaque`: a negation / `-o` / `-prune` / group / comma, or a predicate that
 *    narrows by path — the pattern list says nothing about the delete set.
 *
 * The two "not the delete set" cases share this one return: the caller falls back
 * to the start directory for both.
 */
function findSelection(args: string[]): "scoped" | "wide" | "opaque" {
  const words = findExpressionWords(args);
  // The LAST `-maxdepth` is the one find obeys — an earlier one is simply
  // overridden, it does not confine anything (PR #130 review). `find . -maxdepth
  // 1 -maxdepth 3 -name '*.yaml' -delete` reaches depth 3 and removed
  // `.git/config.yaml` / `.orbloop/config.yaml` while the first value read as
  // "one level"; `… -delete -maxdepth 5` is the same word in another order.
  let lastMaxDepth: string | null = null;
  let opaque = false;
  for (let i = 0; i < words.length; i++) {
    const word = findWord(words[i]);
    if (FIND_COMPLEX_WORDS.has(word) || FIND_PATH_PREDICATES.has(word)) opaque = true;
    if (word !== "-maxdepth") continue;
    lastMaxDepth = words[i + 1] ?? null;
    i++; // the value is not a predicate of its own
  }
  if (opaque) return "opaque";
  // `-maxdepth 01` is 1 to find but not the word `1`: it stays wide (fail closed).
  return lastMaxDepth === "1" ? "scoped" : "wide";
}

/** A pattern nobody can read statically (`-name "$PAT"`): it is reported as an
 *  unverified delete instead of pretending the start directory was the target. */
function isDynamicFindPattern(pattern: string): boolean {
  return /[$`]/.test(pattern);
}

/**
 * The words a `find` delete acts on (#125).
 *
 *  `<start>/<pattern>` is used ONLY when the expression confines the match to the
 *  start directory's own entries (`-maxdepth 1`) and is a plain conjunction (see
 *  `findSelection()`); then `find . -maxdepth 1 -name '*.tmp' -delete` acts on
 *  `./*.tmp` — the same word `rm -f ./*.tmp` is handed, guarded names included
 *  (口径 C adds one twist: a wildcard that can reach `.env.*` is needs-approval
 *  even though bash's `rm -f *.tmp` stays allowed).
 *
 *  Everywhere else the start directory is the word that describes what the delete
 *  reaches, so the gate reads it the way it did before the pattern reading existed
 *  (#125 review): `find . -name '*.tmp' -delete` without `-maxdepth 1` is judged
 *  at the workspace root and refused, `find build ! -name '*.keep' -delete` is
 *  judged at `build`. The composed words stay FIRST so a guarded pattern still
 *  gets its own refusal (`.env*`, `node_modules`) rather than the generic root
 *  one, and a purely dynamic pattern keeps today's "unverified + run" reading
 *  instead of turning into a refusal.
 *
 *  Without any `-name`/`-iname` the start directory itself stays the operand:
 *  `find . -delete` and `find . -exec rm {} +` delete everything under it.
 */
function findDeleteTargets(args: string[]): string[] {
  const starts = findStartDirs(args);
  const patterns = findNamePatterns(args);
  if (patterns.length === 0) return starts;
  const composed: string[] = [];
  for (const start of starts) {
    const base = start.replace(/[\\/]+$/, "");
    for (const pattern of patterns) {
      const word = `${base}/${pattern}`;
      if (!composed.includes(word)) composed.push(word);
    }
  }
  const selection = findSelection(args);
  if (selection === "scoped") return composed;
  if (selection === "wide" && patterns.some(isDynamicFindPattern)) return composed;
  for (const start of starts) if (!composed.includes(start)) composed.push(start);
  return composed;
}

const INTERPRETERS = new Set(["python", "python3", "python2", "py", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "tsx", "ts-node", "Rscript", "julia"]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "cmd", "powershell", "pwsh"]);
const PREFIX_NO_OP = new Set(["command", "exec", "nohup", "time", "builtin", "sudo", "env", "nice", "timeout"]);

const READONLY_SCRIPTS = new Set(["test", "tests", "lint", "typecheck", "check", "validate", "verify", "format:check", "ci:check"]);

function basenameLower(word: string): string {
  return word.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
}

function isPowerShellRecurseFlag(tok: string): boolean {
  const t = tok.toLowerCase();
  return /^-(?:r|re|rec|recu|recur|recurs|recurse)$/.test(t) || t === "-recurse:" || t.startsWith("-recurse:");
}

function isPowerShellForceFlag(tok: string): boolean {
  const t = tok.toLowerCase();
  return /^-(?:fo|for|forc|force)$/.test(t) || t === "-force:";
}

function skipPrefixes(tokens: string[]): { rest: string[]; cwd?: string } {
  const rest = [...tokens];
  let cwd: string | undefined;
  for (let guard = 0; guard < 12 && rest.length > 0; guard++) {
    // Leading VAR=value assignments.
    while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) rest.shift();
    if (rest.length === 0) break;
    const head = basenameLower(rest[0]);
    if (!PREFIX_NO_OP.has(head)) break;
    rest.shift();
    if (head === "sudo" || head === "env" || head === "nice") {
      // Skip common options and their values; -- ends options.
      while (rest.length > 0 && rest[0].startsWith("-")) {
        const opt = rest.shift()!;
        if (opt === "--") break;
        if (["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-R", "--chroot", "-T", "--command-timeout", "-U", "--other-user", "-n", "--adjustment"].includes(opt) && rest.length > 0) rest.shift();
      }
      continue;
    }
    if (head === "timeout") {
      while (rest.length > 0 && rest[0].startsWith("-")) { const o = rest.shift()!; if (["-s", "--signal", "-k", "--kill-after"].includes(o) && rest.length) rest.shift(); }
      if (rest.length > 0 && !rest[0].startsWith("-")) rest.shift(); // duration
      continue;
    }
    if (["command", "exec", "nohup", "time", "builtin"].includes(head)) {
      while (rest.length > 0 && rest[0].startsWith("-")) rest.shift();
      continue;
    }
  }
  return { rest, cwd };
}

function hasFlag(tokens: string[], predicate: (t: string) => boolean): boolean {
  let end = tokens.indexOf("--") >= 0 ? tokens.indexOf("--") : tokens.length;
  for (let i = 0; i < end; i++) if (predicate(tokens[i])) return true;
  return false;
}

function nonFlags(tokens: string[], start = 0, opts: { skipValues?: Set<string> } = {}): string[] {
  const out: string[] = [];
  let endOpts = false;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (!endOpts && t === "--") { endOpts = true; continue; }
    if (!endOpts && t.startsWith("-") && t !== "-") {
      const lower = t.toLowerCase();
      if (opts.skipValues?.has(lower)) { if (i + 1 < tokens.length) i++; }
      continue;
    }
    out.push(t);
  }
  return out;
}

// ---- path risk ---------------------------------------------------------------

type PathZone = "system" | "sensitive" | "inside" | "allowed" | "home" | "outside" | "unresolved";

interface TargetRisk {
  zone: PathZone;
  path?: string;
  raw: string;
}

const SENSITIVE_DIR_SEGMENTS = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.config[\\/]gcloud)(?:[\\/]|$)/i;

/** Expand ~, $HOME, %USERPROFILE%, $env:USERPROFILE (only these literals). */
function expandTarget(raw: string, home: string): { path?: string; unresolved?: boolean } {
  let t = raw.trim();
  if (!t) return { unresolved: true };
  if (t.includes("`") || t.includes("$(")) return { unresolved: true };
  if (t === "~" || t === "~\\" || t === "~/") return { path: home };
  if (/^~[\\/]/.test(t)) t = resolve(home, t.slice(2));
  else if (t.startsWith("~")) return { unresolved: true }; // ~user
  const replacements: Array<[RegExp, string]> = [
    [/\$\{HOME\}/g, home], [/\$HOME(?![A-Za-z0-9_])/g, home],
    [/%USERPROFILE%/gi, home], [/\$env:USERPROFILE/gi, home], [/\$env:HOME/gi, home],
  ];
  for (const [re, value] of replacements) t = t.replace(re, value);
  if (/[$%]/.test(t)) return { unresolved: true }; // unknown expansion
  // Brace groups (`{dist,build}`, `{1..9}`) and extglob words (`@(a|b)`) are
  // expansions this function does not perform. A comma list is expanded before
  // it gets here (see `expandBraces`); whatever is left cannot be read
  // statically, so it stays unknown instead of becoming a literal file name.
  if (/\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(t) || /[@!+?*]\(/.test(t)) return { unresolved: true };
  return { path: t };
}

function classifyResolvedPath(resolved: string, ctx: Required<Pick<ActionContext, "workspaceRoot" | "home">>): TargetRisk {
  const canon = canonicalPath(resolved);
  const norm = canon.replace(/[\\/]+/g, "/").toLowerCase();
  if (isSystemWriteBlockedNormalized(norm)) return { zone: "system", path: canon, raw: resolved };
  if (isSecretPath(canon) || SENSITIVE_DIR_SEGMENTS.test(canon)) return { zone: "sensitive", path: canon, raw: resolved };
  const ws = canonicalPath(ctx.workspaceRoot).replace(/[\\/]+/g, "/").toLowerCase();
  if (norm === ws || norm.startsWith(ws + "/")) return { zone: "inside", path: canon, raw: resolved };
  for (const allowed of getAllowedWriteRoots()) {
    const a = canonicalPath(allowed).replace(/[\\/]+/g, "/").toLowerCase();
    if (norm === a || norm.startsWith(a + "/")) return { zone: "allowed", path: canon, raw: resolved };
  }
  const home = canonicalPath(ctx.home).replace(/[\\/]+/g, "/").toLowerCase();
  if (norm === home || norm.startsWith(home + "/")) return { zone: "home", path: canon, raw: resolved };
  return { zone: "outside", path: canon, raw: resolved };
}

const WILDCARD = /[*?[\]]/;

/** A wildcard with no literal alphanumerics (`*`, `*.*`, `.*`) narrows nothing —
 *  it matches every entry of its directory. `*.log` / `build-*` do narrow. */
function matchesEveryEntry(segment: string): boolean {
  if (!WILDCARD.test(segment)) return false;
  return !/[A-Za-z0-9_]/.test(segment.replace(/[*?[\]]/g, ""));
}

/** Names a wildcard must not be able to walk around: the same metadata /
 *  dependency segments `deleteVerdict()` refuses. */
const GLOB_GUARDED_NAMES: readonly string[] = [...new Set([...PROTECTED_WRITE_SEGMENTS, ...PROTECTED_DELETE_SEGMENTS])];

/** The `.env.<environment>` names `PROTECTED_WRITE_PREFIXES` protects, as names a
 *  wildcard can land on (PR #130 review). `deleteVerdict()` protects the whole
 *  prefix family — every segment starting with `.env.` — so reading a wildcard
 *  against the bare `.env` alone let `.env.*`, `*.local`, `[.]env.local`,
 *  `?env.local` and `-iname '*.PRODUCTION'` through while they delete
 *  `.env.local` / `.env.production`. Same shared read as #112, so `rm -f
 *  ./.env.*` and `find … -name '.env.*' -delete` close together. Ordinary
 *  cleanups (`*.tmp`, `*.log`, `*.json`, `build/*`) land on none of these. */
const GLOB_PREFIX_GUARDED_NAMES: readonly string[] = PROTECTED_WRITE_PREFIXES.flatMap((prefix) =>
  ["local", "development", "dev", "production", "prod", "test", "testing", "staging", "preview", "ci",
    "example", "sample", "template", "vault", "secret", "secrets", "backup"].map((suffix) => prefix + suffix),
);

/** Readable witnesses for the `.env.` wildcard reading below (`*.tmp` →
 *  `.env.tmp`). They are examples, never the whole check: the literal runs of the
 *  pattern follow them, so an exotic `*.zzz` still lands on `.env.zzz` instead of
 *  slipping through as "no known suffix". */
const ENV_DOT_NAME_EXAMPLES: readonly string[] = [
  ".env.local", ".env.tmp", ".env.bak", ".env.old", ".env.test", ".env.production", ".env.env", ".env.0",
];

/** A glob segment filled with a concrete name (`report-?.txt` → `report-x.txt`),
 *  so the `.env.` candidates below have something to test beyond the examples. */
function globFill(segment: string): string {
  let out = "";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "*") continue;
    if (ch === "?") { out += "x"; continue; }
    if (ch === "[") {
      const end = segment.indexOf("]", i + 1);
      if (end > i + 1) {
        const body = segment.slice(i + 1, end);
        const pick = body.replace(/^!/, "").split("")[0] ?? "x";
        out += pick;
        i = end;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * The `.env.<something>` name this WILDCARD segment can delete, or null (PR #130
 * review, 口径 C). `deleteVerdict()` protects every segment starting with `.env.`,
 * but the guarded-name list in `guardedNameFor()` is a finite set of suffixes —
 * `*.bak` matches none of them and still deletes `.env.bak` where these commands
 * look at dot-files at all.
 *
 * Dot-files are exactly the question this answers, so the caller decides which
 * commands qualify (`find -name`, PowerShell, cmd — bash's `*` never matches a
 * leading dot). The examples come first so the refusal can name `.env.tmp`; the
 * literal runs of the pattern after them keep this from being a suffix list.
 * Fail closed: a name that matches is enough, no filesystem access.
 */
function envDotNameFor(segment: string): string | null {
  if (!segment || !WILDCARD.test(segment)) return null;
  const re = segmentGlobRegExp(segment);
  const candidates = [...ENV_DOT_NAME_EXAMPLES];
  for (const run of segment.split(/[*?[\]]/)) {
    if (!run) continue;
    candidates.push(".env" + run, ".env." + run);
  }
  const filled = globFill(segment);
  candidates.push(".env" + filled, ".env." + filled);
  for (const name of candidates) {
    if (!name.startsWith(".env.") || name === ".env.") continue;
    if (re.test(name)) return name;
  }
  return null;
}

/** The guarded name a LITERAL segment resolves to: exactly a guarded name, or a
 *  name under a protected prefix (`.env.local` → `.env`) — the same two rules
 *  `deleteVerdict()` applies. Shared by the literal branch of `guardedNameFor()`
 *  and by the literal head of a wildcard segment. */
function literalGuardedName(segment: string): string | null {
  const lower = segment.toLowerCase();
  if (GLOB_GUARDED_NAMES.includes(lower)) return lower;
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const owner = GLOB_GUARDED_NAMES.find((name) => prefix.startsWith(name));
    if (owner) return owner;
  }
  return null;
}

/** The literal words a glob segment starts with, before its first wildcard
 *  (`.env.*` → `.env.`; `*.local` → nothing). */
function globLiteralHead(segment: string): string {
  const idx = segment.search(WILDCARD);
  return idx < 0 ? segment : segment.slice(0, idx);
}

/** One path segment as a regex: `*` → any run, `?` → one char, `[a-z]` → class.
 *  Segments carry no `/`, so `*` can never cross a directory boundary. */
function segmentGlobRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") { re += ".*"; continue; }
    if (ch === "?") { re += "."; continue; }
    if (ch === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end > i + 1) {
        re += `[${glob.slice(i + 1, end).replace(/^!/, "^")}]`;
        i = end;
        continue;
      }
    }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

/** The guarded name a path segment could resolve to. A wildcard is MATCHED
 *  against the guarded names themselves — `*modules`, `*node_modules*` and
 *  `[a-z]*` all resolve to `node_modules`, `.env*` to `.env` — instead of being
 *  read by its literal head only (issue #112 review). A segment that matches
 *  every entry (`*`, `.*`, `*.*`) says nothing about which name it lands on and
 *  is left to the caller's directory rule.
 *
 *  The prefix family is checked from the pattern side too (#130 review): a
 *  wildcard whose literal head already sits in a protected prefix (`.env.*`)
 *  names that family whatever its tail is, and one with no literal head at all
 *  (`*.local`, `[.]env.local`, `?env.local`) can still land on a real
 *  `.env.<environment>` name, so those are matched as well. Fail closed: a
 *  pattern that lands on a protected name is refused. */
function guardedNameFor(segment: string): string | null {
  if (!segment) return null;
  if (!WILDCARD.test(segment)) return literalGuardedName(segment);
  if (matchesEveryEntry(segment)) return null;
  const head = literalGuardedName(globLiteralHead(segment));
  if (head) return head;
  const re = segmentGlobRegExp(segment);
  for (const name of GLOB_GUARDED_NAMES) if (re.test(name)) return name;
  for (const name of GLOB_PREFIX_GUARDED_NAMES) if (re.test(name)) return name;
  return null;
}

/** What one delete operand statically means: the literal path, the directory a
 *  wildcard starts from (all a static gate can judge), or why it stays unknown.
 *  Shared by the recursive-delete risk table below and by the bash delete gate
 *  (`scanDeleteTargets`), so `rm -rf node_modules/*` is read one way only. */
interface StaticOperand {
  /** Absolute path the operand names (for a glob: its static prefix). */
  path?: string;
  /** `path` is a wildcard's static prefix, not the operand itself. */
  glob: boolean;
  /** Glob matching every entry of its directory (`*`, `*.*`, `.*`). */
  matchesAll: boolean;
  /** The glob narrows to ordinary entries: one segment, some literal text, and
   *  no directory-level wildcard (`*.log` yes; a bare star, a trailing slash or
   *  a wildcard directory segment no). */
  narrowed: boolean;
  /** Why the operand cannot be judged statically. */
  unresolved?: string;
  /** Windows drive/UNC path seen from POSIX: never inside a POSIX workspace. */
  foreign?: boolean;
  /** The `.env.<x>` name this wildcard can delete (`*.tmp` → `.env.tmp`), when no
   *  guarded-name rule caught it (口径 C: needs-approval, not a hard refusal). */
  envDotName?: string;
}

function staticOperand(raw: string, cwd: string | null, home: string): StaticOperand {
  const expanded = expandTarget(raw, home);
  if (expanded.unresolved || expanded.path === undefined) {
    return { glob: false, matchesAll: false, narrowed: false, unresolved: `目标在运行时才知道（展开/替换）：${raw}` };
  }
  const target = expanded.path;
  // Windows drive/UNC paths are absolute even when the analyzer runs on POSIX;
  // they can never be inside a POSIX workspace → outside (fail closed).
  if (process.platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(target) || /^\\\\/.test(target))) {
    return { path: target, glob: false, matchesAll: false, narrowed: false, foreign: true };
  }
  if (!WILDCARD.test(target)) {
    if (isAbsolute(target)) return { path: target, glob: false, matchesAll: false, narrowed: false };
    if (!cwd) return { glob: false, matchesAll: false, narrowed: false, unresolved: `相对路径没有基准目录：${raw}` };
    return { path: resolve(cwd, target), glob: false, matchesAll: false, narrowed: false };
  }
  // Globs: the judgeable part is the directory before the first wildcard segment;
  // everything from there on is the pattern that has to be reasoned about.
  const parts = target.split(/[\\/]/);
  const idx = parts.findIndex((p) => WILDCARD.test(p));
  if (idx < 0) return { glob: false, matchesAll: false, narrowed: false, unresolved: `无法解析通配符：${raw}` };
  const base = parts.slice(0, idx).join("/");
  const dir = base ? (isAbsolute(base) ? base : cwd ? resolve(cwd, base) : "") : (cwd ?? "");
  if (!dir) return { glob: true, matchesAll: false, narrowed: false, unresolved: `通配符没有基准目录：${raw}` };
  const pattern = parts.slice(idx);
  // Guarded names are looked for in EVERY pattern segment, not just the last one:
  // `packages/*/node_modules` and `src/*/.env*` are as protected as `node_modules`.
  for (const segment of pattern) {
    const guarded = guardedNameFor(segment);
    if (guarded) return { path: resolve(dir, guarded), glob: true, matchesAll: false, narrowed: false };
  }
  const matchesAll = pattern.length === 1 && matchesEveryEntry(pattern[0]);
  // Narrowed = matches files, not a directory tree: one non-empty segment with
  // literal text in it (`*.log`). `*/`, `*`, `*/*.log` stay directory-level.
  const narrowed = pattern.length === 1 && pattern[0] !== "" && !matchesAll;
  // 口径 C: a wildcard that can land on `.env.<x>` needs one confirmation instead
  // of a silent allow — the guarded-name list above only knows named suffixes.
  const envDotName = envDotNameFor(pattern[pattern.length - 1]);
  return { path: dir, glob: true, matchesAll, narrowed, ...(envDotName ? { envDotName } : {}) };
}

function riskTarget(raw: string, cwd: string | null, ctx: Required<Pick<ActionContext, "workspaceRoot" | "home">>): TargetRisk {
  const op = staticOperand(raw, cwd, ctx.home);
  if (op.unresolved || !op.path) return { zone: "unresolved", raw };
  if (op.foreign) return { zone: "outside", raw };
  return classifyResolvedPath(op.path, ctx);
}

/** Top-level comma split of a brace body; null when it has no comma — bash does
 *  not expand `{x}` or `{1..3}` either. */
function splitBraceAlternatives(body: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of body) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (out.length === 0) return null;
  out.push(cur);
  return out;
}

/**
 * Bash brace expansion, done statically: `{node_modules,dist}` → two words,
 * nesting included (`.git{,.bak}` → `.git` + `.git.bak`).
 *
 * Without this the whole operand reached the gate as ONE literal path
 * (`rm -rf {node_modules,dist}` was recorded as "one verified delete, zero
 * gaps"), while bash expands it into two words first and deletes both — the
 * silent pass the #112 review found. Operands bash would keep literal (no
 * top-level comma, or an unbalanced brace) come back as written and are then
 * reported as unverifiable by `expandTarget()`.
 */
function expandBraces(raw: string): string[] {
  const open = raw.indexOf("{");
  if (open < 0) return [raw];
  let depth = 0;
  let close = -1;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === "{") depth++;
    else if (raw[i] === "}" && --depth === 0) { close = i; break; }
  }
  if (close < 0) return [raw]; // unbalanced → bash keeps it literal
  const alternatives = splitBraceAlternatives(raw.slice(open + 1, close));
  if (!alternatives) return [raw]; // `{x}` / `{1..3}`: bash does not expand it
  // `{1..9}` / `{a..c}` inside a list are sequences: bash counts them out, so the
  // words are not written on the command line at all → left to the unknown report.
  if (alternatives.some((alt) => alt.includes(".."))) return [raw];
  const prefix = raw.slice(0, open);
  const suffix = raw.slice(close + 1);
  const out: string[] = [];
  for (const alt of alternatives) out.push(...expandBraces(prefix + alt + suffix));
  return out;
}

interface DeleteSpec {
  recursive: boolean;
  targets: string[];
  unresolvedOperands?: boolean;
  label: string;
  /** Operands are PowerShell's: expressions/arrays rather than a plain path list. */
  powerShell?: boolean;
  /** The operand list lives in a FILE (`git rm --pathspec-from-file`): the command
   *  line names no target, so the gate says "unverified" and names the option
   *  instead of reporting "0 targets, 0 gaps" (#138 review). */
  operandsInFile?: string;
  /** This command's wildcards cross directory boundaries (a git pathspec's `*`
   *  matches `/` too), so one pattern segment is NOT "this directory's own
   *  entries" — the narrowed-glob allowance at the workspace root must not apply
   *  (`git rm '*.ts'` deletes `src/deep.ts` as well, #138 review). */
  globCrossesDirectories?: boolean;
}

/** Whether this delete verb's wildcards reach dot-files (口径 C). `find -name`
 *  matches them, and so do the Windows-side verbs — PowerShell's `-Path` wildcard
 *  and cmd's `del`/`erase`/`rd`/`rmdir` both list `.env.bak` for `*.bak`. POSIX
 *  `rm`/`shred`/`rimraf` do not: bash's `*` never matches a leading dot, which is
 *  exactly why `rm -f *.tmp` may stay allowed while `find … -name '*.tmp' -delete`
 *  needs one confirmation. */
function envDotNameMatchesDotFiles(spec: DeleteSpec): boolean {
  if (spec.label === "find") return true;
  // A git pathspec wildcard matches dot-files too: `git rm -n '*.tmp'` lists
  // `.env.tmp` and `sub/.env.tmp` (#138 review, measured), so the same
  // confirmation `find -name '*.tmp' -delete` needs applies here.
  if (spec.label === "git rm") return true;
  if (spec.powerShell === true) return true;
  return spec.label === "del" || spec.label === "erase" || spec.label === "rd" || spec.label === "rmdir";
}

function deleteSpecFor(
  verb: string,
  args: string[],
  allTokens: string[],
  opts: { powerShell?: boolean } = {},
): DeleteSpec | null {
  const v = verb.toLowerCase();
  let recursive = false;
  let targets: string[] = [];
  let unresolvedOperands = false;
  let label = v;
  let operandsInFile: string | undefined;
  let globCrossesDirectories = false;
  if (v === "rm" || v === "unlink") {
    recursive = hasFlag(args, (t) => t === "--recursive" || /^-[^-]*[rR]/.test(t));
    targets = nonFlags(args);
  } else if (v === "shred") {
    // No -r: shred overwrites files (it cannot recurse into a directory). The
    // gate used to carry this verb in its own list; it lives here now so there
    // is only one delete ledger.
    recursive = hasFlag(args, (t) => t === "--recursive" || /^-[^-]*[rR]/.test(t));
    targets = nonFlags(args, 0, { skipValues: new Set(["-n", "-s", "--iterations", "--size"]) });
  } else if (v === "rimraf") {
    recursive = true;
    targets = nonFlags(args);
  } else if (v === "del" || v === "erase") {
    const slash = args.filter((a) => /^\/[a-z]$/i.test(a));
    recursive = slash.some((s) => /^\/s$/i.test(s)) || args.some(isPowerShellRecurseFlag);
    targets = args.filter((a) => !a.startsWith("/") && !a.startsWith("-"));
  } else if (v === "rd" || v === "rmdir") {
    recursive = args.some((a) => /^\/s$/i.test(a)) || args.some(isPowerShellRecurseFlag);
    targets = args.filter((a) => !/^\/[a-z]$/i.test(a) && !a.startsWith("-"));
  } else if (v === "remove-item" || v === "ri") {
    recursive = args.some(isPowerShellRecurseFlag);
    const skipValues = new Set(["-filter", "-include", "-exclude", "-credential", "-stream", "-erroraction", "-warningaction", "-informationaction", "-errorvariable", "-outvariable", "-outbuffer", "-pipelinevariable"]);
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const lower = a.toLowerCase();
      if (lower === "-path" || lower === "-literalpath") { if (i + 1 < args.length) out.push(args[++i]); continue; }
      if (lower.startsWith("-path:") || lower.startsWith("-literalpath:")) { out.push(a.slice(a.indexOf(":") + 1)); continue; }
      if (a.startsWith("-")) {
        if (skipValues.has(lower) && i + 1 < args.length) i++;
        continue;
      }
      out.push(a);
    }
    targets = out;
  } else if (v === "git") {
    // `git clean` deletes untracked files: without a pathspec the target is the
    // effective cwd (issue #112). `-n` is a dry run, and git itself refuses to
    // clean without a force flag, so neither is a delete here.
    const { sub, rest, dir } = gitSubcommandArgs(args);
    const subArgs = rest.slice(1);
    if (sub === "clean") {
      if (subArgs.some((a) => a === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return null;
      // `-e <pattern>` is an exclude filter, not a pathspec.
      const pathspecs = nonFlags(subArgs, 0, { skipValues: new Set(["-e", "--exclude"]) });
      const forced = subArgs.some((a) => a === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
      if (pathspecs.length === 0 && !forced) return null;
      // `git -C <dir>` moves the directory clean works in: name it instead of
      // assuming the command's own cwd. The directory is the ACCUMULATED one
      // (`git -C a -C b clean` works in `a/b`, #138 review).
      const workDir = dir ? `${dir.replace(/[\\/]+$/, "")}/.` : ".";
      recursive = true;
      targets = pathspecs.length > 0 ? pathspecs : [workDir];
      label = "git clean";
    } else if (sub === "rm") {
      // `git rm` removes worktree files exactly like `rm` does, so it goes through
      // THIS extraction instead of a second list in the path gate: the wildcard
      // prefix (`./*`, `*`, `*.ts`) and the guarded names (`.git/`,
      // `node_modules`, `.env*`) are read by `staticOperand()`/`guardedNameFor()`,
      // the same way `rm -rf ./*` is (#138 review 1). Reading the token as a
      // literal path turned `git rm -r '*'` into a file named `*` and let the root
      // refusal be bypassed by `git rm -r ./*`.
      //
      // `--cached` stages the removal and keeps the worktree file; `-n`/`--dry-run`
      // deletes nothing. Both keep their #112 conclusion.
      if (subArgs.some((a) => a === "--cached")) return null;
      if (subArgs.some((a) => a === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return null;
      const fromFile = subArgs.some((a) => a === GIT_PATHSPEC_FROM_FILE || a.startsWith(`${GIT_PATHSPEC_FROM_FILE}=`));
      const pathspecs = nonFlags(subArgs, 0, { skipValues: new Set([GIT_PATHSPEC_FROM_FILE]) });
      // No pathspec and no file: git itself errors out, nothing is deleted.
      if (pathspecs.length === 0 && !fromFile) return null;
      recursive = hasFlag(subArgs, (t) => t === "--recursive" || /^-[^-]*[rR]/.test(t));
      // Relative pathspecs are read from the directory git was moved to (`-C`,
      // `--work-tree`), in the order those options were given.
      const base = dir ? dir.replace(/[\\/]+$/, "") : null;
      targets = pathspecs.map((p) => (base && !isAbsolute(p) ? `${base}/${p}` : p));
      label = "git rm";
      // A git pathspec wildcard matches `/` as well, so "one narrowed segment" is
      // not "the directory's own entries": `git rm '*.ts'` also removes
      // `src/deep.ts`. Never let it take the root-narrowed allowance.
      globCrossesDirectories = true;
      if (fromFile) {
        // The list is in a file: what is deleted is not on the command line.
        unresolvedOperands = true;
        operandsInFile = GIT_PATHSPEC_FROM_FILE;
      }
    } else {
      return null;
    }
  } else if (v === "find") {
    // `-delete` counts only when it is find's OWN predicate, in operator position:
    // inside an `-exec` clause it is an argument of the inner command, and after a
    // predicate that takes a FILE argument it is that file's name (#125, #130
    // review).
    const del = findExpressionScan(args).del;
    // EVERY `-exec`/`-execdir` clause counts, not just the first (#127 review):
    // `find node_modules -exec echo {} \; -exec rm {} +` deletes through the
    // second clause. ANY delete verb counts, recursive or not (#125): the words
    // the gate then judges are `findDeleteTargets()`.
    const execSpecs = findExecClauses(args)
      .map((inner) => deleteSpecFor(inner.length ? basenameLower(inner[0]) : "", inner.slice(1), inner))
      .filter((spec): spec is DeleteSpec => spec !== null);
    if (!del && execSpecs.length === 0) return null;
    // The classifier keeps its recursive-only remit (#125): `-delete` and
    // `-exec rm -r` escalate, a non-recursive `-exec rm` does NOT — escalating it
    // would add an approval to everyday cleanup (`find build -exec rm`) for no
    // gain, because the static gate already judges what the clause acts on.
    recursive = del || execSpecs.some((spec) => spec.recursive);
    targets = findDeleteTargets(args);
    // The inner command's operands (`{}`, stdin) are runtime data: only the start
    // directory and the scope `-maxdepth 1` gives the `-name`/`-iname` pattern are
    // on the command line, so the spec stays "unresolved" for the risk table while
    // the gate still gets those words (see the collector call in analyzeTokens).
    if (execSpecs.length > 0) unresolvedOperands = true;
  } else {
    return null;
  }
  // Brace expansion first (#112 review): a brace-expanding shell hands the
  // command one word per alternative, so every alternative is a real delete
  // target and has to be judged on its own. The operand shown in a refusal is
  // the expanded word — that is literally what the command receives. Where no
  // shell expands it (cmd /c, PowerShell) the words do not exist, so reading
  // them costs at most a refusal, never a missed delete.
  const expanded: string[] = [];
  for (const raw of targets) {
    for (const variant of expandBraces(raw)) if (!expanded.includes(variant)) expanded.push(variant);
  }
  targets = expanded;
  // PowerShell's delete operand is an expression or an array, not a path list —
  // inside `powershell -Command` that includes the `Remove-Item` aliases
  // (`rm`/`del`/`erase`/`rd`/`rmdir`) (#127 review). Outside that context those
  // words keep their POSIX/cmd meaning, so plain `rm` stays a plain delete.
  const powerShell = POWERSHELL_DELETE_VERBS.has(v)
    || (opts.powerShell === true && POWERSHELL_DELETE_ALIASES.has(v));
  // Non-recursive deletes are still deletes: the risk table above only escalates
  // recursive ones, while the bash delete gate judges every operand.
  return {
    recursive, targets, unresolvedOperands, label,
    ...(powerShell ? { powerShell: true } : {}),
    ...(operandsInFile ? { operandsInFile } : {}),
    ...(globCrossesDirectories ? { globCrossesDirectories: true } : {}),
  };
}

/** `git rm`'s pathspec list can be read from a file instead of the command line. */
const GIT_PATHSPEC_FROM_FILE = "--pathspec-from-file";

/** `xargs`'s own options that consume the next word (`-n 2`, `-I {}`, `-a list`). */
const XARGS_VALUE_OPTIONS = new Set([
  "-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a",
  "--max-args", "--max-procs", "--delimiter", "--replace", "--arg-file",
]);

/**
 * Whether a delete spec names operands ON THE COMMAND LINE — the ones a static
 * gate can judge. `xargs` is the case that matters (#125): it APPENDS stdin's
 * words to the ones written after the verb, so the written words are real
 * targets while a spec with no operand has only stdin's.
 */
function namesDeleteOperands(spec: DeleteSpec): boolean {
  return !spec.unresolvedOperands && spec.targets.length > 0;
}

/**
 * What `xargs` names (#125): the inner command's words — xargs's own options and
 * any wrapper in front of the real verb stripped — plus the delete spec that
 * verb has. ONE reading, shared by the classifier walk here and by the bash path
 * gate, so `xargs -n 2 rm -f .env` and `rm -f .env` cannot drift apart; the
 * operand reading itself stays `deleteSpecFor()`'s.
 */
function xargsReading(args: string[], powerShell?: boolean): { inner: string[]; spec: DeleteSpec | null } {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const o = args[i++];
    if (XARGS_VALUE_OPTIONS.has(o) && i < args.length) i++;
  }
  const inner = args.slice(i);
  if (inner.length === 0) return { inner, spec: null };
  const { rest } = skipPrefixes(inner);
  if (rest.length === 0) return { inner, spec: null };
  return { inner, spec: deleteSpecFor(basenameLower(rest[0]), rest.slice(1), rest, { powerShell }) };
}

/**
 * The bash path gate's view of one `xargs` command line (#125). Two answers:
 *  - `deletes`: the inner command is a delete verb at all;
 *  - `namesOperands`: it wrote operands on the command line. Those came to the
 *    gate through `scanDeleteTargets()` with `rm`'s own reading, so the command
 *    line owes no "not checked" line for them — exactly like `rm -f .env`.
 *    The words stdin appends are still not on the command line, and a verb with
 *    no operand at all has nothing but those.
 */
export function xargsDeleteReading(args: string[]): { deletes: boolean; namesOperands: boolean } {
  const { spec } = xargsReading(args);
  if (!spec) return { deletes: false, namesOperands: false };
  return { deletes: true, namesOperands: namesDeleteOperands(spec) };
}

/** git's global options, which come BEFORE the subcommand. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
/** The two of them that move where relative paths are read from. `--work-tree`
 *  is read like `-C`: both answer "which tree do these paths belong to", which is
 *  the only question every judgment below asks (#138 review 4). */
const GIT_DIR_OPTIONS = new Set(["-C", "--work-tree"]);

/**
 * The subcommand, its arguments, and the directory git was moved to.
 *
 * `-C` (and `--work-tree`) ACCUMULATE IN ORDER: `git -C a -C b rm -r .` reads the
 * pathspec against `a/b`, not against `b` — recording only the last one judged the
 * wrong directory, so a root-level delete under `a/b` could pass (#138 review 4).
 * An absolute value replaces the accumulated one, exactly as git does.
 */
function gitSubcommandArgs(args: string[]): { sub: string; rest: string[]; dir: string | null } {
  const rest = [...args];
  let dir: string | null = null;
  while (rest.length > 0 && rest[0].startsWith("-")) {
    const opt = rest.shift()!;
    const eq = opt.indexOf("=");
    const name = eq > 0 ? opt.slice(0, eq) : opt;
    if (!GIT_GLOBAL_VALUE_OPTIONS.has(name)) continue;
    const value = eq > 0 ? opt.slice(eq + 1) : rest.shift() ?? "";
    if (!GIT_DIR_OPTIONS.has(name) || !value) continue;
    dir = dir === null || isAbsolute(value) ? value : `${dir.replace(/[\\/]+$/, "")}/${value}`;
  }
  return { sub: (rest[0] ?? "").toLowerCase(), rest, dir };
}

function writeIntentForSimpleVerb(verb: string, args: string[]): WriteIntent | null {
  const v = verb.toLowerCase();
  if (v === "git") {
    // Find subcommand after global options.
    const { sub, rest } = gitSubcommandArgs(args);
    if (!sub) return "none";
    if (["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "grep", "shortlog", "describe", "fetch", "remote", "config", "tag", "branch"].includes(sub)) {
      if (sub === "branch" && rest.some((a) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--edit-description"].includes(a))) return "write";
      if (sub === "config" && rest.some((a) => ["--get", "--get-all", "--list", "-l"].includes(a))) return "none";
      if (sub === "tag" && rest.some((a) => ["-l", "--list", "-v", "--verify"].includes(a))) return "none";
      if (sub === "tag" && rest.length === 1) return "none";
      return "none";
    }
    return "write";
  }
  if (v === "tsc") {
    if (args.some((a) => a === "--noEmit" || a === "--noEmit=true")) return "none";
    return "write";
  }
  if (v === "ffprobe") return "none";
  if (v === "sed") {
    return args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place") ? "write" : "none";
  }
  if (["node", "nodejs", "python", "python3", "python2", "py", "deno", "bun", "ruby", "perl", "php", "tsx", "ts-node"].includes(v)) {
    if (args.some((a) => ["--version", "-v", "-V", "--help", "-h"].includes(a))) return "none";
    return "opaque";
  }
  if (v === "npm") return npmIntent(args);
  if (v === "yarn" || v === "pnpm") return npmIntent(args);
  if (v === "npx" || v === "bunx" || v === "pnpx") return "opaque";
  if (READ_ONLY_VERBS.has(v)) return "none";
  if (WRITE_VERBS.has(v)) return "write";
  return null;
}

function npmIntent(args: string[]): WriteIntent {
  const rest = args.filter((a) => !a.startsWith("-"));
  if (args.some((a) => a === "--version" || a === "-v")) return "none";
  if (rest.length === 0) return "write"; // bare npm/yarn/pnpm installs
  const sub = rest[0].toLowerCase();
  if (["ls", "list", "view", "info", "outdated", "audit", "why", "explain", "doctor", "help", "search", "root", "prefix", "bin", "config"].includes(sub)) return "none";
  if (["test", "t"].includes(sub)) return "none";
  if (sub === "run" || sub === "run-script") {
    const script = rest[1]?.toLowerCase() ?? "";
    if (READONLY_SCRIPTS.has(script)) return "none";
    return "write"; // unknown script (build etc.) may write
  }
  if (READONLY_SCRIPTS.has(sub)) return "none";
  return "write";
}

interface AnalyzeState {
  dangerous?: string;
  caution?: string;
  intent: WriteIntent;
  depth: number;
  ctx: Required<Pick<ActionContext, "workspaceRoot" | "home">>;
  home: string;
  hasSubshell: boolean;
  balanced: boolean;
  hasChain: boolean;
  unknownOutput: boolean;
  mtimePreserving: boolean;
  deletes: boolean;
  mayDelete: boolean;
  /** Inside a `powershell`/`pwsh -Command` string: `rm`/`del`/`erase`/`rd`/`rmdir`
   *  are `Remove-Item` aliases there (#127 review). */
  powerShell: boolean;
  /** The CURRENT segment's tokens → which characters were quoted (see
   *  `Tokenized.quoted`), null when the same word appears with different
   *  quoting. Kept only while `collectDelete` is installed (#127): the delete
   *  scan is the one reader that has to tell `'a,b'` from `a,b`. */
  quoteMasks?: ReadonlyMap<string, boolean[] | null>;
  /** Optional collector for the bash delete gate (#112): the same walk that
   *  classifies risk also hands back every delete operand it saw. */
  collectDelete?: (spec: DeleteSpec, cwd: string | null) => void;
}

/** Run `body` with the PowerShell-context flag set, then restore it (the walk is
 *  a synchronous DFS, so save/restore is enough). */
function withPowerShell(state: AnalyzeState, value: boolean, body: () => void): void {
  const prev = state.powerShell;
  state.powerShell = value;
  try { body(); } finally { state.powerShell = prev; }
}

function bumpIntent(state: AnalyzeState, intent: WriteIntent): void {
  if (intent === "write") state.intent = "write";
  else if (intent === "opaque" && state.intent !== "write") state.intent = "opaque";
}

function analyzeDelete(spec: DeleteSpec, cwd: string | null, state: AnalyzeState): void {
  if (spec.unresolvedOperands || spec.targets.length === 0) {
    const reason = `recursive delete (${spec.label}) with unresolved operands`;
    if (!state.dangerous) state.dangerous = reason;
    return;
  }
  let risky: TargetRisk | null = null;
  let resolvedAll: TargetRisk[] = [];
  for (const raw of spec.targets) {
    const risk = riskTarget(raw, cwd, state.ctx);
    resolvedAll.push(risk);
    if (["system", "sensitive", "home", "outside", "unresolved"].includes(risk.zone)) { risky = risk; break; }
  }
  if (risky) {
    const where = risky.path ?? risky.raw;
    const reason = risky.zone === "unresolved"
      ? `recursive delete (${spec.label}) with unresolved target: ${risky.raw}`
      : `recursive delete (${spec.label}) targeting ${risky.zone}: ${where}`;
    if (!state.dangerous) state.dangerous = reason;
    return;
  }
  // All targets inside workspace / explicitly allowed write roots.
  if (!state.caution) state.caution = insideWorkspaceCaution(spec, resolvedAll);
}

/**
 * The "inside workspace" caution line, with what was judged. A PowerShell operand
 * is routinely an expression (`-Path (Join-Path (Get-Location) dist)`), and the
 * tokenizer hands that over as the fragments `(Join-Path`, `(Get-Location)`,
 * `dist)` — printing them read as three paths the gate had checked. The JUDGMENT
 * is unchanged here (those fragments are still classified as before, and the
 * delete scan reports the expression as unverified on its own); only the wording
 * stops quoting fragments (#112 group 1).
 */
function insideWorkspaceCaution(spec: DeleteSpec, resolved: TargetRisk[]): string {
  const head = `recursive delete (${spec.label}) inside workspace`;
  if (spec.powerShell === true && spec.targets.some(isPowerShellExpression)) {
    return `${head}（PowerShell 表达式操作数，未逐个列出）`;
  }
  return `${head}: ${resolved.map((r) => r.path ?? r.raw).join(", ")}`;
}

function analyzeTokens(tokensIn: string[], cwd: string | null, state: AnalyzeState, opts: { unresolvedOperands?: boolean } = {}): string | null {
  if (state.depth > 6 || tokensIn.length === 0) return cwd;
  state.depth++;
  try {
    const { rest } = skipPrefixes(tokensIn);
    if (rest.length === 0) return cwd;
    const head = basenameLower(rest[0]);
    const args = rest.slice(1);

    // cd / Set-Location / Push-Location / chdir — track cwd for following segments.
    if (["cd", "chdir", "set-location", "push-location", "sl", "ch"].includes(head)) {
      const dirArgs = args.filter((a) => !a.startsWith("-") && !/^\/d$/i.test(a));
      if (dirArgs.length === 0) return state.home;
      const expanded = expandTarget(dirArgs[0], state.home);
      if (expanded.unresolved || !expanded.path) return null;
      if (isAbsolute(expanded.path)) return expanded.path;
      return cwd ? resolve(cwd, expanded.path) : null;
    }

    // Wrappers: analyze the inner command (and keep write intent). The
    // PowerShell-context flag is set per wrapper so `rm`/`del`/… are read as
    // Remove-Item aliases only inside a PowerShell string (#127 review).
    if ((head === "cmd" || head === "cmd.exe") && args.some((a) => /^\/[ck]$/i.test(a))) {
      const idx = args.findIndex((a) => /^\/[ck]$/i.test(a));
      const inner = args.slice(idx + 1).join(" ");
      withPowerShell(state, false, () => analyzeString(inner, cwd, state));
      return cwd;
    }
    if ((head === "powershell" || head === "pwsh") && args.some((a) => /^-(?:command|cmd|c)$/i.test(a) || /^-(?:command|cmd)$/i.test(a))) {
      const idx = args.findIndex((a) => /^-(?:command|cmd|c)$/i.test(a));
      withPowerShell(state, true, () => analyzeString(args.slice(idx + 1).join(" "), cwd, state));
      return cwd;
    }
    if (["bash", "sh", "zsh", "dash", "ksh", "fish"].includes(head)) {
      const ci = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (ci >= 0 && args[ci + 1] !== undefined) {
        withPowerShell(state, false, () => analyzeString(args[ci + 1], cwd, state));
        return cwd;
      }
    }
    if (head === "xargs") {
      const { inner, spec: innerSpec } = xargsReading(args, state.powerShell);
      if (inner.length === 0) return cwd;
      // #125: operands WRITTEN after the delete verb are delete targets in their
      // own right — xargs appends stdin's words, it does not replace them — so
      // they go to the gate exactly like `rm`'s. A spec with no operand has only
      // stdin's words, and those stay on the gap ledger.
      if (innerSpec && namesDeleteOperands(innerSpec) && state.collectDelete) state.collectDelete(innerSpec, cwd);
      // stdin-derived targets are unknown: recursive deletes via xargs fail closed.
      if (innerSpec?.recursive) { analyzeDelete({ ...innerSpec, unresolvedOperands: true }, cwd, state); return cwd; }
      analyzeTokens(inner, cwd, state, { unresolvedOperands: true });
      return cwd;
    }

    // File write intent for this command.
    {
      const wi = writeIntentForSimpleVerb(head, args);
      if (wi) {
        bumpIntent(state, wi);
        if (wi !== "none") {
          if (KNOWN_OUTPUT_VERBS.has(head)) {
            // Literal operands only: any expansion/glob makes output attribution unknown.
            if (args.some((a) => /[$*?[\]`~%]/.test(a))) state.unknownOutput = true;
          } else {
            state.unknownOutput = true;
          }
          if (MTIME_PRESERVING_VERBS.has(head)) state.mtimePreserving = true;
          if (head === "cp" || head === "copy") {
            if (args.some((a) => /^-[^-]*[pa]/.test(a) || a === "--preserve" || a.startsWith("--preserve=") || a === "--archive")) state.mtimePreserving = true;
          }
          if (MOVE_VERBS.has(head)) state.mayDelete = true;
          if (head === "git" && GIT_MAY_DELETE_SUBS.has(gitSubcommandArgs(args).sub)) state.mayDelete = true;
        }
      }
      else if (!READ_ONLY_VERBS.has(head)) {
        // Unknown verb: with a redirect/known write intent its side writes are opaque.
        state.unknownOutput = true;
      }
    }

    // Recursive deletes and path risk.
    const spec = deleteSpecFor(head, args, rest, { powerShell: state.powerShell });
    if (spec) {
      // Words that only arrive at run time (stdin's) stay on the gap ledger —
      // one record per construct instead of a second ledger; the literal
      // operands of an `xargs` delete were collected in the branch above (#125).
      // `find -exec` is collected anyway:
      // its start directory (or, under `-maxdepth 1`, its `-name`/`-iname`
      // pattern) IS on the command line, only the inner operands are not (#125),
      // and those are the words judgeBashDeletePath() sees.
      if (state.collectDelete && !opts.unresolvedOperands) state.collectDelete(spec, cwd);
      if (spec.recursive) analyzeDelete(opts.unresolvedOperands ? { ...spec, unresolvedOperands: true } : spec, cwd, state);
    }
    if (DELETE_VERBS.has(head.toLowerCase()) || (head.toLowerCase() === "find" && findDeletesOwn(args))) {
      bumpIntent(state, "write");
      state.deletes = true;
      state.unknownOutput = true;
    }
    return cwd;
  } finally {
    state.depth--;
  }
}

/** One segment's quoting map for the delete scan (#127): token text → which of
 *  its characters were quoted. Only tokens that hold a comma can ever need it;
 *  a word written twice with different quoting becomes null ("do not know"),
 *  which the splitter reads the fail-closed way. */
function quoteMasksOf(t: Tokenized): ReadonlyMap<string, boolean[] | null> {
  const masks = new Map<string, boolean[] | null>();
  for (let i = 0; i < t.tokens.length; i++) {
    const text = t.tokens[i];
    if (!text.includes(",")) continue;
    masks.set(text, masks.has(text) ? null : (t.quoted[i] ?? []));
  }
  return masks;
}

function analyzeString(command: string, cwd: string | null, state: AnalyzeState): void {
  if (!command || state.depth > 6) return;
  const split = splitTopLevel(command);
  if (!split.balanced) state.balanced = false;
  if (split.hasSubshell) state.hasSubshell = true;
  if (split.segments.length > 1) state.hasChain = true;
  let cur = cwd;
  for (const seg of split.segments) {
    const t = tokenizeSegment(seg);
    if (t.hasSubshell) state.hasSubshell = true;
    if (t.redirects.length > 0) {
      if (state.intent !== "write") bumpIntent(state, "write");
      if (t.redirects.some((r) => /[$*?[\]`~%]/.test(r))) state.unknownOutput = true;
    }
    // Only the delete scan needs to tell a quoted comma from an array comma.
    if (state.collectDelete) state.quoteMasks = quoteMasksOf(t);
    cur = analyzeTokens(t.tokens, cur, state);
  }
}

/** Fresh analysis state — shared by the risk analysis and the delete-target scan. */
function initialState(ctx: ActionContext): { state: AnalyzeState; startCwd: string } {
  const workspaceRoot = ctx.workspaceRoot ?? getSelectedWorkspace() ?? getWorkspaceRoot();
  const home = ctx.home ?? homedir();
  // Paths passed to spawn() resolve relative cwd against process.cwd(); mirror
  // that here so classification matches the directory bash actually runs in.
  const startCwd = ctx.cwd
    ? (isAbsolute(ctx.cwd) ? ctx.cwd : resolve(process.cwd(), ctx.cwd))
    : workspaceRoot;
  const state: AnalyzeState = {
    intent: "none", depth: 0, ctx: { workspaceRoot, home }, home,
    hasSubshell: false, balanced: true, hasChain: false, unknownOutput: false, mtimePreserving: false, deletes: false, mayDelete: false,
    powerShell: false,
  };
  return { state, startCwd };
}

/** Analyze a shell command string for recursive-delete path risk and write intent. */
export function analyzeCommandActions(command: string, ctx: ActionContext = {}): ActionAnalysis {
  const { state, startCwd } = initialState(ctx);
  analyzeString(command, startCwd, state);
  if (state.hasSubshell && state.intent === "none") state.intent = "opaque";
  let snapshotMode: SnapshotMode;
  if (state.intent === "none") snapshotMode = "none";
  else if (state.deletes || state.mayDelete || state.hasSubshell || !state.balanced) snapshotMode = "before-after";
  else if (!state.hasChain && !state.unknownOutput) snapshotMode = "none";
  else if (state.mtimePreserving) snapshotMode = "before-after";
  else snapshotMode = "post-only";
  return {
    ...(state.dangerous ? { dangerous: state.dangerous } : {}),
    ...(state.caution ? { caution: state.caution } : {}),
    writeIntent: state.intent,
    snapshotMode,
  };
}

/** True when `path` IS a workspace root (the tree itself, not something in it). */
function isWorkspaceRootPath(path: string): boolean {
  const target = canonicalPath(path).replace(/[\\/]+/g, "/").toLowerCase();
  for (const root of [getWorkspaceRoot(), getSelectedWorkspace()]) {
    if (!root) continue;
    if (target === canonicalPath(root).replace(/[\\/]+/g, "/").toLowerCase()) return true;
  }
  return false;
}

/** One delete operand, as the static gate can read it. */
interface DeleteTarget {
  /** The deleting command as written (`rm`, `rd`, `del`, `remove-item`, `find`,
   *  `git clean` …) — used in the refusal. */
  verb: string;
  /** The operand as written on the command line (used in the refusal). For a
   *  `find` delete it is every word the clause acts on: `<start>/<pattern>` when
   *  the expression confines the match to the start directory's own entries,
   *  otherwise the start directory. */
  raw: string;
  /** Absolute path the deletion resolves to; for a glob, its static prefix. */
  path?: string;
  recursive: boolean;
  /** `path` is a wildcard's static prefix, not the operand itself. */
  glob: boolean;
  /** The wildcard matches every entry under `path` (`*`, `*.*`, `.*`). */
  matchesAll: boolean;
  /** Windows drive/UNC path seen from POSIX (never inside the workspace). */
  foreign?: boolean;
  /** 口径 C: this wildcard can delete the named `.env.<x>` file (`*.tmp` →
   *  `.env.tmp`). The gate turns it into needs-approval; only commands whose `*`
   *  matches dot-files get it (`find -name`, PowerShell, cmd — never bash `rm`). */
  envWildcard?: string;
  /** `path` is the wildcard's static prefix and nothing more (the narrowed glob
   *  at the workspace root, which is not judged as a delete target on its own). */
  prefixOnly?: boolean;
}

interface DeleteTargetScan {
  targets: DeleteTarget[];
  /** Delete operands written as wildcards — the matched FILES are still not on
   *  the command line, so the gate keeps its glob gap for every one of them.
   *  A `find` pattern is NOT listed: that construct already prints its own gap
   *  line saying the matched files are not on the command line (#125 step 2). */
  globs: string[];
  /** Deletions the static gate could not judge — the `[delete-gate]` line. */
  unverified: string[];
}

/**
 * THE delete-operand extraction (issue #112): every delete the command line
 * names, with its static reading — the literal path, or the prefix a wildcard
 * starts from. The recursive-delete risk table above and the bash path gate both
 * consume this, so `rm -rf node_modules/*` is read one way only, and the gate
 * feeds `judgeBashDeletePath()` instead of re-deriving a second list.
 *
 * `find` reports the words its delete acts on (#125): `<start>/<pattern>` when a
 * `-name`/`-iname` pattern is written AND the expression confines the match to the
 * start directory's own entries (`-maxdepth 1`, plain conjunction) — then
 * `find . -maxdepth 1 -name '*.tmp' -delete` names `rm -f ./*.tmp`, guarded names
 * included (口径 C: a wildcard that can reach `.env.*` is flagged for
 * needs-approval on top of that word — `rm`'s `*` does not match dot-files, find's
 * `-name` does). Otherwise it reports the START directory, which is what the delete
 * reaches: `-name` matches a basename at any depth, so `find . -name '*.tmp'
 * -delete` without `-maxdepth 1` walks `node_modules`/`.git`/`.orbloop` and is
 * judged at the root (#125 review). Only the inner operands of `-exec` (`{}`,
 * stdin) are runtime data.
 *
 * `xargs rm` is reported when the delete verb NAMES its operands (#125) — those
 * words are on the command line and are judged exactly like `rm`'s, xargs's own
 * options stripped. Only a verb with no operand has nothing but stdin's words,
 * and those are left to the gate's gap line (one record, not a second ledger).
 * Scripts (`sh clean.sh`, `npm run clean`) and other commands that may delete
 * from code the command line does not show are out of scope for the same reason.
 */
export function scanDeleteTargets(command: string, ctx: ActionContext = {}): DeleteTargetScan {
  const scan: DeleteTargetScan = { targets: [], globs: [], unverified: [] };
  if (!command || !command.trim()) return scan;
  const { state, startCwd } = initialState(ctx);
  state.collectDelete = (spec: DeleteSpec, cwd: string | null): void => {
    // PowerShell delete verbs (#125, #127): `Remove-Item -Path (Join-Path …)`,
    // `Remove-Item $env:X`, `Get-ChildItem … | Remove-Item` and — inside a
    // PowerShell string — the aliases `rm`/`del`/`erase`/`rd`/`rmdir` hand the
    // verb a runtime expression (or nothing) instead of a path list. Reading the
    // tokenizer's fragments (`(Join-Path`, `x)`, `sub`) as in-workspace literal
    // paths claims a check that never happened — a fragment ending in `.git)`
    // then reads as allowed, which is worse than saying "unverified".
    const ps = spec.powerShell === true;
    // The operand list is in a FILE (`git rm --pathspec-from-file`): "0 targets,
    // 0 gaps" was read as "nothing to check" while git deletes every path the file
    // names — the gate has to say it cannot see them (#138 review 2).
    if (spec.operandsInFile) {
      scan.unverified.push(`${spec.label}：目标列表来自 ${spec.operandsInFile} 指向的文件（文件里的路径不在命令行上），删除目标未验证`);
    } else if (ps && spec.targets.length === 0) {
      scan.unverified.push(`${spec.label}：命令行上没有目标（管道/运行时产生），删除目标未验证`);
    }
    if (spec.targets.length === 0) return;
    for (const raw of spec.targets) {
      // The comma split comes FIRST (#127 review): PowerShell's comma operator
      // builds an array, and `(Join-Path 'sub' 'x'),node_modules` tokenizes into
      // ONE word — judging that whole word as an expression dropped the
      // `node_modules` riding along in it. Only a PowerShell operand is split: in
      // POSIX/cmd a comma is an ordinary file-name character. The split is also
      // quote-aware (#127 follow-up): `Remove-Item 'logs,node_modules'` is ONE
      // path, so a comma inside a quoted span (or inside parentheses) is not a
      // separator — see `powerShellWords()`.
      const words = ps ? powerShellWords(raw, state.quoteMasks) : [raw];
      if (!words) {
        scan.unverified.push(`${spec.label}：操作数 ${raw} 的括号不配对，删除目标未验证`);
        continue;
      }
      for (const word of words) {
        // One expression operand is unverified ON ITS OWN: the other operands are
        // still literal and still judged, so `… (Join-Path 'sub' 'x'), node_modules`
        // keeps judging `node_modules` instead of dropping the whole spec.
        if (ps && isPowerShellExpression(word)) {
          scan.unverified.push(`${spec.label}：操作数是 PowerShell 表达式（${word}），删除目标未验证`);
          continue;
        }
        const op = staticOperand(word, cwd, state.home);
        if (op.unresolved || !op.path) {
          scan.unverified.push(`${spec.label}：${op.unresolved ?? `无法判定 ${word}`}`);
          continue;
        }
        // A `find` pattern reaches here as a composed glob (`./.env*`); its
        // "matched files are not on the command line" is already said by the
        // find gap line, and two lines for one construct read as two unchecked
        // things (#125 step 2).
        if (op.glob && spec.label !== "find") scan.globs.push(word);
        // 口径 C: a wildcard that can land on `.env.<x>` is not silently allowed —
        // but only where the command's `*` matches dot-files at all.
        const envWildcard = envDotNameMatchesDotFiles(spec) ? op.envDotName : undefined;
        // Only a NARROWED glob at the workspace root stays allowed (`rm -f *.log`,
        // the #112 decision): it matches ordinary entries of the writable root.
        // Everything else over the root is judged — `*`, `*/`, `*/*.log`,
        // `[a-z]*`, `*modules`, and any glob that resolves to a guarded name. A
        // command whose wildcards cross directories (git pathspec) never gets the
        // allowance: `git rm '*.ts'` removes `src/deep.ts` too (#138 review 1).
        if (op.glob && op.narrowed && !spec.globCrossesDirectories && isWorkspaceRootPath(op.path)) {
          // …unless it can hit `.env.<x>`: the root is only the wildcard's static
          // prefix here, so the gate is handed the verdict without a path judgment.
          if (!envWildcard) continue;
          scan.targets.push({
            verb: spec.label, raw: word, path: op.path, recursive: spec.recursive,
            glob: true, matchesAll: false, envWildcard, prefixOnly: true,
          });
          continue;
        }
        scan.targets.push({
          verb: spec.label, raw: word, path: op.path, recursive: spec.recursive,
          glob: op.glob, matchesAll: op.matchesAll,
          ...(op.foreign ? { foreign: true } : {}),
          ...(envWildcard ? { envWildcard } : {}),
        });
      }
    }
  };
  analyzeString(command, startCwd, state);
  return scan;
}

/** Precise "may write files" answer used to gate directory snapshots. */
export function commandWriteIntent(command: string): WriteIntent {
  if (!command || !command.trim()) return "none";
  return analyzeCommandActions(command).writeIntent;
}

/** Snapshot strategy for a bash command (see ActionAnalysis.snapshotMode). */
export function commandSnapshotMode(command: string): SnapshotMode {
  if (!command || !command.trim()) return "none";
  return analyzeCommandActions(command).snapshotMode;
}
