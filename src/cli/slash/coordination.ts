// /instances, /groups, /group-sync, /send — multi-instance coordination commands.
import * as groups from "../../coordination/groups.js";
import type { SlashContext } from "./context.js";

export async function handleCoordination(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/instances") {
    const me = state.services.blackboard?.me();
    const others = state.services.blackboard?.list() ?? [];
    const now = Date.now();
    const fmt = (i: any, isSelf: boolean) => {
      const age = Math.round((now - (i.heartbeat || 0)) / 1000);
      const st = i.state === "reasoning" ? `${A.y}working${A.R}` : i.state === "exited" ? `${A.r}exited${A.R}` : `${A.g}idle${A.R}`;
      const task = i.currentTask ? ` ${A.D}on "${String(i.currentTask).slice(0, 60)}"${A.R}` : "";
      const last = i.state !== "reasoning" && i.lastTask ? ` ${A.D}last: "${String(i.lastTask).slice(0, 60)}"${i.lastResult ? ` → ${String(i.lastResult).slice(0, 80)}` : ""}${A.R}` : "";
      const ports = Object.entries(i.ports || {}).map(([k, v]) => `${k}=${v}`).join(" ") || "-";
      return `  ${isSelf ? A.g + "●" : A.D + "○"}${A.R} ${A.w}${i.name}${A.R} ${A.D}${i.sessionId.slice(0, 8)}@${i.device}${A.R} [${st}${task}${last}] ${A.D}pid=${i.pid} ports=${ports} ${age}s${A.R}`;
    };
    ln(`  ${A.w}Instances (${(me ? 1 : 0) + others.length}):${A.R}`);
    if (me) ln(fmt(me, true));
    for (const o of others) ln(fmt(o, false));
    return true;
  }
  if (parsed.command === "/groups") {
    const all = groups.listGroups();
    if (all.length === 0) {
      ln(`  ${A.D}No agent groups exist yet.${A.R}`);
      ln(`  ${A.D}Manage groups in the desktop app — 代理组管理请使用桌面 App${A.R}`);
      return true;
    }
    ln(`  ${A.w}Agent groups (${all.length}):${A.R}`);
    const me = state.services.myGroupContext;
    for (const g of all) {
      const role = me && me.groupId === g.id ? ` ${A.y}← you (${me.role})${A.R}` : "";
      ln(`  ${A.B}◈${A.R} ${A.w}${g.name}${A.R} ${A.D}${g.id}${A.R} — ${g.members.length} members${role}`);
      for (const m of g.members) {
        ln(`    ${A.D}${m.role === "lead" ? "◎" : "○"}${A.R} ${A.w}${m.name}${A.R} ${A.D}${m.sessionId.slice(0, 8)}${A.R}`);
      }
      const auto = groups.groupAutonomy(g);
      ln(`    ${A.D}autonomy: ${auto.mode} · cooldown ${auto.onMessageCooldownSec}s · ${auto.maxTurnsPerHour} turns/h · ${auto.maxTokensPerHour} tokens/h${A.R}`);
    }
    ln(`  ${A.D}Manage groups in the desktop app — 代理组管理请使用桌面 App${A.R}`);
    return true;
  }
  // Re-derive membership from group.yaml without restarting (mirrors the engine's
  // `group_sync`). This is how the CLI "手写 group.yaml 入组" flow takes effect:
  // boot → note your sessionId → hand-write group.yaml → /group-sync → you're in.
  if (parsed.command === "/group-sync") {
    const m = ctx.syncGroupContext();
    if (!m) ln(`  ${A.D}No group membership for this session (sessionId: ${state.sessionId.slice(0, 8)}…).${A.R}`);
    else ln(`  ${A.g}✓ Synced — you are ${m.role} of ${m.name} (${m.groupId})${A.R}`);
    return true;
  }
  if (parsed.command === "/send") {
    if (!state.services.inbox) { ln(`  ${A.D}Inbox not initialized${A.R}`); return true; }
    const target = parsed.args[0];
    const text = parsed.args.slice(1).join(" ");
    if (!target || !text) { ln(`  ${A.y}Usage: /send <session-id> <message>${A.R}`); return true; }
    const r = state.services.inbox.send(target, text);
    if (r.ok) ln(`  ${A.g}✓ Sent to ${target}${A.R}`);
    else ln(`  ${A.r}✕ ${r.error || "failed"}${A.R}`);
    return true;
  }
  return false;
}
