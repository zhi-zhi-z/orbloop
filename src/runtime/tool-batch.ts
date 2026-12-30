import { reportError } from "../util/error-report.js";

// =============================================================================
// Tool batch — extracted from queryLoop's ACT phase (Phase 4).
//
// Owns one assistant turn's tool batch:
//   plan (danger/cross-group/autonomy gates) → serial permission pre-pass →
//   IN boxes → spinner → concurrent execution (finish_task control tool,
//   bash tree-diff + telemetry) → ordered tool-result messages/file indexing →
//   auto-verify feedback.
//
// UI/logging/persistence stay injected callbacks so repl formatting and order
// are preserved; finish/todo/goal/verify state is returned to the caller.
// =============================================================================

import { resolve as resolvePath } from "node:path";
import { statSync } from "node:fs";
import { slicePairSafe } from "../llm/sanitize.js";
import { withConcurrency } from "../util/concurrency.js";
import {
  registerSessionFile,
  registerBashCommand,
  classifyKind,
  snapshotDirTreeAsync,
  diffPostScan,
  diffDirTree,
} from "../session/file-index.js";
import { commandSnapshotMode } from "../security/command-actions.js";
import { deleteVerdict } from "../security/paths.js";
import type { TurnState } from "./state.js";
import type { AgentGroup, Membership } from "../coordination/groups.js";
import type { PlanItem } from "../orchestration/task-tree.js";
import type { FormattedMessage } from "../types/messages.js";
import type { TaskStatus } from "../types/orchestration.js";
import { captureFileBefore } from "../session/file-diff.js";

type ToolArgs = Record<string, unknown>;
interface ToolCallLike { id: string; name: string; args: ToolArgs }
interface ToolResultLike { success: boolean; output: string; error?: string; modifiedFiles?: string[] }
interface ToolVerifyResult { ran?: boolean; pass?: boolean; summary?: string; errors?: string[] }
interface BatchGroupPolicy { allowViewOthers?: boolean; allowMessageOthers?: boolean }

interface ToolBatchPlanItem {
  tc: ToolCallLike;
  fqn: string;
  finish: boolean;
  dangerous: boolean;
  allowed: boolean;
  blocked: boolean;
  autonomyBlocked: boolean;
  /** Autonomous + dangerous, but group policy does not allow it (hard deny). */
  autonomyDangerBlocked: boolean;
  /** Set when the bash classifier returned `caution`: surfaced to the prompt/audit. */
  cautionReason?: string;
  /** Refused before execution by the shared delete judgment (issue #76): the
   *  reason is shown to the model verbatim, including the exit. */
  denyReason?: string;
  /** `orbloop:rm` on the approvable protected tier: the ONE confirmation this
   *  call needed has already happened in the pre-pass. */
  protectedDeleteApproved?: boolean;
}

export interface ToolBatchInput {
  toolCalls: ToolCallLike[];
  isAutonomous: boolean;
  sessionId: string;
  myGroupContext: Membership | null;
  groups: {
    isCrossGroupToolCall: (fqn: string, args: ToolArgs, ctx: Membership | null) => boolean;
    getGroup: (id: string) => AgentGroup | null;
    groupPolicy: (g: AgentGroup) => BatchGroupPolicy;
    groupAllowsAutoDangerous: (member: { groupId?: string; role?: string } | null | undefined) => boolean;
  };
  toolRegistry: { resolve: (fqn: string) => { dangerous?: boolean } | null | undefined };
  toolExecutor: { execute: (fqn: string, args: ToolArgs, ctx: any) => Promise<ToolResultLike> };
  autonomousToolFqns: ReadonlySet<string>;
  resolveToolFqn: (name: string) => string;
  askPermission: (toolName: string, args: ToolArgs, caution?: string) => Promise<boolean>;
  askPermissionLocked: (toolName: string, args: ToolArgs, caution?: string) => Promise<boolean>;
  /** Protected-delete confirmation (`orbloop:rm` on node_modules): one explicit
   *  one-shot question that no `[a]`/`[A]`/session grant and no permissionMode
   *  can auto-answer, and that is never cached (issue #76 review). Absent (worker
   *  / headless) → the delete is refused. */
  askProtectedDelete: (path: string, verdict: { reason: string; exit: string }) => Promise<boolean>;
  /** Injected bash classifier; returns caution/dangerous classification for a command. */
  classifyBash?: (cmd: string, cwd?: string) => { class: string; reason?: string } | null;
  /** Called once per caution command, before permission/execution (log + audit). */
  onCaution?: (reason: string, args: ToolArgs) => void;
  printInBox: (fqn: string, args: ToolArgs) => void;
  printOutBox: (fqn: string, r: { success?: boolean; output?: string; error?: string }) => void;
  /** `args` lets the truncation marker name a concrete offset to continue from. */
  sanitizeToolOutput: (output: string, fqn?: string, opts?: { args?: Record<string, unknown> }) => string;
  startSpinner: () => () => void;
  setToolAbortGlobal: (fn: (() => void) | null) => void;
  isGlobalAborted: () => boolean;
  autoVerify: (cwd: string, modifiedFiles: string[]) => Promise<ToolVerifyResult>;
  onVerifyFail: (vres: ToolVerifyResult) => void;
  onVerifyPass: (vres: ToolVerifyResult) => void;
  logEvent: (type: string, payload: Record<string, unknown>) => void;
  emitEngine: (event: any) => void;
  telemetry: { recordTool: (x: { name: string; success: boolean; durationMs: number }) => void };
  messages: unknown[];
  cwd?: string;
  /** Actual bash default cwd (selected workspace, not necessarily process.cwd()). */
  bashCwd?: string;
  maxConcurrentTools?: number;
  taskRegistry?: { updateStatus: (id: string, status: TaskStatus, resultSummary?: string, errorMessage?: string) => void };
  /** Live state accessors: patched toolExecutor (plan_tasks/update_todo) can
   *  replace todoList during the batch, so never hold a stale copy. */
  getTodoList: () => PlanItem[];
  setTodoList: (list: PlanItem[]) => void;
  setActiveGoal: (goal: string) => void;
  setGoalRow: (row: FormattedMessage | null) => void;
  /** Per-turn control/verify state shared with queryLoop. */
  turn: TurnState;
  saveSessionState: (quiet?: boolean) => void;
}

export interface ToolBatchResult {
  modifiedFiles: string[];
  results: ToolResultLike[];
}

export async function runToolBatch(input: ToolBatchInput): Promise<ToolBatchResult> {
  const cwd = input.cwd ?? process.cwd();
  const bashCwd = input.bashCwd ?? cwd;
  const maxConcurrent = input.maxConcurrentTools ?? 6;
  const turn = input.turn;

  // ---- permission pre-pass (serial) → concurrent execution ----
  const plan: ToolBatchPlanItem[] = input.toolCalls.map((tc) => {
    const fqn = input.resolveToolFqn(tc.name);
    // Static danger + dynamic cross-group gate: a grouped instance sending an
    // ask/send_message to a DIFFERENT group (or an ungrouped target) is treated
    // as dangerous → the existing permission prompt fires. Same-group targets
    // stay dangerous:false → auto-allowed (intra-group delegation needs no approval).
    const base = !!input.toolRegistry.resolve(fqn)?.dangerous;
    const cross = input.groups.isCrossGroupToolCall(fqn, tc.args ?? {}, input.myGroupContext);
    // Base-config toggle: allowMessageOthers=false → external contact is hard-
    // denied (no permission prompt at all). The prompt path only applies when
    // the toggle is ON.
    let blocked = false;
    if (cross && input.myGroupContext) {
      try {
        const g0 = input.groups.getGroup(input.myGroupContext.groupId);
        if (g0 && !input.groups.groupPolicy(g0).allowMessageOthers) blocked = true;
      } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* corrupt group — treat as open */ }
    }
    // Autonomous turns: any tool outside the restricted set is HARD-denied at
    // the plan level (no permission prompt — an unattended agent must not nag).
    const autonomyBlocked = input.isAutonomous && !input.autonomousToolFqns.has(fqn);
    let cautionReason: string | undefined;
    if (/:bash$/.test(fqn) && typeof tc.args?.command === "string") {
      const toolCwd = typeof tc.args?.cwd === "string" && tc.args.cwd.trim() ? tc.args.cwd : bashCwd;
      const cls = input.classifyBash?.(tc.args.command, toolCwd);
      if (cls?.class === "caution") cautionReason = cls.reason || "caution command";
    }
    const dangerous = base || (cross && !blocked) || !!cautionReason;
    // Autonomous dangerous tools are a separate, explicit policy: only the
    // group LEAD may run them, and only when allowAutonomousDangerous=true.
    // permissionMode=bypass must NOT auto-approve them during autonomous turns.
    const autoDangerAllowed = input.isAutonomous && typeof input.groups?.groupAllowsAutoDangerous === "function"
      && input.groups.groupAllowsAutoDangerous(input.myGroupContext) === true;
    const autonomyDangerBlocked = input.isAutonomous && dangerous && !autoDangerAllowed;
    return { tc, fqn, finish: fqn === "orbloop:finish_task", dangerous: input.isAutonomous ? false : dangerous, allowed: true, blocked, autonomyBlocked, autonomyDangerBlocked, cautionReason };
  });

  // askPermission is a single-stdin listener — the pre-pass MUST stay serial.
  input.setToolAbortGlobal(null); // Clean up stale abort
  for (const item of plan) {
    if (item.autonomyBlocked || item.autonomyDangerBlocked) continue; // denied below — never prompt on autonomous turns
    if (item.cautionReason) input.onCaution?.(item.cautionReason, item.tc.args);
    // ONE confirmation per delete (issue #76 review): the shared delete verdict
    // decides before the generic dangerous prompt, so `rm node_modules` asks a
    // single explicit question and never the "allow rm?" + "really node_modules?"
    // pair. A deny verdict never prompts at all — it is refused with its exit.
    const rmTarget = item.fqn === "orbloop:rm" && typeof item.tc.args?.path === "string" && item.tc.args.path.trim()
      ? item.tc.args.path
      : null;
    const del = rmTarget ? deleteVerdict(rmTarget) : null;
    if (del && del.kind === "deny") {
      item.allowed = false;
      item.denyReason = del.reason;
      continue;
    }
    if (del && del.kind === "needs-approval") {
      // No prompt on autonomous turns and no channel in a worker/headless runtime
      // → refuse instead of deleting.
      item.allowed = !input.isAutonomous && typeof input.askProtectedDelete === "function"
        ? await input.askProtectedDelete(rmTarget!, { reason: del.reason, exit: del.exit })
        : false;
      item.protectedDeleteApproved = item.allowed;
      if (!item.allowed) item.denyReason = `DENIED: ${del.reason}\n需要单独确认才能删除。出口：${del.exit}`;
      continue;
    }
    if (item.dangerous) {
      item.allowed = await input.askPermission(item.fqn.replace(/:/g, "_"), item.tc.args, item.cautionReason);
    }
  }

  // Pre-images for direct write/edit/rm operations: the desktop can review a
  // non-git change via file_diff even when git diff has no baseline. First
  // capture per (session,path) wins; capture is bounded and never throws.
  for (const item of plan) {
    if (!item.allowed || item.blocked || item.autonomyBlocked || item.autonomyDangerBlocked) continue;
    if (!/:(write|edit|rm)$/.test(item.fqn)) continue;
    const p = item.tc.args && typeof item.tc.args.path === "string" ? item.tc.args.path : "";
    if (!p) continue;
    try { captureFileBefore(input.sessionId, resolvePath(p)); }
    catch (e) { reportError("runtime.tool-batch", e); }
  }

  // IN boxes — all upfront, original order (byte-identical to serial loop)
  for (const item of plan) input.printInBox(item.fqn, item.tc.args);

  // Spinner animation while tools execute
  const stopSpinner = input.startSpinner();
  // Shared abort set — Ctrl+C aborts every running tool at once
  const abortSet = new Set<() => void>();
  input.setToolAbortGlobal(() => { for (const cb of abortSet) cb(); });

  try {
    const modifiedFiles: string[] = [];
    const results: ToolResultLike[] = new Array(plan.length);
    await withConcurrency(plan, maxConcurrent, async (item, index) => {
      let r: ToolResultLike;
      if (input.isGlobalAborted()) {
        r = { success: false, output: "", error: "Interrupted by user" };
      } else if (item.autonomyBlocked) {
        r = { success: false, output: "", error: "Denied: 自主运行模式下禁止该操作，需要时通知用户手动执行" };
      } else if (item.autonomyDangerBlocked) {
        r = { success: false, output: "", error: "Denied: autonomous dangerous tool requires group lead and allowAutonomousDangerous=true" };
      } else if (item.denyReason) {
        // Refused by the shared delete judgment (or the user declined the one
        // protected-delete confirmation): the reason carries the exit.
        r = { success: false, output: "", error: item.denyReason };
      } else if (item.blocked) {
        r = { success: false, output: "", error: "Denied: your group's policy forbids messaging agents outside the group" };
      } else if (!item.allowed) {
        r = { success: false, output: "", error: "Denied by user" };
      } else if (item.finish) {
        // Control tool: never reaches the shared executor (workers can't
        // finish the coordinator's task).
        turn.finishRequested = true;
        turn.finishSummary = String((item.tc.args as any)?.summary ?? "").slice(0, 1000);
        turn.finishStatus = String((item.tc.args as any)?.status ?? "done").trim().toLowerCase() === "blocked" ? "blocked" : "done";
        if (turn.finishStatus === "blocked") input.logEvent("TASK_BLOCKED", { summary: turn.finishSummary });
        // An explicit finish ends the plan: stale pending rows must not
        // trigger the continuation guard on the next turn.
        for (const t of input.getTodoList()) {
          input.taskRegistry?.updateStatus(
            String(t.id),
            t.status === "completed" ? "completed" : "failed",
            undefined,
            t.status === "completed" ? undefined : (turn.finishStatus === "blocked" ? "finish_task:blocked" : "finish_task"),
          );
        }
        input.setTodoList([]);
        input.setActiveGoal("");
        input.setGoalRow(null);
        try { input.emitEngine({ type: "todo", todos: [] }); } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* desktop event is best-effort */ }
        r = { success: true, output: `Task ${turn.finishStatus === "blocked" ? "blocked" : "finished"}: ${turn.finishSummary}` };
      } else {
        const taskAborts = new Set<() => void>();
        const toolStart = Date.now();
        // A bash call may write files whose paths never appear on its command
        // line — inline code (`python -c "…img.save('x.png')"`), heredocs,
        // generators. Snapshot the tree it runs in and diff after success to
        // attribute those files to THIS tool call; the diff is persisted as a
        // FILE_WRITTEN transcript line so the restart rebuild sees the same.
        const _bashCmd = /:bash$/.test(item.fqn) && item.tc.args && typeof item.tc.args.command === "string" ? item.tc.args.command : null;
        const _bashCwd = (item.tc.args && typeof item.tc.args.cwd === "string" && item.tc.args.cwd.trim() ? item.tc.args.cwd : bashCwd);
        const _bashMode = _bashCmd ? commandSnapshotMode(_bashCmd) : "none";
        const _bashBefore = _bashMode === "before-after" ? await snapshotDirTreeAsync(_bashCwd) : null;
        const _bashStartedAt = Date.now();
        try {
          r = input.toolExecutor
            ? await input.toolExecutor.execute(item.fqn, item.tc.args, {
                agentId: "coordinator",
                instanceId: "",
                emit: () => {},
                getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }),
                onAbort: (cb: () => void) => { abortSet.add(cb); taskAborts.add(cb); },
                onWriteOutsideWorkspace: async (path: string) => input.askPermissionLocked("write_outside_workspace", { path }),
                // The protected-delete confirmation already happened in the
                // pre-pass (exactly once); the tool only needs that verdict.
                onProtectedDelete: async () => item.protectedDeleteApproved === true,
              } as any)
            : { success: false, output: "", error: "no executor" };
        } catch (e: unknown) { r = { success: false, output: "", error: (e as Error)?.message ?? String(e) }; }
        finally { for (const cb of taskAborts) abortSet.delete(cb); }
        input.telemetry.recordTool({ name: item.fqn, success: !!r?.success, durationMs: Date.now() - toolStart });
        if (_bashCmd && _bashMode !== "none" && r?.success) {
          try {
            const changes = _bashMode === "post-only"
              ? await diffPostScan(_bashCwd, _bashStartedAt)
              : (_bashBefore ? diffDirTree(_bashBefore, await snapshotDirTreeAsync(_bashCwd)) : []);
            for (const ch of changes) {
              registerSessionFile(input.sessionId, ch.op, ch.abs, item.tc.id);
              input.logEvent("FILE_WRITTEN", { toolCallId: item.tc.id, op: ch.op, path: ch.abs });
              input.emitEngine({ type: "file_written", sessionId: input.sessionId, path: ch.abs, name: ch.abs.split(/[\\/]/).pop() || ch.abs, size: ch.size, mtimeMs: ch.mtimeMs, op: ch.op, kind: classifyKind(ch.abs), toolCallId: item.tc.id });
            }
          } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* bash tree-diff is best-effort — never break tool execution */ }
        }
      }
      results[index] = r;
      if (Array.isArray(r?.modifiedFiles)) modifiedFiles.push(...r.modifiedFiles);
      input.printOutBox(item.fqn, r); // atomic per-task print — single-threaded event loop → no interleave
    });

    // Push results to messages in ORIGINAL order (toolCallId pairing)
    for (let i = 0; i < plan.length; i++) {
      const tc = plan[i].tc;
      const r = results[i] || { success: false, output: "", error: "no result" };
      const capOpts = { args: plan[i].tc.args };
      const cleanOutput = r.success ? input.sanitizeToolOutput(r.output, plan[i].fqn, capOpts) : `${r.error}\n\nFull output:\n${input.sanitizeToolOutput(r.output || "", plan[i].fqn, capOpts)}`;
      input.messages.push({ role: "tool", content: cleanOutput, toolCallId: tc.id, toolName: plan[i].fqn, fqn: plan[i].fqn, name: plan[i].fqn });
      input.logEvent("TOOL_RESULT", { toolCallId: tc.id, success: !!r.success, output: slicePairSafe(String(r.output || r.error || ""), 0, 500), fqn: plan[i].fqn, name: tc.name });
      input.emitEngine({ type: "tool_result", toolCallId: tc.id, fqn: plan[i].fqn, name: tc.name, success: !!r.success, output: String(r.output || r.error || ""), error: r.error });
      // File-index: successful write/edit/read of a path → record it (authoritative
      // for this conversation's file list) and stream a file_written event so the
      // desktop can render a chip under this tool message immediately. Detection is
      // by FQN suffix — never by the output text, whose template the coordinator
      // overrides ("Written NNB to ...") and which is truncated to 500 chars on disk.
      if (r.success && tc.args && typeof tc.args.path === "string") {
        const _fqn = plan[i].fqn;
        const _op = _fqn.endsWith(":write") ? "write" as const : _fqn.endsWith(":edit") ? "edit" as const : _fqn.endsWith(":rm") ? "delete" as const : _fqn.endsWith(":read") ? "read" as const : null;
        if (_op) {
          try {
            const abs = resolvePath(tc.args.path);
            registerSessionFile(input.sessionId, _op, abs, tc.id);
            if (_op === "delete") {
              input.logEvent("FILE_WRITTEN", { toolCallId: tc.id, op: "delete", path: abs });
              input.emitEngine({ type: "file_written", sessionId: input.sessionId, path: abs, name: abs.split(/[\\/]/).pop() || abs, size: 0, mtimeMs: Date.now(), op: "delete", kind: classifyKind(abs), toolCallId: tc.id });
            } else {
              const st = statSync(abs);
              if (st.isFile()) {
              input.emitEngine({ type: "file_written", sessionId: input.sessionId, path: abs, name: abs.split(/[\\/]/).pop() || abs, size: st.size, mtimeMs: st.mtimeMs, op: _op, kind: classifyKind(abs), toolCallId: tc.id });
              }
            }
          } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* file vanished between write and record — nothing to index */ }
        }
      }
      // Bash: a successful shell command can produce/update files without ever
      // hitting a write/edit tool (cp/mv/touch, ffmpeg/convert/magick, > redirects,
      // generator scripts). Extract the paths it plausibly wrote and stream chips
      // under this bash tool message — same extraction the transcript rebuild uses,
      // so live chips and restart-rebuilt lists stay identical.
      if (r.success && /:bash$/.test(plan[i].fqn) && tc.args && typeof tc.args.command === "string") {
        try {
          const _cwd = typeof tc.args.cwd === "string" && tc.args.cwd.trim() ? tc.args.cwd : bashCwd;
          for (const eff of registerBashCommand(input.sessionId, tc.args.command, _cwd, tc.id)) {
            input.emitEngine({ type: "file_written", sessionId: input.sessionId, path: eff.path, name: eff.name, size: eff.size, mtimeMs: eff.mtimeMs, op: eff.op, kind: eff.kind, toolCallId: tc.id });
          }
        } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* bash file indexing is best-effort — never break the loop */ }
      }
    }

    // ---- Auto-verify after edits: catch compile errors, feed back for repair ----
    if (modifiedFiles.length > 0) {
      try {
        const vres = await input.autoVerify(cwd, modifiedFiles);
        if (vres.ran && !vres.pass) {
          input.onVerifyFail(vres);
          const liveTodos = input.getTodoList();
        const currentStep = liveTodos.find((t) => t.status === "in_progress") ?? liveTodos.find((t) => t.status === "pending");
          let blocked = false;
          if (currentStep) {
            const key = String(currentStep.id);
            turn.verifyFailures = key === turn.verifyStepKey ? turn.verifyFailures + 1 : 1;
            turn.verifyStepKey = key;
            if (turn.verifyFailures >= 2) {
              // Two failed verifications on the same plan step: stop letting
              // the model loop on it — cancel the step and surface the block.
              currentStep.status = "cancelled";
              input.taskRegistry?.updateStatus(String(currentStep.id), "failed", undefined, "auto-verify failed twice");
              input.logEvent("AUTO_VERIFY_BLOCKED", { step: currentStep.id, content: currentStep.content, summary: vres.summary });
              blocked = true;
              try { input.saveSessionState(true); } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* best-effort */ }
      try { input.emitEngine({ type: "todo", todos: liveTodos.map((t) => ({ id: t.id, content: t.content, status: t.status })) }); } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* best-effort */ }
            }
          }
          const stepNote = blocked
            ? ` Step ${currentStep!.id} was cancelled after two failed verifications. Return to the plan or report the block to the user.`
            : currentStep
              ? ` This is step ${currentStep.id}: ${currentStep.content}. Fix it, or mark that step cancelled and return to the plan.`
              : " Fix these errors, then continue the current task (do not replace the goal).";
          input.messages.push({ role: "system", content: `${vres.summary}\n${(vres.errors ?? []).join("\n")}\nThis step failed verification.${stepNote}` });
        } else if (vres.ran) {
          turn.verifyFailures = 0;
          turn.verifyStepKey = "";
          input.onVerifyPass(vres);
        }
      } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* never break the loop on verify failure */ }
    }

    // The spinner's own stop() erases the line it drew; nothing else is owed to
    // the screen (the old onBatchDone("\n\x1b[K") left a blank line per batch).
    stopSpinner();
    input.setToolAbortGlobal(null);
    return { modifiedFiles, results };
  } catch (e) {
    try { stopSpinner(); } catch  (__orbloopErr) { reportError("runtime.tool-batch", __orbloopErr);  /* best-effort */ }
    input.setToolAbortGlobal(null);
    throw e;
  }
}
