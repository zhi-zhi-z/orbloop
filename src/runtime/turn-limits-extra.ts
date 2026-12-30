// Helpers for the repetitive-loop path (issue #95):
// what repeated, why repeating it cannot help, and what the user sees.
//
// Kept in its own module so turn-limits.ts stays byte-for-byte unchanged:
// its stop-notice strings are asserted by tests2/turn-limits.test.ts.
//
// Every notice here is composed ONCE and handed to both surfaces (terminal via
// `systemLine`, desktop chat via `errToChat`). Routing the explanation through
// errToChat() alone made it invisible in the CLI, where there is no engine sink
// and errToChat is a no-op — the same defect #97 fixed for the turn-limit stops.

import { normalizePendingToolName } from "./turn-limits.js";

/** `orbloop:bash:{"cmd":"..."}` → `bash` + a short argument preview. The
 *  detector compares the raw fingerprint (so an identical call is recognised
 *  across turns); this helper is only for showing it to the model/user. */
function describeToolFingerprint(fingerprint: string): { tool: string; args: string } {
  const raw = String(fingerprint || "");
  // The fingerprint is `name:JSON.stringify(args)` — the name itself may carry
  // a namespace colon (`orbloop:bash`), so anchor on the first `{` / `[`
  // instead of the first colon (which would split "orbloop" | "bash:{...}").
  const argStart = raw.search(/[\[{]/);
  if (argStart < 0) return { tool: normalizePendingToolName(raw), args: "" };
  const tool = normalizePendingToolName(raw.slice(0, argStart).replace(/:$/, ""));
  const args = raw.slice(argStart);
  return { tool, args: args.length > 160 ? `${args.slice(0, 160)}…` : args };
}

/** Injected as a user message when `repetitive_hard_stop` fires (issue #95),
 *  instead of only logging AGENT_STUCK. The model's repeats are *successful*
 *  calls, so nothing in its context told it to change course. Three parts:
 *  name what repeated, name why the result will not change, say what to do. */
export function repetitiveRecoveryPrompt(p: {
  fingerprint: string;
  repeatCount: number;
  repeatedInPreviousTurn?: boolean;
}): string {
  const { tool, args } = describeToolFingerprint(p.fingerprint);
  const repeatNote = p.repeatedInPreviousTurn
    ? `你已经第 ${p.repeatCount} 次调用 ${tool}，参数完全相同（${args}）；上一轮就为此停过一次。`
    : `你已经连续 ${p.repeatCount} 次调用 ${tool}，参数完全相同（${args}）。`;
  return `[RECOVERY] ${repeatNote}每次调用都返回同样的结果——同一条命令、同样的参数不可能给你新信息；`
    + `如果上一轮的结果是 success，那只是说明它「跑完了」，不是说明它「有进展」。`
    + `下一步必须改变：换一个工具、换一组参数、改命令的输入或目标文件，或者停下来用一句话说明卡在哪、需要用户提供什么。`
    + `不要再用相同的参数调用 ${tool}。`;
}

/** Stop notice for `repetitive_hard_stop`: the generic turn-limit notice does
 *  not cover this path, and the old one-liner never said *what* repeated.
 *  The last sentence is deliberately literal: the cross-turn block covers ONE
 *  turn only, so "继续" is not a permanent fix (see `stuckToolTurnsAgo`). */
export function repetitiveStopNotice(p: {
  repeatCount: number;
  fingerprint: string;
  repeatLimit: number;
  repeatedInPreviousTurn?: boolean;
}): string {
  const { tool } = describeToolFingerprint(p.fingerprint);
  const again = p.repeatedInPreviousTurn ? "（上一轮已因此停过一次，同样的调用仍再次出现）" : "";
  return `已停止：模型连续 ${p.repeatCount} 次调用 ${tool} 且参数完全相同${again}，判定为死循环。`
    + `下一次打「继续」时这一条会被拦一次：那一轮不会执行它，并要求模型换一条路；`
    + `但拦截只保活一轮，再往后同样的调用会被放行、从零重新计数，又连续 ${p.repeatLimit} 次才会再次硬停。`
    + `如果它确实卡在这一步，请改任务描述，或直接说明要它走哪条路。`;
}

/** Notice for the cross-turn interception in the ACT phase: the model's first
 *  action after "继续" was again the call that tripped the hard stop, so it was
 *  not executed. Says the same thing on both surfaces, and says the limit of
 *  the mechanism out loud instead of implying the loop is gone. */
export function repetitiveBlockedNotice(p: { fingerprint: string; repeatLimit: number }): string {
  const { tool, args } = describeToolFingerprint(p.fingerprint);
  const argNote = args ? `，参数完全相同（${args}）` : "，参数完全相同";
  return `已停止：续跑后的第一条调用仍是上一轮触发死循环的 ${tool}${argNote}，本轮没有执行它，`
    + `并已把「必须换一条路」写回模型上下文。`
    + `这个拦截只保活一轮：下一轮同一条调用会被放行、从零重新计数，再连续 ${p.repeatLimit} 次才会再次硬停。`
    + `要它真的换路子，请改任务描述，或直接说明要走哪条路。`;
}
