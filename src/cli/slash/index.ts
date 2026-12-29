// Slash command dispatcher (Phase 6): repl keeps parsing + dispatch; handlers
// live in domain modules. Unknown commands/recipe triggers fall through to the
// workflow registry with a suggestion.
import type { SlashContext } from "./context.js";
import { handleHelp, handleSessions } from "./sessions.js";
import { handleMemory, handleSkills } from "./memory.js";
import { handleCoordination } from "./coordination.js";
import { handleWorkflows, handleWorkflowFallback } from "./workflows.js";
import { handleRuntime } from "./runtime.js";

export async function dispatchSlash(parsed: any, ctx: SlashContext): Promise<boolean> {
  switch (parsed.command) {
    case "/help":
    case "/clear":
    case "/exit":
    case "/quit":
      return handleHelp(parsed, ctx);
    case "/memory":
      return handleMemory(parsed, ctx);
    case "/skills":
    case "/install":
      if (await handleSkills(parsed, ctx)) return true;
      return handleWorkflowFallback(parsed, ctx);
    case "/sessions":
    case "/session":
    case "/switch-session":
    case "/checkpoint":
    case "/fork":
    case "/rewind":
    case "/history":
    case "/tasks":
      return handleSessions(parsed, ctx);
    case "/instances":
    case "/groups":
    case "/group-sync":
    case "/send":
      return handleCoordination(parsed, ctx);
    case "/status":
    case "/switch":
    case "/diff":
    case "/sandbox":
    case "/metrics":
    case "/debug":
      return handleRuntime(parsed, ctx);
    case "/recipe":
      return handleWorkflows(parsed, ctx);
    case "/resume":
      if (await handleWorkflows(parsed, ctx)) return true;
      return handleWorkflowFallback(parsed, ctx);
    default:
      return handleWorkflowFallback(parsed, ctx);
  }
}

export type { SlashContext } from "./context.js";
