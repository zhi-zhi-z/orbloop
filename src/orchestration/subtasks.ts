import { reportError } from "../util/error-report.js";

// =============================================================================
// Subtask Registry (P1-B) — background workers + ticket polling
// The coordinator delegates independent subtasks to isolated workers that run
// a small self-contained ReAct loop with their own LLM context. Returns a
// ticket; the coordinator polls for the result without blocking its own loop.
// =============================================================================

import { randomUUID } from "node:crypto";

// The numbers a delegated worker actually runs under. They live next to the loop
// that enforces them — the only knobs are SubtaskRegistryDeps (per registry) and
// SubtaskSpawnOpts.maxTurns (per ticket); nothing reads a budget object.
const DEFAULT_WORKER_TIMEOUT_MS = 120_000; // ~2 minutes
const DEFAULT_WORKER_MAX_TURNS = 6;
const DEFAULT_WORKER_MAX_TOKENS = 2000;

export interface SubtaskState {
  ticketId: string;
  task: string;
  /** "worker" (default) — scout is not implemented in this repo. */
  kind?: "worker" | "scout";
  status: "running" | "completed" | "failed";
  result?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
  tokensUsed: number;
}

interface WorkerMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  toolCallId?: string;
}

export interface SubtaskSpawnOpts {
  kind?: "worker" | "scout";
  maxTurns?: number;
}

export interface SubtaskRegistryDeps {
  /** Lazy provider accessor — repl.ts holds the module-level provider. */
  provider: () => {
    call: (opts: {
      messages: WorkerMessage[];
      systemPrompt?: string;
      temperature?: number;
      maxTokens?: number;
      tools?: any[];
      toolChoice?: string;
      model?: string;
      signal?: AbortSignal;
    }) => AsyncIterable<any>;
  };
  /** Optional lazy model accessor (Worker slot model name). */
  model?: () => string | undefined;
  /** OpenAI-shaped tool list the worker may use (default: read-only tools). */
  buildWorkerTools: () => any[];
  /** Resolve explicitly granted tools (may include dangerous ones). */
  buildExtraTools?: (fqns: string[]) => any[];
  /** Execute a tool for the worker. `onAbort` lets a tool register a killer
   *  (e.g. bash registers taskkill) so cancellation really stops it. */
  executeTool: (
    fqn: string,
    args: any,
    kind?: any,
    onAbort?: (cb: () => void) => void,
  ) => Promise<{ success: boolean; output: string; error?: string }>;
  systemPromptFor: (task: string) => string;
  timeoutMs?: number;
  maxTurns?: number;
  maxTokens?: number;
  /** Max concurrently-running workers (spawn returns null beyond it). */
  maxConcurrent?: number;
}

interface RunControl {
  ac: AbortController;
  cancelled: boolean;
}

export class SubtaskRegistry {
  private states = new Map<string, SubtaskState>();
  private controls = new Map<string, RunControl>();
  private notified = new Set<string>();
  private deps: SubtaskRegistryDeps;

  constructor(deps: SubtaskRegistryDeps) {
    this.deps = deps;
  }

  /**
   * Start a background worker. Returns immediately with a ticket ID, or null
   * when the concurrency cap is reached (explicit failure beats silent queueing).
   */
  spawn(
    task: string,
    extraTools?: string[],
    kind?: "worker" | "scout",
    opts?: SubtaskSpawnOpts,
  ): string | null {
    const resolvedKind = kind ?? opts?.kind ?? "worker";
    // Scout is not implemented in this repo; every ticket is a worker.
    const effectiveKind: "worker" = "worker";
    void resolvedKind;

    const cap = this.deps.maxConcurrent ?? Infinity;
    if (Number.isFinite(cap) && this.listRunning().length >= cap) return null;

    const ticketId = `t-${randomUUID().slice(0, 8)}`;
    const state: SubtaskState = {
      ticketId,
      task,
      kind: effectiveKind,
      status: "running",
      startedAt: Date.now(),
      tokensUsed: 0,
    };
    this.states.set(ticketId, state);
    const control: RunControl = { ac: new AbortController(), cancelled: false };
    this.controls.set(ticketId, control);

    void this.runWorker(ticketId, state, control, extraTools ?? [], opts?.maxTurns).catch((e) => {
      if (state.status !== "running") return;
      state.status = "failed";
      state.error = e?.message ? String(e.message) : String(e);
      state.completedAt = Date.now();
    });
    return ticketId;
  }

  poll(ticketId: string): SubtaskState | null {
    return this.states.get(ticketId) ?? null;
  }

  listRunning(): SubtaskState[] {
    return [...this.states.values()].filter((s) => s.status === "running");
  }

  /** Every subtask in this session (running, completed, failed) — oldest first. */
  listAll(): SubtaskState[] {
    return [...this.states.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Stop every running ticket: abort the provider stream, invoke any tool killer
   * registered via onAbort, and settle the ticket immediately ("cancelled", not
   * "timed out"). Returns how many were still running.
   */
  cancelAll(): number {
    let cancelled = 0;
    for (const state of this.states.values()) {
      if (state.status !== "running") continue;
      const control = this.controls.get(state.ticketId);
      if (!control) continue;
      control.cancelled = true;
      state.status = "failed";
      state.error = "cancelled";
      state.completedAt = Date.now();
      try { control.ac.abort(); } catch  (__orbloopErr) { reportError("orchestration.subtasks", __orbloopErr);  /* already aborted */ }
      this.controls.delete(state.ticketId);
      cancelled++;
    }
    return cancelled;
  }

  /** Completed/failed tickets not handed out yet (each once) — the notice feed. */
  takeCompletedNotices(): Array<{ ticketId: string; task: string; kind: "worker" | "scout"; status: SubtaskState["status"]; result?: string; error?: string }> {
    const out: Array<{ ticketId: string; task: string; kind: "worker" | "scout"; status: SubtaskState["status"]; result?: string; error?: string }> = [];
    for (const state of this.states.values()) {
      if (state.status === "running" || this.notified.has(state.ticketId)) continue;
      this.notified.add(state.ticketId);
      out.push({
        ticketId: state.ticketId,
        task: state.task,
        kind: state.kind ?? "worker",
        status: state.status,
        result: state.result,
        error: state.error,
      });
    }
    return out;
  }

  private async runWorker(
    ticketId: string,
    state: SubtaskState,
    control: RunControl,
    extraTools: string[],
    ticketMaxTurns?: number,
  ): Promise<void> {
    const provider = this.deps.provider();
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!control.cancelled) {
        try { control.ac.abort(); } catch  (__orbloopErr) { reportError("orchestration.subtasks", __orbloopErr);  /* already aborted */ }
      }
    }, timeoutMs);
    const maxTurns = ticketMaxTurns ?? this.deps.maxTurns ?? DEFAULT_WORKER_MAX_TURNS;
    const signal = control.ac.signal;

    const tools = this.deps.buildWorkerTools();
    if (extraTools.length > 0) {
      const extras = this.deps.buildExtraTools
        ? this.deps.buildExtraTools(extraTools)
        : this.deps.buildWorkerTools().filter((t) => extraTools.some((fqn) => fqn.replace(/:/g, "_") === t.name));
      for (const extra of extras) {
        if (extra && !tools.some((t) => t.name === extra.name)) tools.push(extra);
      }
    }

    const messages: WorkerMessage[] = [{ role: "system", content: this.deps.systemPromptFor(state.task) }];

    const settleAborted = (): void => {
      if (state.status !== "running") return;
      state.status = "failed";
      state.error = control.cancelled ? "cancelled" : `Subtask timed out after ${timeoutMs / 1000}s`;
      state.completedAt = Date.now();
    };

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        if (signal.aborted) { settleAborted(); return; }
        let text = "";
        const toolCalls: Array<{ id: string; name: string; args: any }> = [];
        try {
          const model = this.deps.model?.();
          const stream = provider.call({
            messages,
            tools,
            temperature: 0.2,
            maxTokens: this.deps.maxTokens ?? DEFAULT_WORKER_MAX_TOKENS,
            toolChoice: "auto",
            ...(model ? { model } : {}),
            signal,
          });
          for await (const c of stream) {
            if (c.type === "text_delta") text += (c.delta ?? "");
            if (c.type === "tool_use_stop" && c.parsedArgs) {
              toolCalls.push({
                id: c.id,
                name: ((c.name ?? "") as string).replace(/_/g, ":"),
                args: c.parsedArgs,
              });
            }
            if (c.type === "usage") state.tokensUsed += (c.totalTokens ?? 0);
          }
        } catch (e: any) {
          if (e?.name === "AbortError" || signal.aborted) { settleAborted(); return; }
          if (state.status !== "running") return;
          state.status = "failed";
          state.error = e?.message ? String(e.message) : String(e);
          return;
        }

        if (signal.aborted) { settleAborted(); return; }

        if (toolCalls.length === 0) {
          if (state.status !== "running") return;
          state.status = "completed";
          state.result = text.trim() || "(empty response)";
          return;
        }

        messages.push({
          role: "assistant",
          content: text || "",
          toolCalls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name.replace(/:/g, "_"), arguments: JSON.stringify(tc.args) },
          })),
        });

        for (const tc of toolCalls) {
          if (signal.aborted) { settleAborted(); return; }
          let killer: (() => void) | undefined;
          const onAbort = (cb: () => void): void => {
            killer = cb;
            if (signal.aborted) { try { cb(); } catch  (__orbloopErr) { reportError("orchestration.subtasks", __orbloopErr);  /* killer must not throw */ } }
          };
          const onSignalAbort = (): void => { if (killer) { try { killer(); } catch  (__orbloopErr) { reportError("orchestration.subtasks", __orbloopErr);  /* ignore */ } } };
          signal.addEventListener("abort", onSignalAbort, { once: true });

          let r: { success: boolean; output: string; error?: string } | null;
          try {
            r = await Promise.race([
              Promise.resolve(this.deps.executeTool(tc.name, tc.args, undefined, onAbort)).catch((e: any) => ({
                success: false,
                output: "",
                error: e?.message ? String(e.message) : String(e),
              })),
              new Promise<null>((resolve) => {
                if (signal.aborted) return resolve(null);
                signal.addEventListener("abort", () => resolve(null), { once: true });
              }),
            ]);
          } catch (e: any) {
            r = { success: false, output: "", error: e?.message ? String(e.message) : String(e) };
          } finally {
            signal.removeEventListener("abort", onSignalAbort);
          }

          if (r === null) { settleAborted(); return; }
          const content = r.success
            ? (r.output || "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").slice(0, 8000)
            : `${r.error || "error"}\n${(r.output || "").slice(0, 4000)}`;
          messages.push({ role: "tool", content, toolCallId: tc.id });
        }
      }

      if (state.status === "running") {
        state.status = "failed";
        state.error = `worker reached its turn budget (${maxTurns} turns)`;
      }
    } finally {
      clearTimeout(timer);
      this.controls.delete(ticketId);
      if (state.completedAt === undefined) state.completedAt = Date.now();
    }
  }
}
