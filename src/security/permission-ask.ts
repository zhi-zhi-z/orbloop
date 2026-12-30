// Permission prompt / delegate resolution, extracted from src/repl.ts.
// Composes config mode, caution policy, session cache, desktop delegate, JIT
// tokens and the interactive TTY prompt. State + JIT token map are injected;
// no repl import.
//
// Issue #59: a grant is no longer wider than what the user was shown.
//   [a] grants exactly the one tool that raised the prompt (never `tool:"*"`).
//   [A] grants a session-wide set, but only after a second explicit confirm and
//       it never covers write/edit/rm/bash — those keep asking one by one.
import type * as readline from "node:readline";
import { getCautionPolicy } from "./caution-policy.js";
import { permissionModeAutoAllow } from "./permission-mode.js";
import { reportError } from "../util/error-report.js";
import { A } from "../tui/render.js";
import type { JitToken } from "./jit-permissions.js";
import {
  SESSION_ALL_EXCLUDED_TOOL_KEYS,
  allToolsGrantScope,
  excludedToolKeysText,
  includedToolKeysText,
  isSessionAllExcluded,
  shortToolName,
  toolFqn,
  toolGrantScope,
  type GrantScope,
} from "./grant-scope.js";

export type PermissionDecision = boolean | "session" | "all";

/** Cache marker for the `bypass` mode's wildcard. `*` alone means "a wildcard
 *  grant exists"; this marker says it came from the config mode, not from a
 *  user `[A]` session grant (which still spares write/edit/rm/bash). */
const BYPASS_WILDCARD = "mode:bypass";

interface PermissionAskerState {
  permissionMode: "ask" | "accept-edits" | "bypass";
  permissionCache: Set<string>;
  _permChain: Promise<unknown>;
  services: {
    config?: { security?: { cautionPolicy?: unknown } } | null;
    permissionDelegate?: ((toolName: string, args: any, caution?: string, explicitOnly?: boolean, confirmAll?: boolean) => Promise<PermissionDecision>) | null;
    jitPermissions?: {
      request(agentId: string, tool: string, reason: string, scope: "one-shot" | "session" | "persistent", options?: { ttlMs?: number; grant?: GrantScope }): JitToken | null;
    } | null;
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
  /** One-shot confirmation that ALWAYS asks: no permissionCache lookup, no
   *  mode/cache auto-allow, no `[a]`/`[A]` offer, never cached. Used for the
   *  protected-delete tier (issue #76 review), where a session-wide grant or an
   *  earlier "always this tool" must not silently cover the next target. */
  askExplicit: (toolName: string, args: unknown, mainRl?: readline.Interface | null, note?: string) => Promise<boolean>;
  askExplicitLocked: (toolName: string, args: unknown, mainRl?: readline.Interface | null, note?: string) => Promise<boolean>;
}

export function createPermissionAsker(deps: PermissionAskerDeps): PermissionAsker {
  const state = deps.state;
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const ln = deps.write;
  const excluded = excludedToolKeysText();
  const included = includedToolKeysText();

  /** Issue a signed JIT token with the provenance/scope the user just saw. */
  function grantJitToken(
    scope: "one-shot" | "session",
    tool: string,
    reason: string,
    grant: GrantScope,
  ): void {
    try {
      const tok = state.services.jitPermissions?.request("coordinator", tool, reason, scope, { grant });
      if (tok) deps.jitTokens.set(tool, tok);
    } catch (e) { reportError("security.permission-ask", e); /* JIT must never block the permission prompt */ }
  }

  /** `[a]` / desktop "this tool": one exact tool name, session-scoped. */
  function grantSingleTool(toolName: string, scope: "one-shot" | "session", reason: string): void {
    if (scope === "session") state.permissionCache.add(toolName);
    grantJitToken(scope, toolFqn(toolName), reason, toolGrantScope(toolName));
  }

  /** `[A]` / desktop "all tools": session-wide wildcard, carve-outs recorded. */
  function grantAllTools(toolName: string, reason: string, excludedKeys: readonly string[]): void {
    state.permissionCache.add("*");
    grantJitToken("session", "*", reason, allToolsGrantScope(toolName, excludedKeys));
  }

  async function ask(
    toolName: string,
    args: any,
    mainRl: readline.Interface | null = null,
    caution?: string,
    opts: { forceExplicit?: boolean; note?: string } = {},
  ): Promise<boolean> {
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
    // `forceExplicit` is the protected-delete channel: same one-shot shape, but it
    // does not depend on the caution policy at all.
    const explicitOnly = opts.forceExplicit === true || cautionPolicy === "confirm";
    const protectedTool = isSessionAllExcluded(toolName);
    if (!explicitOnly) {
      const key = `${toolName}:${JSON.stringify(args).slice(0, 80)}`;
      if (state.permissionCache.has(toolName) || state.permissionCache.has(key)) return true;
      // A session-wide grant deliberately skips write/edit/rm/bash (issue #59):
      // those only auto-allow when their own tool name was granted.
      const wildcard = state.permissionCache.has("*");
      if (wildcard && (state.permissionCache.has(BYPASS_WILDCARD) || !protectedTool)) return true;
    }
    // Config-driven mode: bypass auto-allows everything; accept-edits auto-allows
    // workspace edit tools. Hard guards (system paths, dangerous bash classifier,
    // group/autonomy gates) still run inside the tool/plan path after this point.
    const auto = permissionModeAutoAllow(state.permissionMode, toolName);
    if (auto === true && !explicitOnly) {
      if (state.permissionMode === "bypass") {
        // An explicit config mode (not a user grant): it really covers every tool,
        // so the token and the cache say so explicitly instead of relying on the
        // #59 carve-outs.
        state.permissionCache.add("*");
        state.permissionCache.add(BYPASS_WILDCARD);
        grantAllTools(toolName, `Permission mode: bypass (prompted for: ${shortToolName(toolName)})`, []);
      } else {
        state.permissionCache.add(toolName);
        grantSingleTool(toolName, "session", `Permission mode: ${state.permissionMode}`);
      }
      return true;
    }
    // Engine mode (desktop): delegate the prompt instead of reading stdin. Maps the
    // desktop's allow/session/all decision onto the same JIT tokens + permissionCache.
    if (state.services.permissionDelegate) {
      const delegate = state.services.permissionDelegate;
      let decision: PermissionDecision = false;
      try { decision = await delegate(toolName, args, caution, explicitOnly); }
      catch (e) { reportError("security.permission-ask", e); return false; }
      if (explicitOnly) {
        if (decision === false) return false;
        grantSingleTool(toolName, "one-shot", `Granted via desktop (caution): ${shortToolName(toolName)}`);
        return true;
      }
      if (decision === "all") {
        // "all other tools" is never offered for write/edit/rm/bash (they are the
        // class a session grant must not cover). A client that answers "all" for one
        // of them anyway is denied rather than granted wider than the dialog showed.
        if (protectedTool) {
          ln(`  ${A.r}✗ ${shortToolName(toolName)} 需要单独授权；「其它所有工具」授权不含 ${excluded}${A.R}`);
          return false;
        }
        // Second, explicit confirmation (issue #59): one click must never unlock
        // every tool. Only an "all" answer to the confirm dialog counts — a plain
        // allow on that dialog would be recorded wider than what it showed.
        let confirmed: PermissionDecision = false;
        try { confirmed = await delegate(toolName, args, caution, false, true); }
        catch (e) { reportError("security.permission-ask", e); return false; }
        if (confirmed !== "all") {
          ln(`  ${A.r}✗ 「其它所有工具」授权未确认，已拒绝本次调用${A.R}`);
          return false;
        }
        grantAllTools(toolName, `Granted via desktop: ALL other tools (session) except ${excluded} (prompted for: ${shortToolName(toolName)})`, SESSION_ALL_EXCLUDED_TOOL_KEYS);
        ln(`  ${A.g}✓ 已允许 其它所有工具（本会话，1 小时；含 ${included}，${excluded} 仍逐次询问）${A.R}`);
        return true;
      }
      if (decision === "session") {
        grantSingleTool(toolName, "session", `Granted via desktop: this tool only (${shortToolName(toolName)})`);
        return true;
      }
      if (decision === true) {
        grantSingleTool(toolName, "one-shot", `Granted via desktop: ${shortToolName(toolName)}`);
        return true;
      }
      return false;
    }
    // Headless / piped stdin has no interactive console: the y/a/A/n prompt needs a
    // TTY (setRawMode is TTY-only and would throw on a pipe, then get misread as a
    // transient error → infinite LLM retry). Deny cleanly instead — the operator
    // drives an interactive session when they want to approve dangerous tools.
    if (!stdin.isTTY || !mainRl) {
      ln(`${A.y}⚠ ${A.w}${shortToolName(toolName)}${A.R} denied — non-interactive stdin (no TTY prompt)`);
      return false;
    }
    // Pause main readline so it doesn't steal our input
    mainRl.pause();
    return new Promise((resolve) => {
      const shortName = shortToolName(toolName);
      if (opts.note) ln(`  ${A.y}${opts.note}${A.R}`);
      ln(`\n  ${A.y}⚠ Allow${A.R} ${A.w}${shortName}${A.R}? ${A.D}${JSON.stringify(args).slice(0, 80)}${A.R}`);
      stdout.write(explicitOnly
        ? opts.forceExplicit
          ? `  ${A.y}[y]${A.R}es (this once; never cached, not covered by [a]/[A] or a session grant) / ${A.r}[n]${A.R}o: `
          : `  ${A.y}[y]${A.R}es (this once; caution always confirms) / ${A.r}[n]${A.R}o: `
        : protectedTool
          // write/edit/rm/bash: no "all other tools" offer — that grant spares them anyway.
          ? `  ${A.y}[y]${A.R}es / ${A.g}[a]${A.R}lways this tool（仅此工具；[A] 的授权不含本工具） / ${A.r}[n]${A.R}o: `
          : `  ${A.y}[y]${A.R}es / ${A.g}[a]${A.R}lways this tool（仅此工具） / ${A.B}[A]${A.R} 其它所有工具（本会话；含 ${included}，但 ${excluded} 除外，需再确认） / ${A.r}[n]${A.R}o: `);
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();
      let confirmingAll = false;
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
        const isYes = first === "y" || first === "\r" || first === "\n" || ch === "";
        // Stage 2 of [A]: only a literal `y` confirms. Enter/Space (which trim to
        // "") must cancel — the prompt says "按 y 确认，其它任意键取消" (#59 review).
        if (confirmingAll) {
          if (first === "y" || first === "Y") {
            grantAllTools(toolName, `User granted ALL other tools (session) except ${excluded} (prompted for: ${shortName})`, SESSION_ALL_EXCLUDED_TOOL_KEYS);
            ln(`  ${A.g}✓ 已允许 其它所有工具（本会话，1 小时；含 ${included}，${excluded} 仍逐次询问）${A.R}`);
            cleanup(true);
          } else {
            ln(`  ${A.r}✗ 已取消：「其它所有工具」授权未确认，本次调用被拒绝${A.R}`);
            cleanup(false);
          }
          return;
        }
        if (explicitOnly) {
          if (first === "y" || first === "a" || first === "A" || first === "\r" || first === "\n" || ch === "") {
            grantSingleTool(toolName, "one-shot", `User granted (caution): ${shortName}`);
            cleanup(true);
          } else {
            cleanup(false);
          }
        } else if (first === "A") {
          if (protectedTool) {
            // Nothing is granted: an "all other tools" choice cannot cover this tool,
            // so the prompt stays open and asks for [a] (this tool) or [y] instead.
            ln(`  ${A.r}✗ 「其它所有工具」授权不含 ${excluded}；请按 ${A.y}[a]${A.R} 仅授权本工具，或 ${A.y}[y]${A.R} 仅本次${A.R}`);
            return;
          }
          // Issue #59: [A] is a two-step choice — one keypress must not widen the
          // grant. Nothing is cached or signed until stage 2 answers a literal `y`.
          confirmingAll = true;
          ln(`\n  ${A.y}⚠ 确认放开「其它所有工具」？${A.R}`);
          ln(`  ${A.D}范围：本会话 1 小时内的所有工具，但 ${excluded} 除外——这四类仍逐次询问。${A.R}`);
          ln(`  ${A.D}含 ${included} 等有副作用的工具（会真的联网、跑容器、改数据库、切换自治）；mkdir 这类未标记危险的写操作本来就不询问。${A.R}`);
          stdout.write(`  按 ${A.y}y${A.R} 确认（大写 Y 同） / 回车、空格、其它任意键取消: `);
        } else if (first === "a") {
          grantSingleTool(toolName, "session", `User granted: ${shortName} (this tool only)`);
          ln(`  ${A.g}✓ 已允许 ${shortName}（本会话，仅此工具；其它工具仍会询问）${A.R}`); cleanup(true);
        } else if (isYes) {
          grantSingleTool(toolName, "one-shot", `User granted: ${shortName}`);
          cleanup(true);
        } else {
          cleanup(false);
        }
      };
      // `on`, not `once`: the [A] branch needs a second keypress to confirm.
      stdin.on("data", onData);
    });
  }

  // askPermission uses a single stdin listener — serialize calls so concurrent
  // write-gate prompts (from parallel tools) never stack listeners.
  function askLocked(toolName: string, args: any, mainRl: readline.Interface | null = null, caution?: string): Promise<boolean> {
    const run = state._permChain.then(() => ask(toolName, args, mainRl, caution));
    state._permChain = run.then(() => {}, (e) => { reportError("security.permission-ask", e); });
    return run;
  }

  /** Protected-delete confirmation: always asks, never consults or writes the
   *  session cache, and the prompt offers [y]/[n] only (issue #76 review). */
  function askExplicit(toolName: string, args: unknown, mainRl: readline.Interface | null = null, note?: string): Promise<boolean> {
    return ask(toolName, args, mainRl, undefined, { forceExplicit: true, note });
  }

  function askExplicitLocked(toolName: string, args: unknown, mainRl: readline.Interface | null = null, note?: string): Promise<boolean> {
    const run = state._permChain.then(() => askExplicit(toolName, args, mainRl, note));
    state._permChain = run.then(() => {}, (e) => { reportError("security.permission-ask", e); });
    return run;
  }

  return { ask, askLocked, askExplicit, askExplicitLocked };
}
