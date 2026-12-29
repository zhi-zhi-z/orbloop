// =============================================================================
// Exit-code & pipeline semantics for orbloop:bash (issue #60)
// =============================================================================
//
// ONE RULE, ONE PLACE: the shell reports exactly one status; interpretExit() is
// the only code allowed to say what that status means for `success`. probe
// detection and pipefail must never be decided separately — the previous draft
// judged "is this a probe?" on the last segment while pipefail moved the status
// to the first failing segment, so `grep … | head -5` was still reported as a
// failure. The rules below are mutually consistent, and the shape they need is
// derived once by analyzeCommand().
//
//  1. STATEMENTS. `;`, `&&`, `||`, `&` and newlines end a statement; only the
//     last statement's status reaches us. A `;`-chained command line is NOT a
//     pipeline — nothing about it may be treated as one.
//  2. PIPELINES. `|` inside a statement joins segments. The tool runs the
//     script with `set -o pipefail` (bash) whenever the last statement is a
//     pipeline, so the status belongs to the FIRST FAILING segment instead of
//     only the last one. That is the only reason `node crashed.js | tail -3`
//     (which used to look like exit 0) can be reported as a failure at all.
//  3. PROBE PIPELINES. A statement is a probe when its segments are only probe
//     programs (grep/rg/diff/cmp/test/findstr/…) plus transparent filters
//     (head/tail/wc/sort/…). In that shape a status of 1 can only mean "the
//     answer is no", and pipefail does not change that reading, because the
//     filters cannot produce exit 1 on their own. Examples:
//       `grep -c x file`            → probe (1 segment)        exit 1 = no match
//       `grep x file | head -5`     → probe (grep + filter)    exit 1 = no match
//       `node build.js | grep err`  → NOT a probe (node fails) exit 1 = failure
//     The last example is the deliberate boundary: one non-filter segment that
//     can genuinely fail disqualifies the exemption, so a crashing build cannot
//     hide behind a grep in the pipeline.
//  4. SIGPIPE. Status 141 (128+13) in a pipeline is benign: the downstream
//     reader (`head`) closed the pipe and the producer was killed for writing.
//  5. CRASHES. A crash signature (Node `Node.js vX.Y.Z`, python
//     `Traceback (most recent call last)`) in the combined output of a command
//     whose head program is a runtime is a failure even when the status is 0 —
//     a swallowed stack trace must never be shown as success. The runtime check
//     is what keeps `cat crash.log` (a log that merely DOES mention a
//     traceback) from being marked failed.
//  6. declaredExpectedCodes (the model's `expectedExitCodes`) is ANNOTATION
//     ONLY: it is echoed next to the status. It never flips `success`. The tool
//     layer has no audit sink, and letting untrusted model input silence a
//     failure is exactly the kind of "silent success" this issue is about.
// =============================================================================

/** Programs whose exit 1 means "no match / no difference" — a negative answer. */
const PROBE_PROGRAMS = new Set([
  "grep", "egrep", "fgrep", "rg", "ripgrep", "ag", "ack", "ack-grep",
  "diff", "cmp", "test", "[", "findstr",
]);

/** Programs that only reshape a stream; they cannot legitimately exit 1. */
const FILTER_PROGRAMS = new Set([
  "head", "tail", "wc", "cat", "sort", "uniq", "cut", "tr", "sed", "awk",
  "tee", "column", "nl", "more", "less", "paste", "rev", "tac",
]);

/** Runtimes whose fatal errors print the stack signatures in rule 5. */
const RUNTIME_PROGRAMS = new Set([
  "node", "nodejs", "npm", "npx", "pnpm", "yarn", "bun", "deno",
  "tsx", "ts-node", "python", "python2", "python3", "py",
  "pytest", "jest", "vitest", "mocha",
]);

/** Wrapper words that precede the real program in a segment. */
const PROGRAM_WRAPPERS = new Set([
  "command", "builtin", "exec", "env", "sudo", "doas", "time", "nohup", "nice", "stdbuf",
]);

/** Shell status for "killed by SIGPIPE" (128 + 13). */
const SIGPIPE_EXIT_CODE = 141;

const CRASH_SIGNATURES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|\n)Node\.js v\d+\.\d+/, label: "Node.js fatal-error footer (\"Node.js vX.Y.Z\")" },
  { pattern: /(?:^|\n)\s+at [^\n]*\(?node:internal\//, label: "Node.js internal stack frame" },
  { pattern: /Traceback \(most recent call last\):/, label: "python traceback" },
  { pattern: /(?:^|\n)Fatal Python error:/, label: "python fatal error" },
];

const CRASH_SCAN_LIMIT = 400_000;

/** Tokenise a pipeline segment, keeping quoted strings together. */
function tokens(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
}

/**
 * The program a segment actually runs: leading `VAR=value` assignments,
 * wrappers (`sudo`, `env`, `time`, …), grouping punctuation and directories are
 * stripped; `.exe`/`.cmd` suffixes are dropped so Windows paths classify the
 * same as a bare command name.
 */
export function firstProgram(segment: string): string {
  for (const raw of tokens(segment)) {
    const t = raw.replace(/^["']|["']$/g, "");
    if (!t) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !/[\\/]/.test(t)) continue; // VAR=value
    const cleaned = t.replace(/^[(!{]+/, "");
    if (!cleaned) continue;
    if (cleaned.startsWith("#")) return ""; // a comment, not a program
    const base = cleaned.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
    if (!base) continue;
    if (PROGRAM_WRAPPERS.has(base)) continue;
    return base;
  }
  return "";
}

/**
 * Split a command line into statements and, inside each statement, into `|`
 * pipeline segments. `;`, `&&`, `||`, `&` and newlines end a statement; quoting
 * and redirections (`2>&1`, `&>file`) are respected so they are not mistaken
 * for separators. Exported because the path gate (bash-path-gate.ts) must split
 * the line exactly the way the exit-code rules do — two shell parsers would
 * drift.
 */
export function parseStatements(cmd: string): string[][] {
  const statements: string[][] = [];
  let segments: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const endSegment = (): void => { segments.push(cur); cur = ""; };
  const endStatement = (): void => {
    endSegment();
    const kept = segments.filter((s) => s.trim().length > 0);
    if (kept.length > 0) statements.push(kept);
    segments = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "\\") { cur += ch + (cmd[i + 1] ?? ""); i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; cur += ch; continue; }
    if (ch === "|") {
      if (cmd[i + 1] === "|") { endStatement(); i++; continue; }
      endSegment();
      continue;
    }
    if (ch === "&") {
      const prev = cur.replace(/\s+$/, "").slice(-1);
      const next = cmd[i + 1];
      if (prev === ">" || prev === "<" || next === ">") { cur += ch; continue; } // 2>&1, &>file
      if (next === "&") i++;
      endStatement();
      continue;
    }
    if (ch === ";" || ch === "\n") { endStatement(); continue; }
    cur += ch;
  }
  endStatement();
  return statements;
}

export interface CommandShape {
  /** How many statements the line has (only the last one's status is reported). */
  statementCount: number;
  /** Pipeline segments of the last statement. */
  segments: string[];
  /** Program of each segment of the last statement. */
  programs: string[];
  /** True only when the last statement is a real `|` pipeline (>= 2 segments). */
  isPipeline: boolean;
  /** True when the last statement's segments are all probe programs / filters. */
  isProbe: boolean;
  /** Program at the head of the last statement (`""` when unknown). */
  headProgram: string;
}

/** Derive the (single) shape every exit-code decision is based on. */
export function analyzeCommand(cmd: string): CommandShape {
  const statements = parseStatements(cmd);
  const last = statements.length > 0 ? statements[statements.length - 1] : [cmd];
  const programs = last.map(firstProgram);
  const isPipeline = last.length > 1;
  const hasProbe = programs.some((p) => PROBE_PROGRAMS.has(p));
  const restAreFilters = programs.every((p) => PROBE_PROGRAMS.has(p) || FILTER_PROGRAMS.has(p));
  return {
    statementCount: statements.length,
    segments: last,
    programs,
    isPipeline,
    isProbe: hasProbe && restAreFilters,
    headProgram: programs[0] ?? "",
  };
}

export type ExitVerdict =
  | { kind: "ok" }
  | { kind: "probe-negative" }
  | { kind: "sigpipe" }
  | { kind: "failure" };

/**
 * The ONLY place that decides what a status means. `success` must be derived
 * from this verdict, so a probe exemption and pipefail can never disagree.
 */
export function interpretExit(shape: CommandShape, exitCode: number): ExitVerdict {
  if (exitCode === 0) return { kind: "ok" };
  if (exitCode === SIGPIPE_EXIT_CODE && shape.isPipeline) return { kind: "sigpipe" };
  if (exitCode === 1 && shape.isProbe) return { kind: "probe-negative" };
  return { kind: "failure" };
}

/** Crash signature in a command's own output, or null. */
export function detectCrashSignature(text: string): string | null {
  // Stacks sit at the end of the output, so a bounded tail is the right window.
  const scan = text.length > CRASH_SCAN_LIMIT ? text.slice(-CRASH_SCAN_LIMIT) : text;
  for (const { pattern, label } of CRASH_SIGNATURES) {
    if (pattern.test(scan)) return label;
  }
  return null;
}

/** True when the command's head program is a runtime that prints crash stacks. */
export function isRuntimeHead(shape: CommandShape): boolean {
  return RUNTIME_PROGRAMS.has(shape.headProgram);
}

/** `expectedExitCodes` accepts "1,2", [1,2] or "1 2"; anything else is dropped. */
export function parseExitCodeList(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  const text = Array.isArray(raw) ? raw.join(",") : String(raw);
  return text.split(/[,，;；\s]+/).map((s) => s.trim()).filter(Boolean)
    .map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    .slice(0, 8);
}
