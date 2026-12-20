// Shared context for slash command handlers (Phase 6 extraction from repl.ts).
import type { ReadyRuntimeState } from "../../runtime/state.js";

export interface SlashContext {
  log: (line: string) => void;
  /** ANSI color table (same values as repl.ts). */
  A: Record<string, string>;
  state: ReadyRuntimeState;
  telemetry: any;
  saveSessionState: (quiet?: boolean) => void;
  saveSessionAndExit: () => Promise<void> | void;
  syncGroupContext: () => any;
  writeForkTranscript: (sessionId: string, messages: any[]) => void;
}

export type SlashHandler = (parsed: any, ctx: SlashContext) => Promise<boolean> | boolean;
