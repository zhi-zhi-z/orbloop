// Pure context-window calculation (no repl import). repl keeps a no-arg wrapper.
import type { ReadyRuntimeState } from "./state.js";

export function effectiveCoordCtxWin(state: Pick<ReadyRuntimeState, "coordCtxWin" | "coordMaxTok">): number {
  return state.coordCtxWin > 0 ? state.coordCtxWin : Math.max(state.coordMaxTok * 2, 32000);
}
