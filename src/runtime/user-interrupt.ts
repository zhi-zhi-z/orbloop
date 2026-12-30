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

export interface PendingUserInterrupt {
  text: string;
  at: number;
}

/** One slot per session: the LAST thing the user said is what matters; the
 *  earlier ones are kept in `extra` only so nothing is silently dropped. */
export interface UserInterruptState {
  pending: PendingUserInterrupt | null;
  extra: string[];
}

export function createUserInterruptState(): UserInterruptState {
  return { pending: null, extra: [] };
}

const DEFAULT_MAX_TEXT = 400;

/** Park a user message for the running turn. Returns false when there is no
 *  turn to park it for (caller should enqueue it as a normal next turn). */
export function parkUserInterrupt(state: UserInterruptState, text: string): boolean {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  if (state.pending) state.extra.push(state.pending.text);
  state.pending = { text: clean, at: Date.now() };
  return true;
}

/** Take (and clear) whatever the user said while the turn was running. */
export function drainUserInterrupt(state: UserInterruptState): PendingUserInterrupt | null {
  const p = state.pending;
  state.pending = null;
  state.extra.length = 0;
  return p;
}

/** True when there is something to surface before the next model call. */
export function hasUserInterrupt(state: UserInterruptState): boolean {
  return state.pending !== null;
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

/** What the user sees in the chat when their message is picked up mid-turn. */
export function userInterruptNotice(text: string): string {
  return `已收到你的消息（本轮执行途中）：「${clip(text, 80)}」——已打断当前步骤，先按你这句来做。`;
}
