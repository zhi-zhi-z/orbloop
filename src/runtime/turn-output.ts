// =============================================================================
// Turn output guarantee (issue #99).
//
// A trial turn spent every reply on tool calls and said not one word to the
// user: 9 of 11 model replies were `finishReason: "tool_calls"` with an empty
// body, the screen carried only `Working...` and tool boxes, and the turn ended
// on `Saved · orbloop continue …` — which reads like a conclusion.
//
// The gap is in the OUTPUT layer, not in the recovery layer:
//   * `isEmptyCompletion()` (#57) requires "no text AND no tool call", so
//     "no text WITH tool calls" fell through every gate — nothing corrected it
//     and nothing told the user;
//   * a step that only calls tools prints nothing of its own (text reaches the
//     screen solely through `onTextDelta`), so a silent chain is byte-silent
//     until `Saved`.
//
// Two LOCAL guarantees live here — no model call, nothing added to the prompt:
//   1. a turn that ends with no body byte still gets ONE fixed line plus the
//      turn's own numbers, on every exit path (normal end, step/budget stop,
//      empty-reply hard stop, give-up after error recovery, interrupt, loop
//      stop), and the same text is logged for the transcript;
//   2. a chain of N consecutive silent steps gets ONE line saying which tool is
//      running on what, the current todo, and what the previous result was; N is
//      configurable (`ORBLOOP_SILENT_STEP_NOTICE`, default 3) and 0 turns it off.
//
// Copy is composed once and handed to both surfaces (terminal via `systemLine`,
// desktop chat via `errToChat`) — the rule #93/#97 settled: a notice routed
// only to the engine sink disappears from the CLI, where there is no sink.
// =============================================================================

import { normalizePendingToolName } from "./turn-limits.js";

/** Consecutive silent steps between two status lines when nothing overrides it. */
export const SILENT_STEP_DEFAULT = 3;

/** Env key for the silent-step threshold (`0` = no status lines at all). */
export const SILENT_STEP_ENV = "ORBLOOP_SILENT_STEP_NOTICE";

/** How much of a tool result's first line the notices keep (one screen line). */
const MAX_FIRST_LINE = 120;

/** Why the turn's loop ended. Every `break` in queryLoop sets one of these. */
export type TurnExitKind =
  | "completed"
  | "limit"
  | "empty_completion"
  | "error"
  | "interrupted"
  | "loop_detected";

/** Last tool result of the turn, reduced to what a one-line notice may show. */
export interface LastToolResult {
  /** Tool name without its `orbloop:` / `orbloop_` namespace. */
  name: string;
  success: boolean;
  /** First non-empty line of the output (of the error when it failed). */
  firstLine: string;
}

/**
 * Steps between two silent-step notices. `0` disables the notice; an unset,
 * empty, non-numeric or negative value is not a threshold and falls back to the
 * default; a fractional value is rounded down so N is always a whole step count.
 */
export function silentStepThreshold(env: Record<string, string | undefined> = process.env): number {
  const raw = env[SILENT_STEP_ENV];
  if (raw === undefined || raw.trim() === "") return SILENT_STEP_DEFAULT;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return SILENT_STEP_DEFAULT;
  return Math.floor(n);
}

/**
 * True on the N-th, 2N-th… consecutive silent step — one line per N steps, not
 * one line per step: a 12-step silent chain must not become a wall of notices.
 */
export function shouldAnnounceSilentStep(silentSteps: number, threshold: number): boolean {
  return threshold > 0 && silentSteps > 0 && silentSteps % threshold === 0;
}

/** First non-empty line of a tool result, trimmed and capped for one screen line. */
export function firstLineOf(text: unknown, max = MAX_FIRST_LINE): string {
  const raw = String(text ?? "");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
  }
  return "";
}

/** One call as the notices describe it: the tool plus the argument it aims at. */
export interface ToolCallSummary {
  name: string;
  args?: unknown;
}

/**
 * The argument that says WHAT a call is aimed at, so ten `webfetch` steps do not
 * read as ten identical lines: `read src/a.ts`, `webfetch https://…`,
 * `bash git status`. Priority keys first, then the first string argument; control
 * bytes are flattened (the value is model input and may carry them) and the
 * result is capped to one short phrase.
 */
export function toolTarget(args: unknown, max = 60): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const rec = args as Record<string, unknown>;
  const preferred = ["path", "file_path", "file", "url", "query", "pattern", "command", "cmd", "prompt", "text", "id"];
  let value = "";
  for (const key of preferred) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) { value = v; break; }
  }
  if (!value) {
    for (const v of Object.values(rec)) {
      if (typeof v === "string" && v.trim()) { value = v; break; }
    }
  }
  const clean = value.replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Tool calls as they read to a user: `orbloop:bash` → `bash git status`. */
export function displayToolCalls(calls: readonly ToolCallSummary[], max = 3): string {
  const parts = calls.slice(0, max).map((call) => {
    const name = normalizePendingToolName(call.name ?? "");
    const target = toolTarget(call.args);
    return target ? `${name} ${target}` : name;
  }).filter((part) => part.trim());
  if (parts.length === 0) return "工具";
  return `${parts.join("、")}${calls.length > max ? "…" : ""}`;
}

function describeResult(result: LastToolResult | null | undefined, label: string): string {
  if (!result) return "";
  const state = result.success ? "成功" : "失败";
  const text = result.firstLine ? `「${result.firstLine}」` : "（无输出）";
  return `；${label}（${result.name} ${state}）：${text}`;
}

/**
 * One line inserted while a tool chain keeps running without speaking: which
 * tool is about to run on what, the todo it is presumably serving, and what the
 * previous result was — the four facts a `Working...` spinner never carried.
 * (#99 asked for "在试什么" and named 当前 todo 项 as one of the data sources.)
 */
export function silentStepNotice(p: {
  /** Loop step this batch belongs to (1-based). */
  step: number;
  /** Consecutive steps with no body text, this one included. */
  silentSteps: number;
  /** Calls this step is about to run. */
  calls: readonly ToolCallSummary[];
  /** The in-progress (or next pending) todo item, when there is one. */
  todo?: string | null;
  lastResult?: LastToolResult | null;
}): string {
  const todo = (p.todo ?? "").trim();
  const todoPart = todo ? `；当前待办：${todo.length > 60 ? `${todo.slice(0, 60)}…` : todo}` : "";
  return `连续 ${p.silentSteps} 步没有正文：第 ${p.step} 步正在执行 ${displayToolCalls(p.calls)}${todoPart}${describeResult(p.lastResult, "上一条结果")}。这不是卡住，工具结果仍在进入上下文。`;
}

/** What each exit path says about itself in the close-out line. */
const EXIT_CLAUSE: Record<TurnExitKind, string> = {
  completed: "本轮正常结束，但最后一步只有工具调用、没有正文",
  limit: "本轮被步数/预算上限停下",
  empty_completion: "本轮因连续空回复被硬停",
  error: "本轮在错误恢复失败后放弃",
  interrupted: "本轮被中断",
  loop_detected: "本轮因重复调用被判定为死循环而停下",
};

/**
 * The fixed line a turn gets when it produced no body byte at all. It carries
 * the turn's own numbers (steps, tool calls, the last result's first line) and
 * the exit reason, so `Saved` can never again be the last thing a silent turn
 * says. Composed from arguments only — deterministic, no state, no model call.
 */
export function noBodyTurnNotice(p: {
  steps: number;
  llmCalls: number;
  toolCalls: number;
  lastResult?: LastToolResult | null;
  exit: TurnExitKind;
  /** The hard-limit reason string, when `exit === "limit"`. */
  limitReason?: string | null;
}): string {
  const llmPart = p.llmCalls === p.steps ? "" : `（LLM 回复 ${p.llmCalls} 次）`;
  const limitPart = p.exit === "limit" && p.limitReason ? `（${p.limitReason}）` : "";
  return `本轮没有任何正文：${EXIT_CLAUSE[p.exit]}${limitPart}；本轮 ${p.steps} 步${llmPart} / ${p.toolCalls} 次工具调用${describeResult(p.lastResult, "最后一条结果")}。`
    + `工具输出都在上面，但没有一句结论，可以「继续」让它用一句话收尾，或直接说明你想问什么。`;
}
