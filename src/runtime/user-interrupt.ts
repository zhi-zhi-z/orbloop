// Issue #3: a message the user types while a turn is still running used to be
// queued until the whole turn ended. The model therefore never saw it until
// after the loop had already burned the rest of the turn on the same repeated
// tool call — the user thought he had interrupted it, but he had only paid for
// one more prefix recompute.
//
// This is the delivery seam: while `runtimeState.mainQueryActive` is true, a
// new user input is parked here instead of being queued behind the turn. The
// tool loop drains it before the next LLM call, tells the model in-context that
// the user spoke, and lets the model answer the user instead of continuing.
//
// Delivery rules:
//   * every parked message is kept in arrival order — no "latest wins" dropping;
//   * the next model call sees all of them, numbered in order, as one user turn;
//   * a message that arrives too late for any model call in the current turn
//     (e.g. while the final answer is streaming) is handed back to the caller,
//     which re-runs it as the next user turn instead of losing it.

export interface PendingUserInterrupt {
  text: string;
  at: number;
}

/** FIFO queue per session; every message is kept in arrival order. */
export interface UserInterruptState {
  pending: PendingUserInterrupt[];
}

export function createUserInterruptState(): UserInterruptState {
  return { pending: [] };
}

const DEFAULT_MAX_TEXT = 400;

/** Park a user message for the running turn. Returns false when there is no
 *  turn to park it for (caller should enqueue it as a normal next turn). */
export function parkUserInterrupt(state: UserInterruptState, text: string): boolean {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  state.pending.push({ text: clean, at: Date.now() });
  return true;
}

/** Take (and clear) everything the user said, in arrival order. */
export function drainUserInterrupt(state: UserInterruptState): PendingUserInterrupt[] {
  return state.pending.splice(0, state.pending.length);
}

/** True when there is something to surface before the next model call. */
export function hasUserInterrupt(state: UserInterruptState): boolean {
  return state.pending.length > 0;
}

function clip(text: string, max = DEFAULT_MAX_TEXT): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * The in-context message injected when the user spoke mid-turn.
 *
 * Deliberately blunt: the model must answer the user FIRST and must not send
 * another tool call until it has. That is the whole point of issue #3 — the
 * old behaviour kept replaying the last tool call.
 */
export function userInterruptPrompt(text: string): string {
  return `[USER_INTERRUPT] 用户在你执行途中发了新消息：「${clip(text)}」。`
    + `先停下来回答这条消息（说明你正在做什么、卡在哪、或按用户的新要求调整），`
    + `在作出回应之前不要再调用任何工具，也不要重复上一条工具调用。`;
}

/** All messages from one in-flight window, numbered in arrival order. */
export function userInterruptPrompts(texts: readonly string[]): string {
  if (texts.length <= 1) return userInterruptPrompt(texts[0] ?? "");
  const clean = texts.map((t) => clip(t));
  return `[USER_INTERRUPT] 用户在你执行途中按顺序发了 ${clean.length} 条新消息：`
    + clean.map((t, i) => `\n${i + 1}. 「${t}」`).join("")
    + `\n先停下来回答这些消息（以最后一条为准；说明你正在做什么、卡在哪、或按用户的新要求调整），`
    + `在作出回应之前不要再调用任何工具，也不要重复上一条工具调用。`;
}

/** What the user sees in the chat when their message is picked up mid-turn. */
export function userInterruptNotice(text: string): string {
  return `已收到你的消息（本轮执行途中）：「${clip(text, 80)}」——已打断当前步骤，先按你这句来做。`;
}

/** One notice for a whole in-flight batch, in the same order the model gets. */
export function userInterruptNotices(texts: readonly string[]): string {
  if (texts.length <= 1) return userInterruptNotice(texts[0] ?? "");
  const clean = texts.map((t) => clip(t, 80));
  return `已收到你本轮执行途中按顺序发来的 ${clean.length} 条消息：`
    + clean.map((t, i) => `${i + 1}) 「${t}」`).join("；")
    + `——已打断当前步骤，先按这些消息来做（以最后一条为准）。`;
}

/**
 * What the user sees when a message that missed the turn is picked up as the
 * NEXT turn (the final answer had already started streaming). Without this the
 * user pressed Enter and the screen said nothing at all until the next round
 * began — indistinguishable from a lost message.
 */
export function userInterruptContinuedNotice(text: string): string {
  return `已收到你刚发的消息（上一轮回答已开始，插不进去了）：「${clip(text, 80)}」`
    + `——正在把它作为下一轮继续，稍等。`;
}

/** One notice for a whole late batch, in arrival order. */
export function userInterruptContinuedNotices(texts: readonly string[]): string {
  if (texts.length <= 1) return userInterruptContinuedNotice(texts[0] ?? "");
  const clean = texts.map((t) => clip(t, 80));
  return `已收到你在上一轮末尾按顺序发来的 ${clean.length} 条消息：`
    + clean.map((t, i) => `${i + 1}) 「${t}」`).join("；")
    + `——正在按同样的顺序作为下一轮继续，稍等。`;
}

/**
 * What the user sees when Ctrl+C threw away messages that were still parked:
 * an interrupted turn never auto-starts another one, so those messages are
 * dropped instead of resurrecting the turn that was just killed.
 */
export function userInterruptDroppedNotices(texts: readonly string[]): string {
  const clean = texts.map((t) => clip(t, 60));
  const what = clean.length === 1
    ? `「${clean[0]}」`
    : `这 ${clean.length} 条消息（${clean.map((t, i) => `${i + 1}) 「${t}」`).join("；")}）`;
  return `已中断本轮，${what}没有执行——按 Ctrl+C 之后不会再自动开新一轮；需要的话请重新发一次。`;
}
