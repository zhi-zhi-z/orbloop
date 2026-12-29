// /help, /sessions, /session, /checkpoint, /fork, /rewind, /history, /tasks, /clear, /exit.
import { existsSync as fexists, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../../data-home.js";
import { forkSession } from "../../session/fork.js";
import { rewindTo } from "../../session/rewind.js";
import { sessionBelongsToWorkspace } from "../../session/workspace-scope.js";
import { detectCapabilities } from "../../terminal/detector.js";
import type { SlashContext } from "./context.js";

export async function handleHelp(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/clear") { console.clear(); return true; }
  if (parsed.command === "/exit" || parsed.command === "/quit") { await ctx.saveSessionAndExit(); return true; }
  if (parsed.command !== "/help") return false;
  if (parsed.args[0]) {
    const h = state.services.slashParser.renderHelp(parsed.args[0]);
    for (const l of h.split("\n")) ln(`  ${A.D}${l}${A.R}`);
    return true;
  }
  // Built-in commands
  ln(`  ${A.w}${A.B}Commands${A.R}\n`);
  ln(`  ${A.w}/help${A.R}           ${A.D}Show this help${A.R}`);
  ln(`  ${A.w}/status${A.R}         ${A.D}Full workspace path, model pair, permission mode, counts${A.R}`);
  ln(`  ${A.w}/memory${A.R}         ${A.D}Memory stats (working + long-term)${A.R}`);
  ln(`  ${A.w}/sessions${A.R}       ${A.D}List recent sessions (💾 = resumable)${A.R}`);
  ln(`  ${A.w}/session <id>${A.R}    ${A.D}Disabled — exit and run: orbloop continue <id>${A.R}`);
  ln(`  ${A.w}/resume <id>${A.R}     ${A.D}Resume a paused workflow <id> [feedback]${A.R}`);
  ln(`  ${A.w}/skills${A.R}         ${A.D}List installed Claude Code skills${A.R}`);
  ln(`  ${A.w}/install <name>${A.R}  ${A.D}Install a skill from GitHub${A.R}`);
  ln(`  ${A.w}/checkpoint${A.R}      ${A.D}Save a session checkpoint${A.R}`);
  ln(`  ${A.w}/switch${A.R}         ${A.D}Open model config web UI${A.R}`);
  ln(`  ${A.w}/tasks${A.R}          ${A.D}Show task tree${A.R}`);
  ln(`  ${A.w}/history${A.R}        ${A.D}Show command history${A.R}`);
  ln(`  ${A.w}/sandbox${A.R}        ${A.D}Show sandbox status${A.R}`);
  ln(`  ${A.w}/recipe${A.R}         ${A.D}Manage recipes: list | run <trigger> | save <name> | forget <trigger> | new${A.R}`);
  ln(`  ${A.w}/fork${A.R}           ${A.D}Fork current session${A.R}`);
  ln(`  ${A.w}/rewind${A.R}         ${A.D}Show checkpoints${A.R}`);
  ln(`  ${A.w}/diff${A.R}           ${A.D}Show git working tree diff${A.R}`);
  ln(`  ${A.w}/metrics${A.R}        ${A.D}Show live telemetry (tokens, tools, latency, compression)${A.R}`);
  ln(`  ${A.w}/debug${A.R}          ${A.D}Show debug server status${A.R}`);
  ln(`  ${A.w}/instances${A.R}      ${A.D}List other running instances${A.R}`);
  ln(`  ${A.w}/groups${A.R}         ${A.D}List agent groups + your membership${A.R}`);
  ln(`  ${A.w}/group-sync${A.R}     ${A.D}Re-derive group membership from group.yaml${A.R}`);
  ln(`  ${A.w}/send <id> ${A.D}msg${A.R}  ${A.D}Message another instance${A.R}`);
  ln(`  ${A.w}/clear${A.R}          ${A.D}Clear screen${A.R}`);
  ln(`  ${A.w}/exit${A.R}           ${A.D}Save and exit (or /quit)${A.R}`);
  return true;
}

export async function handleSessions(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/checkpoint") {
    const c = state.services.checkpointManager.create({ messages: state.conversationHistory.slice(), sharedState: {}, budgets: {}, label: `REPL-${Date.now()}`, transcriptLineCount: state.services.transcript?.count });
    ln(`  ${A.g}✓ Checkpoint: ${c.checkpointId}${A.R} ${A.D}(${state.conversationHistory.length} messages)${A.R}`);
    return true;
  }
  if (parsed.command === "/sessions") {
    const dir = dataPath("sessions");
    if (fexists(dir)) {
      const items = readdirSync(dir).filter((d: any) => fexists(join(dir, d, "meta.json")) && sessionBelongsToWorkspace(join(dir, d))).slice(-10).reverse();
      ln(`  ${A.D}Recent sessions:${A.R}`);
      for (const s of items) {
        try {
          const m = JSON.parse(readFileSync(join(dir, s, "meta.json"), "utf-8"));
          const hasState = fexists(join(dir, s, "session-state.json"));
          ln(`  ${A.D}  ${s.slice(0, 20)} | ${m.createdAt?.slice(0, 16) || "?"} | ${hasState ? "💾 resumable" : "📄 transcript-only"}${A.R}`);
        } catch { ln(`  ${A.D}  ${s}${A.R}`); }
      }
    } else { ln(`  ${A.D}No sessions found${A.R}`); }
    return true;
  }
  if (parsed.command === "/session" || parsed.command === "/switch-session") {
    const dir = dataPath("sessions");
    if (!fexists(dir)) { ln(`  ${A.D}No sessions${A.R}`); return true; }
    if (parsed.args[0]) {
      const target = parsed.args[0];
      ln(`  ${A.y}In-process session switching is disabled — it would mix this session's state with ${target}.${A.R}`);
      ln(`  ${A.D}Continue the SAME session: exit, then run  orbloop continue ${target}${A.R}`);
      ln(`  ${A.D}Open its history in a NEW session: exit, then run  orbloop resume ${target}${A.R}`);
      return true;
    }
    const items = readdirSync(dir).filter((d: any) => fexists(join(dir, d, "session-state.json")) && sessionBelongsToWorkspace(join(dir, d))).slice(-10).reverse();
    ln(`  ${A.D}Sessions (continue with: orbloop continue <id> after exit):${A.R}`);
    for (const s of items) {
      try {
        const m = JSON.parse(readFileSync(join(dir, s, "meta.json"), "utf-8"));
        const isCurrent = s === state.sessionId;
        ln(`  ${isCurrent ? A.g + "●" : A.D}  ${s.slice(0, 20)} | ${m.createdAt?.slice(0, 16) || "?"}${A.R}`);
      } catch { ln(`  ${A.D}  ${s}${A.R}`); }
    }
    return true;
  }
  if (parsed.command === "/tasks") {
    const tasks = state.services.taskRegistry.getAllTasks();
    if (tasks.length === 0) { ln(`  ${A.D}No active tasks${A.R}`); }
    else {
      ln(`  ${A.w}Task Tree (${tasks.length}):${A.R}`);
      for (const t of tasks) {
        const icon = t.status === "completed" ? "✓" : t.status === "failed" ? "✗" : "○";
        ln(`  ${icon} ${t.taskId} | ${t.status} | ${t.description?.slice(0, 50) || ""}`);
      }
    }
    return true;
  }
  if (parsed.command === "/history") {
    try {
      const h = (state.services.promptHistory as any).entries || [];
      if (h.length === 0) { ln(`  ${A.D}No history${A.R}`); }
      else {
        ln(`  ${A.w}History (last 15):${A.R}`);
        for (let i = Math.max(0, h.length - 15); i < h.length; i++) ln(`  ${A.D}${(h[i] as any).input?.slice(0, 80) || ""}${A.R}`);
      }
    } catch { ln(`  ${A.y}History not available${A.R}`); }
    return true;
  }
  if (parsed.command === "/fork") {
    try {
      ctx.saveSessionState();
      const fork = forkSession(state.services.config, detectCapabilities(), process.cwd(), state.conversationHistory as any, {});
      ctx.writeForkTranscript(fork.newSessionId, state.conversationHistory as any);
      ln(`  ${A.g}✓ Forked session: ${fork.newSessionId}${A.R} ${A.D}(${fork.messageCount} messages → ${fork.path})${A.R}`);
      ln(`  ${A.D}Continue it with: orbloop continue ${fork.newSessionId}${A.R}`);
    } catch (e: any) { ln(`  ${A.r}✕ Fork failed: ${e.message}${A.R}`); }
    return true;
  }
  if (parsed.command === "/rewind") {
    const cs = state.services.checkpointManager.list();
    if (cs.length === 0) { ln(`  ${A.y}No checkpoints available${A.R}`); return true; }
    if (!parsed.args[0]) {
      ln(`  ${A.D}Checkpoints (use /rewind <id> to restore):${A.R}`);
      for (const c of cs.slice(-8)) ln(`  ${A.D}  ${(c as any).id?.slice(0, 24) || (c as any).checkpointId?.slice(0, 24) || "?"} | ${c.label || ""}${A.R}`);
      return true;
    }
    const target = cs.find((c: any) => (c as any).id === parsed.args[0] || (c as any).checkpointId === parsed.args[0]);
    if (!target) { ln(`  ${A.r}✕ Checkpoint not found: ${parsed.args[0]}${A.R}`); return true; }
    const stateRef = { contentLines: [] as string[], sharedState: {} as Record<string, unknown>, messages: [] as any[] };
    const res = rewindTo((target as any).id ?? (target as any).checkpointId, state.services.checkpointManager, state.services.bus, state.services.transcript, state.sessionId, stateRef);
    if (res.success) {
      state.conversationHistory.length = 0;
      state.conversationHistory.push(...stateRef.messages);
      ln(`  ${A.g}✓ Rewound to ${res.checkpointId} — restored ${res.messagesRestored} messages${A.R}`);
      if (res.transcriptBackupPath) ln(`  ${A.D}↩ transcript backup: ${res.transcriptBackupPath}${A.R}`);
      if (res.warning) ln(`  ${A.y}⚠ ${res.warning}${A.R}`);
    } else {
      ln(`  ${A.r}✕ Rewind failed: ${res.error || "unknown"}${A.R}`);
    }
    return true;
  }
  return false;
}
