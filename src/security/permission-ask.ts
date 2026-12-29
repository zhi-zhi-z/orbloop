// Permission prompt / delegate resolution, extracted from src/repl.ts.
// Composes config mode, caution policy, session cache, desktop delegate, JIT
// tokens and the interactive TTY prompt. State + JIT token map are injected;
// no repl import.
import type * as readline from "node:readline";
import { getCautionPolicy } from "./caution-policy.js";
import { permissionModeAutoAllow } from "./permission-mode.js";
import { reportError } from "../util/error-report.js";
import { A } from "../tui/render.js";
import type { JitToken } from "./jit-permissions.js";

export type PermissionDecision = boolean | "session" | "all";

interface PermissionAskerState {
  permissionMode: "ask" | "accept-edits" | "bypass";
  permissionCache: Set<string>;
  _permChain: Promise<unknown>;
  services: {
    config?: { security?: { cautionPolicy?: unknown } } | null;
    permissionDelegate?: ((toolName: string, args: any, caution?: string, explicitOnly?: boolean) => Promise<PermissionDecision>) | null;
    jitPermissions?: { request(agentId: string, tool: string, reason: string, scope: "one-shot" | "session" | "persistent", ttlMs?: number): JitToken | null } | null;
  };
}

export interface PermissionAskerDeps {
  state: PermissionAskerState;
  jitTokens: Map<string, JitToken>;
  write: (line: string) => void;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

export interface PermissionAsker {
  ask: (toolName: string, args: any, mainRl?: readline.Interface | null, caution?: string) => Promise<boolean>;
  askLocked: (toolName: string, args: any, mainRl?: readline.Interface | null, caution?: string) => Promise<boolean>;
}

export function createPermissionAsker(deps: PermissionAskerDeps): PermissionAsker {
  const state = deps.state;
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const ln = deps.write;

  /** Issue a signed JIT token for a granted tool (mirrors the CLI prompt's grant). */
  function grantJitToken(scope: "one-shot" | "session", tool: string, reason?: string): void {
    try {
      const tok = state.services.jitPermissions?.request("coordinator", tool, reason ?? "User granted", scope);
      if (tok) deps.jitTokens.set(tool, tok);
    } catch (e) { reportError("security.permission-ask", e); /* JIT must never block the permission prompt */ }
  }

  async function ask(toolName: string, args: any, mainRl: readline.Interface | null = null, caution?: string): Promise<boolean> {
    const cautionPolicy = caution ? getCautionPolicy(state.services.config?.security?.cautionPolicy) : null;
    if (caution) {
      if (cautionPolicy === "block") {
        ln(`  ${A.r}⛔ Caution blocked: ${caution}${A.R}`);
        return false;
      }
      ln(`  ${A.y}⚠ Caution: ${caution}${A.R}`);
    }
    // v1.6 default: caution commands require an explicit current approval even when
    // the permission mode/cache would auto-allow. `warn` keeps the old advisory flow.
    const explicitOnly = cautionPolicy === "confirm";
    if (!explicitOnly) {
      if (state.permissionCache.has("*")) return true; // allow-all session
      const key = `${toolName}:${JSON.stringify(args).slice(0, 80)}`;
      if (state.permissionCache.has(toolName) || state.permissionCache.has(key)) return true;
    }
    // Config-driven mode: bypass auto-allows everything; accept-edits auto-allows
    // workspace edit tools. Hard guards (system paths, dangerous bash classifier,
    // group/autonomy gates) still run inside the tool/plan path after this point.
    const auto = permissionModeAutoAllow(state.permissionMode, toolName);
    if (auto === true && !explicitOnly) {
      if (state.permissionMode === "bypass") state.permissionCache.add("*");
      else state.permissionCache.add(toolName);
      grantJitToken("session", state.permissionMode === "bypass" ? "*" : toolName.replace(/_/g, ":"), `Permission mode: ${state.permissionMode}`);
      return true;
    }
    // Engine mode (desktop): delegate the prompt instead of reading stdin. Maps the
    // desktop's allow/session/all decision onto the same JIT tokens + permissionCache.
    if (state.services.permissionDelegate) {
      let decision: PermissionDecision = false;
      try { decision = await state.services.permissionDelegate(toolName, args, caution, explicitOnly); }
      catch (e) { reportError("security.permission-ask", e); return false; }
      if (explicitOnly) {
        if (decision === false) return false;
        grantJitToken("one-shot", toolName.replace(/_/g, ":"), "Granted via desktop (caution)");
        return true;
      }
      if (decision === "all") { state.permissionCache.add("*"); grantJitToken("session", "*", `Granted via desktop: ALL tools (prompted for: ${toolName})`); return true; }
      if (decision === "session") { state.permissionCache.add(toolName); grantJitToken("session", toolName.replace(/_/g, ":"), "Granted via desktop (always)"); return true; }
      if (decision === true) { grantJitToken("one-shot", toolName.replace(/_/g, ":"), "Granted via desktop"); return true; }
      return false;
    }
    // Headless / piped stdin has no interactive console: the y/a/A/n prompt needs a
    // TTY (setRawMode is TTY-only and would throw on a pipe, then get misread as a
    // transient error → infinite LLM retry). Deny cleanly instead — the operator
    // drives an interactive session when they want to approve dangerous tools.
    if (!stdin.isTTY || !mainRl) {
      const shortName = toolName.replace(/orbloop_/g, "").replace(/_/g, " ");
      ln(`${A.y}⚠ ${A.w}${shortName}${A.R} denied — non-interactive stdin (no TTY prompt)`);
      return false;
    }
    // Pause main readline so it doesn't steal our input
    mainRl.pause();
    return new Promise((resolve) => {
      const shortName = toolName.replace(/orbloop_/g, "").replace(/_/g, " ");
      ln(`\n  ${A.y}⚠ Allow${A.R} ${A.w}${shortName}${A.R}? ${A.D}${JSON.stringify(args).slice(0, 80)}${A.R}`);
      stdout.write(explicitOnly
        ? `  ${A.y}[y]${A.R}es (this once; caution always confirms) / ${A.r}[n]${A.R}o: `
        : `  ${A.y}[y]${A.R}es / ${A.g}[a]${A.R}lways this tool（其它工具仍会询问） / ${A.B}[A]${A.R}ll tools this session（1 小时，含 write/edit/bash 等所有工具） / ${A.r}[n]${A.R}o: `);
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();
      const cleanup = (result: boolean) => {
        stdin.setRawMode(wasRaw);
        stdin.pause();
        stdin.removeListener("data", onData);
        stdout.write(`\r\x1b[K`);
        // Just resume readline, don't prompt — let the main loop handle it
        mainRl.resume();
        resolve(result);
      };
      const onData = (buf: Buffer) => {
        const ch = buf.toString().trim();
        const first = ch[0] || "";
        if (explicitOnly) {
          if (first === "y" || first === "a" || first === "A" || first === "\r" || first === "\n" || ch === "") {
            grantJitToken("one-shot", toolName.replace(/_/g, ":"), `User granted (caution): ${shortName}`);
            cleanup(true);
          } else {
            cleanup(false);
          }
        } else if (first === "A") {
          state.permissionCache.add("*"); // wildcard = allow all
          // The record must name the tool that raised the prompt: `tool:"*"` with a
          // bare "User granted: curl" made the audit trail unreadable (issue #59).
          grantJitToken("session", "*", `User granted ALL tools (prompted for: ${shortName})`);
          ln(`  ${A.g}✓ 已允许 ALL tools this session（1 小时，含 write/edit/bash 等所有工具）${A.R}`); cleanup(true);
        } else if (first === "a") {
          state.permissionCache.add(toolName);
          grantJitToken("session", toolName.replace(/_/g, ":"), `User granted: ${shortName}`);
          ln(`  ${A.g}✓ 已允许 ${shortName}（本会话，其它工具仍会询问）${A.R}`); cleanup(true);
        } else if (first === "y" || first === "\r" || first === "\n" || ch === "") {
          grantJitToken("one-shot", toolName.replace(/_/g, ":"), `User granted: ${shortName}`);
          cleanup(true);
        } else {
          cleanup(false);
        }
      };
      stdin.once("data", onData);
    });
  }

  // askPermission uses a single stdin listener — serialize calls so concurrent
  // write-gate prompts (from parallel tools) never stack listeners.
  function askLocked(toolName: string, args: any, mainRl: readline.Interface | null = null, caution?: string): Promise<boolean> {
    const run = state._permChain.then(() => ask(toolName, args, mainRl, caution));
    state._permChain = run.then(() => {}, (e) => { reportError("security.permission-ask", e); });
    return run;
  }

  return { ask, askLocked };
}
