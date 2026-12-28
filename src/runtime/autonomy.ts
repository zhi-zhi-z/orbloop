// =============================================================================
// Group-level autonomy controller (ENGINE_MODE only).
//
// Extracted verbatim from src/repl.ts with explicit dependencies:
//  - state: live runtime state (reads/writes autonomy timers, wake timestamps,
//    pending wake peers, group/blackboard/inbox services)
//  - engineMode: CLI stays byte-identical (no polling)
//  - groups: group registry/namespace
//  - gate: canWakeOnMessage / cycleDue / pruneHour (pure schedulers)
//  - budget: groupSpendLastHour (rolling-hour spend)
//  - runner: via state.services.autonomyRunner (setAutonomyRunner)
//
// No import from ../repl.js — repl imports this module, never the reverse.
// NOTE: recentAsks / askBudget are NOT autonomy state; they stay in repl.
// =============================================================================
import type { ReadyRuntimeState } from "./state.js";
import type { WakePeer } from "../coordination/auto-receipt.js";
import { noteKind, noteWakes } from "../coordination/inbox.js";
import { canWakeOnMessage, cycleDue, pruneHour } from "../coordination/autonomy-gate.js";
import { groupSpendLastHour } from "../coordination/group-budget.js";
import { EXTERNAL_PROMPT_MAX_CHARS, sanitizeExternal } from "../security/injection-guard.js";
import { reportError } from "../util/error-report.js";

export type AutonomyRunner = (input: string, opts?: { source?: "user" | "autonomous" }) => void;

interface AutonomyGate {
  canWakeOnMessage: typeof canWakeOnMessage;
  cycleDue: typeof cycleDue;
  pruneHour: typeof pruneHour;
}
interface AutonomyBudget {
  groupSpendLastHour: typeof groupSpendLastHour;
}
export interface AutonomyDeps {
  state: ReadyRuntimeState;
  engineMode: boolean;
  groups: typeof import("../coordination/groups.js");
  gate?: AutonomyGate;
  budget?: AutonomyBudget;
  pollMs?: number;
}
export interface AutonomyController {
  start: () => void;
  tick: () => void;
  setRunner: (runner: AutonomyRunner | null) => void;
  setBackgroundBusy: (busy: boolean) => void;
}

/**
 * Restricted tool set for autonomous turns — mirrors the Responder's read-only
 * allowlist plus intra-group messaging and the notification tool. State-changing
 * operations (write/edit/bash/delegate/...) are excluded by design: an agent
 * running without a human watching must not mutate the filesystem or spawn
 * cascading work. Both namespace aliases are allowed (orbloop: + claude-code:),
 * since the LLM may emit either after desanitization.
 */
export const AUTONOMOUS_TOOL_FQNS: ReadonlySet<string> = new Set([
  "orbloop:read", "orbloop:ls", "orbloop:find", "orbloop:view",
  "orbloop:search", "orbloop:grep", "orbloop:git", "orbloop:memory",
  "orbloop:websearch", "orbloop:webfetch",
  "orbloop:notify", "orbloop:send_message", "orbloop:ask", "orbloop:ask_user",
  "orbloop:instances", "orbloop:groups", "orbloop:group_report",
  "claude-code:read", "claude-code:ls", "claude-code:find", "claude-code:view",
  "claude-code:search", "claude-code:grep", "claude-code:git", "claude-code:memory",
  "claude-code:websearch", "claude-code:webfetch",
  "claude-code:notify", "claude-code:send_message", "claude-code:ask", "claude-code:ask_user",
  "claude-code:instances", "claude-code:groups", "claude-code:group_report",
]);

/** Canonical names shown to the agent in the autonomous-mode directive. */
export const AUTONOMOUS_TOOL_NAMES = [...AUTONOMOUS_TOOL_FQNS]
  .filter((fqn) => fqn.startsWith("orbloop:"))
  .map((fqn) => fqn.replace(":", "_"))
  .join(", ");

function resolvePollMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  const n = parseInt(process.env["ORBLOOP_AUTONOMY_POLL_MS"] ?? "4000", 10);
  return Number.isFinite(n) && n > 0 ? n : 4000;
}

export function createAutonomyController(deps: AutonomyDeps): AutonomyController {
  const state = deps.state;
  const engineMode = deps.engineMode;
  const groups = deps.groups;
  const gate: AutonomyGate = deps.gate ?? { canWakeOnMessage, cycleDue, pruneHour };
  const budget: AutonomyBudget = deps.budget ?? { groupSpendLastHour };
  const pollMs = resolvePollMs(deps.pollMs);

  /** A compact fingerprint of "observable change" for 7×24 mode: unread notes +
   *  same-group members' blackboard state / last task / last result + running
   *  subtasks. No change → the always-cycle does not burn LLM tokens. */
  function autonomyChangeFingerprint(): string {
    const parts: string[] = [];
    try {
      const notes = (state.services.inbox?.readOwnInbox(false) ?? []).filter((m: any) => m.type !== "ask" && m.type !== "reply" && noteWakes(m));
      if (notes.length > 0) parts.push(`notes:${notes.map((n: any) => n.id).join(",")}`);
      if (state.services.myGroupContext) {
        const memberSids = new Set(groups.getGroup(state.services.myGroupContext.groupId)?.members.map((m) => m.sessionId) ?? []);
        for (const o of state.services.blackboard?.list() ?? []) {
          if (!memberSids.has(o.sessionId)) continue;
          parts.push(`${o.sessionId}:${o.state}:${o.lastTask || ""}:${o.lastResult || ""}`);
        }
      }
      if ((state.services.subtaskRegistry?.listRunning().length ?? 0) > 0) parts.push("subtasks");
    } catch  (e){ /* best-effort */  reportError("runtime.autonomy", e); }
    return parts.join("|");
  }

  /** Build the Chinese autonomous-turn directive (role-aware escalation rules). */
  function buildAutonomyDirective(source: "message" | "patrol" | "always", notes: any[]): string {
    const isLead = state.services.myGroupContext?.role === "lead";
    const groupName = (() => { try { return groups.getGroup(state.services.myGroupContext!.groupId)?.name ?? ""; } catch { return ""; } })();
    const rawNoteLines = notes.map((m: any) => `- [${m.from.name}@${m.from.device}] ${String(m.text).slice(0, 200)}`).join("\n");
    const noteLines = rawNoteLines
      ? sanitizeExternal(rawNoteLines, "peer messages", undefined, { maxChars: EXTERNAL_PROMPT_MAX_CHARS })
      : "";
    const round = source === "message" ? "MESSAGE" : source === "patrol" ? "PATROL" : "AUTONOMOUS-CYCLE";
    const wakeNote =
      source === "message"
        ? "你被唤醒是因为收到一条新消息。"
        : source === "patrol"
          ? "现在到了定时巡检时间。"
          : "现在是自主循环的自检时刻。";
    const reportRule = isLead
      ? "发现需要用户注意的紧急事项时，直接调用 orbloop_notify（附简洁标题+内容）弹出桌面通知，用户会立刻看到。"
      : "向你的主代理通过 orbloop_send_message 或 orbloop_ask 汇报进展与发现；若情况紧急且主代理不可达，可调用 orbloop_notify 直接提醒用户。";
    const protocolRule = isLead
      ? "- 组内消息分型：kind=task 派活、result 收交付、status 仅进度（不唤醒）、chat 不要发。整轮完成必须调用 orbloop_group_report 一次，作为收口。"
      : "- 组内消息分型：用 kind=result 回交付，status 仅进度（不唤醒）；不要发 chat。";
    return `[自主运行 ${round}]
${wakeNote}
组：${groupName}。你是该组的${isLead ? "主代理 LEAD" : "成员 MEMBER"}。
${noteLines ? `需要处理的新消息：\n${noteLines}` : "当前没有新消息。"}
当前处于自主运行模式：你只能使用以下工具：${AUTONOMOUS_TOOL_NAMES}。
禁止写文件、编辑文件、执行 bash 或任何改变系统状态的操作（消息与通知除外）。
需要用户澄清或做决定时，可调用 orbloop_ask_user 向用户提问——若用户未立即查看，你会在其会话列表亮起小红点等待作答，最迟 10 分钟超时；超时或取消后请基于已有信息按最佳判断继续。
若任务需要超出此范围的能力，调用 orbloop_notify 请用户手动处理。
${reportRule}
${protocolRule}
若没有可执行的工作，简述当前现状后停止，不得空转或循环。`;
  }

  /** One autonomy tick: decide whether to wake, then push a turn via the runner. */
  function autonomyTick(): void {
    if (!engineMode || !state.services.autonomyRunner) return; // CLI / runner-not-wired → inert
    if (state.mainQueryActive) return;                 // a user query is running or queued
    if (!state.services.myGroupContext) return;                 // only grouped agents self-run
    let g: any = null;
    try { g = groups.getGroup(state.services.myGroupContext.groupId); } catch { return; }
    if (!g) return;
    const auto = groups.groupAutonomy(g);
    if (auto.mode === "off") return;
    // Members are strictly reactive: only the lead runs patrol/always cycles.
    if (auto.mode !== "on-message" && state.services.myGroupContext.role !== "lead") return;

    const now = Date.now();

    // Finalize guard: the lead dispatched work and members are all idle, but the
    // lead never called group_report. Nudge it once instead of leaving the boss
    // with "dispatched / waiting" as the last message.
    if (state.pendingGroupFinalize && state.services.myGroupContext.role === "lead") {
      const members = g.members.filter((m: any) => m.sessionId !== state.sessionId);
      const live = new Map((state.services.blackboard?.list() ?? []).map((o: any) => [String(o.sessionId), String(o.state ?? "idle")]));
      const allIdle = members.length > 0 && members.every((m: any) => live.get(m.sessionId) !== "reasoning");
      const spend = budget.groupSpendLastHour(g.id, now);
      if (allIdle && spend.turns < auto.maxTurnsPerHour && spend.tokens < auto.maxTokensPerHour) {
        state.pendingGroupFinalize = false;
        state.pendingWakePeers = [];
        state.groupReportCalledThisTurn = false;
        state.services.lastAutoAt = now;
        state.services.autonomyTurnTimes = gate.pruneHour([...state.services.autonomyTurnTimes, now], now);
        try { state.services.autonomyRunner("[FINALIZE] 组员都已空闲，但你还没有收口。调用 orbloop_group_report 一次，用一段话汇报结果与交付物路径；不要发进度消息。", { source: "autonomous" }); } catch  (e){ /* never break */  reportError("runtime.autonomy", e); }
        return;
      }
    }

    let notes: any[] = [];
    try { notes = (state.services.inbox?.readOwnInbox(false) ?? []).filter((m: any) => m.type !== "ask" && m.type !== "reply" && noteWakes(m)); } catch { return; }

    // Trigger priority: message > patrol > always-cycle. At most one round per tick.
    let source: "message" | "patrol" | "always" | null = null;
    let fp = "";
    if (notes.length > 0) {
      if (!gate.canWakeOnMessage({
        now,
        lastAt: state.services.lastMessageWakeAt,
        cooldownMs: auto.onMessageCooldownSec * 1000,
        turnTimes: state.services.autonomyTurnTimes,
        maxTurnsPerHour: auto.maxTurnsPerHour,
      })) return; // leave notes unread; next poll retries cheaply
      source = "message";
    } else if (auto.mode === "patrol") {
      fp = autonomyChangeFingerprint();
      if (gate.cycleDue({ mode: "patrol", role: state.services.myGroupContext.role, now, lastAt: state.services.lastPatrolAt, intervalMs: auto.patrolIntervalMin * 60_000, currentFp: fp, lastFp: state.services.lastChangeFp })) {
        source = "patrol";
      }
    } else if (auto.mode === "always") {
      fp = autonomyChangeFingerprint();
      if (gate.cycleDue({ mode: "always", role: state.services.myGroupContext.role, now, lastAt: state.services.lastAutoAt, intervalMs: auto.alwaysCooldownMin * 60_000, currentFp: fp, lastFp: state.services.lastChangeFp })) {
        source = "always";
      }
    }
    if (!source) return;
    if (gate.pruneHour(state.services.autonomyTurnTimes, now).length >= auto.maxTurnsPerHour) return;
    const usage = budget.groupSpendLastHour(g.id, now);
    if (usage.turns >= auto.maxTurnsPerHour || usage.tokens >= auto.maxTokensPerHour) return;

    state.pendingWakePeers = [];
    if (source === "message") {
      const bySid = new Map<string, WakePeer>();
      for (const m of notes) {
        bySid.set(String(m.from?.sessionId ?? ""), {
          sessionId: String(m.from?.sessionId ?? ""),
          name: String(m.from?.name ?? "peer"),
          kind: noteKind(m),
        });
      }
      state.pendingWakePeers = [...bySid.values()].filter((p) => p.sessionId);
    }
    state.groupReportCalledThisTurn = false;

    state.services.lastAutoAt = now;
    if (source === "message") state.services.lastMessageWakeAt = now;
    if (source === "patrol") state.services.lastPatrolAt = now;
    if (fp) state.services.lastChangeFp = fp;
    state.services.autonomyTurnTimes = gate.pruneHour([...state.services.autonomyTurnTimes, now], now);
    try { state.services.autonomyRunner(buildAutonomyDirective(source, notes), { source: "autonomous" }); } catch  (e){ /* never break */  reportError("runtime.autonomy", e); }
  }

  /** Start the autonomy poller. Inert in CLI mode (no runner) and on re-entry. */
  function start(): void {
    if (state.services.autonomyTimer || !engineMode) return;
    state.services.autonomyTimer = setInterval(() => { try { autonomyTick(); } catch  (e){ /* never break the loop */  reportError("runtime.autonomy", e); } }, pollMs);
    state.services.autonomyTimer.unref?.();
  }

  function setRunner(runner: AutonomyRunner | null): void {
    state.services.autonomyRunner = runner;
  }
  function setBackgroundBusy(busy: boolean): void {
    state.services.backgroundTaskBusy = busy;
  }

  return { start, tick: autonomyTick, setRunner, setBackgroundBusy };
}
