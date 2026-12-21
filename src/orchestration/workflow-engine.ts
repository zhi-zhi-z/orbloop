import { reportError } from "../util/error-report.js";

// =============================================================================
// Workflow Engine — Drives sequential/parallel/interactive steps (Phase 6+)
// =============================================================================

import { randomUUID } from "node:crypto";
import type { WorkflowDefinition, WorkflowStep, WorkflowInstanceState, WorkflowStepState, StepStatus } from "../types/workflow.js";
import type { ParsedSlashCommand } from "../cli/slash-parser.js";
import type { EventBus } from "../bus/event-bus.js";

interface StepDelegateResult {
  summary: string;
  confidence: string;
  success: boolean;
  artifacts?: string[];
  details?: string;
  /** Tokens the step consumed — used for real per-step accounting. */
  tokensUsed?: number;
}

export interface WorkflowStartEvent {
  instanceId: string;
  workflowId: string;
  type: WorkflowDefinition["type"];
  total: number;
  steps: WorkflowStep[];
}

export interface WorkflowStepEvent {
  instanceId: string;
  stepId: string;
  name: string;
  index: number;
  status: StepStatus;
  attempts: number;
  error?: string;
}

export interface WorkflowStateEvent {
  instanceId: string;
  status: WorkflowInstanceState["status"];
  currentStepIndex: number;
  message?: string;
}

export interface WorkflowCallbacks {
  onDelegate: (
    agentId: string,
    task: string,
    tools: string[],
    budget?: any,
    signal?: AbortSignal,
  ) => Promise<StepDelegateResult>;
  onRender: (text: string) => void;
  onStart?: (e: WorkflowStartEvent) => void;
  onStep?: (e: WorkflowStepEvent) => void;
  onState?: (e: WorkflowStateEvent) => void;
}

export class WorkflowEngine {
  private instances = new Map<string, WorkflowInstanceState>();
  private aborters = new Map<string, AbortController>();
  private bus: EventBus;
  private sessionId: string;
  private onDelegate: WorkflowCallbacks["onDelegate"];
  private onRender: (text: string) => void;
  private onStart?: (e: WorkflowStartEvent) => void;
  private onStep?: (e: WorkflowStepEvent) => void;
  private onState?: (e: WorkflowStateEvent) => void;
  private resumeResolver: (() => void) | null = null;

  constructor(bus: EventBus, sessionId: string, callbacks: WorkflowCallbacks) {
    this.bus = bus;
    this.sessionId = sessionId;
    this.onDelegate = callbacks.onDelegate;
    this.onRender = callbacks.onRender;
    this.onStart = callbacks.onStart;
    this.onStep = callbacks.onStep;
    this.onState = callbacks.onState;
  }

  /** Invoke a workflow with parsed slash command input */
  async invoke(
    workflow: WorkflowDefinition,
    parsed: ParsedSlashCommand,
  ): Promise<WorkflowInstanceState> {
    const instanceId = `wf-${randomUUID().slice(0, 8)}`;
    const steps: WorkflowStepState[] = workflow.steps.map((s) => ({
      stepId: s.id,
      name: s.name,
      status: "pending" as StepStatus,
      attempts: 0,
      tokensUsed: 0,
    }));

    const state: WorkflowInstanceState = {
      workflowId: workflow.id,
      instanceId,
      status: "running",
      steps,
      currentStepIndex: 0,
      sharedState: { input: parsed },
      startedAt: Date.now(),
    };

    this.instances.set(instanceId, state);
    this.aborters.set(instanceId, new AbortController());

    // Emit workflow started + one running state.
    this.emitWorkflowEvent("WORKFLOW_STARTED", instanceId, workflow.id);
    this.emitStart(workflow, state);
    this.emitState(state, "running");

    switch (workflow.type) {
      case "sequential":
        await this.runSequential(workflow, state);
        break;
      case "parallel":
        await this.runParallel(workflow, state);
        break;
      case "interactive":
        await this.runSequential(workflow, state, true);
        break;
    }

    state.completedAt = Date.now();
    this.aborters.delete(instanceId);

    // Exactly ONE terminal event per run, matching the real status.
    if (state.status === "completed") {
      this.emitState(state, "completed");
      this.emitWorkflowEvent("WORKFLOW_COMPLETED", instanceId, workflow.id);
    } else {
      state.status = "failed";
      this.emitState(state, "failed");
      this.emitWorkflowEvent("WORKFLOW_FAILED", instanceId, workflow.id);
    }
    return state;
  }

  /** Get instance state */
  getState(instanceId: string): WorkflowInstanceState | undefined {
    return this.instances.get(instanceId);
  }

  /** Resume paused interactive workflow — actually continues the step loop */
  resume(instanceId: string, userFeedback: string): void {
    const state = this.instances.get(instanceId);
    if (!state || state.status !== "paused") return;
    state.userFeedback = userFeedback;
    state.status = "running";
    this.emitState(state, "running");
    this.resumeResolver?.();
    this.resumeResolver = null;
  }

  /** Cancel running workflow — aborts in-flight delegation and stops later steps. */
  cancel(instanceId: string): void {
    const state = this.instances.get(instanceId);
    if (!state) return;
    // A terminal run must never be overwritten (completed → failed was a real bug).
    if (state.status === "completed" || state.status === "failed") return;
    state.status = "failed";
    try { this.aborters.get(instanceId)?.abort(); } catch  (__ouroborosErr) { reportError("orchestration.workflow-engine", __ouroborosErr);  /* already aborted */ }
    this.resumeResolver?.();
    this.resumeResolver = null;
  }

  // ---- Private ----

  private signalFor(instanceId: string): AbortSignal | undefined {
    return this.aborters.get(instanceId)?.signal;
  }

  private async runSequential(
    workflow: WorkflowDefinition,
    state: WorkflowInstanceState,
    interactive: boolean = false,
  ): Promise<void> {
    const signal = this.signalFor(state.instanceId);

    for (let i = 0; i < workflow.steps.length; i++) {
      if (state.status === "failed" || signal?.aborted) {
        state.status = "failed";
        return;
      }
      state.currentStepIndex = i;
      const step = workflow.steps[i];
      const stepState = state.steps[i];

      // Evaluate step condition — skip (fail-closed) if not met
      if (step.condition && !this.evaluateCondition(step.condition, workflow, state)) {
        stepState.status = "skipped";
        this.emitStep(state, stepState, i);
        this.onRender(`  ⏭ Step ${i + 1}/${workflow.steps.length}: ${step.name} skipped (condition not met)`);
        continue;
      }

      stepState.status = "running";
      stepState.startedAt = Date.now();
      this.emitStep(state, stepState, i);

      try {
        // Interpolate prompt template
        const prompt = this.interpolate(step.promptTemplate, state);

        // Delegate to agent
        const result = await this.onDelegate(
          step.agent,
          prompt,
          step.tools ?? [],
          step.budget,
          signal,
        );

        if (signal?.aborted) throw new Error("cancelled");
        // A worker that reports success:false did NOT do the work — the old code
        // recorded it as completed and ran the next step on top of nothing.
        if (result.success === false) {
          throw new Error(result.summary || result.details || "step reported failure");
        }

        stepState.status = "completed";
        stepState.result = {
          summary: result.summary,
          confidence: result.confidence,
        };
        stepState.tokensUsed = result.tokensUsed ?? 0;
        stepState.completedAt = Date.now();
        this.emitStep(state, stepState, i);

        // Store output in shared state
        if (step.outputKey) {
          state.sharedState[step.outputKey] = result.summary;
        }
        // Also store by step index for template refs
        state.sharedState[`steps[${i}].output.summary`] = result.summary;
        state.sharedState[`steps[${i}].output.confidence`] = result.confidence;

        this.onRender(`  ✅ Step ${i + 1}/${workflow.steps.length}: ${step.name} complete`);

        // Interactive mode: pause after each step, wait for resume()
        if (interactive && i < workflow.steps.length - 1) {
          state.status = "paused";
          this.emitState(state, "paused");
          this.emitWorkflowEvent("WORKFLOW_PAUSED", state.instanceId, workflow.id);
          await new Promise<void>((resolve) => { this.resumeResolver = resolve; });
          // resume() flips status to "running"; cancel() flips to "failed". TS can't see the mutation.
          if (String(state.status) === "failed") return; // cancelled while paused
          state.status = "running";
          continue; // proceed to next step
        }
      } catch (err: any) {
        stepState.status = "failed";
        stepState.error = err?.message ?? String(err);
        stepState.completedAt = Date.now();
        this.emitStep(state, stepState, i);
        this.onRender(`  ❌ Step ${i + 1}/${workflow.steps.length}: ${step.name} failed`);

        if (step.onError) {
          switch (step.onError.action) {
            case "retry":
              if (stepState.attempts < (step.onError.maxRetries ?? 3)) {
                stepState.attempts++;
                stepState.status = "pending";
                stepState.error = undefined;
                this.emitStep(state, stepState, i);
                i--; // Re-run this step
                this.onRender(`  🔄 Retrying step ${i + 1} (attempt ${stepState.attempts})`);
                continue;
              }
              break;
            case "fallback": {
              const fallbackStepId = (step.onError as { action: "fallback"; stepId: string }).stepId;
              const fallbackIdx = workflow.steps.findIndex((s) => s.id === fallbackStepId);
              if (fallbackIdx >= 0) {
                i = fallbackIdx - 1;
                this.onRender(`  ⤵️ Falling back to step: ${fallbackStepId}`);
                continue;
              }
              break;
            }
          }
        }
        state.status = "failed";
        return;
      }

      stepState.completedAt = Date.now();
    }

    state.status = "completed";
  }

  private async runParallel(
    workflow: WorkflowDefinition,
    state: WorkflowInstanceState,
  ): Promise<void> {
    const signal = this.signalFor(state.instanceId);
    // Build DAG: find steps with no unmet dependencies
    const completed = new Set<string>();
    const pending = new Set(workflow.steps.map((s) => s.id));

    while (pending.size > 0) {
      if (state.status === "failed" || signal?.aborted) {
        state.status = "failed";
        return;
      }
      // Mark condition-skipped steps so they can't deadlock the dependency check
      for (const s of workflow.steps) {
        if (pending.has(s.id) && s.condition && !this.evaluateCondition(s.condition, workflow, state)) {
          const ss = state.steps.find((x) => x.stepId === s.id);
          if (ss) {
            ss.status = "skipped";
            ss.completedAt = Date.now();
            this.emitStep(state, ss, workflow.steps.findIndex((x) => x.id === s.id));
          }
          completed.add(s.id);
          pending.delete(s.id);
          this.onRender(`  ⏭ Step: ${s.name} skipped (condition not met)`);
        }
      }

      const ready = workflow.steps.filter((s) => {
        if (!pending.has(s.id)) return false;
        return (s.dependsOn ?? []).every((dep) => completed.has(dep));
      });

      if (ready.length === 0) {
        state.status = "failed";
        return; // Stuck — circular dependency or stranded dependents
      }

      // Run ready steps in parallel
      const promises = ready.map(async (step) => {
        const stepIndex = workflow.steps.findIndex((s) => s.id === step.id);
        const stepState = state.steps.find((ss) => ss.stepId === step.id)!;
        stepState.status = "running";
        stepState.startedAt = Date.now();
        this.emitStep(state, stepState, stepIndex);
        this.onRender(`  ⏳ Step: ${step.name} (parallel)`);

        try {
          const prompt = this.interpolate(step.promptTemplate, state);
          const result = await this.onDelegate(step.agent, prompt, step.tools ?? [], step.budget, signal);
          if (signal?.aborted) throw new Error("cancelled");
          if (result.success === false) {
            throw new Error(result.summary || result.details || "step reported failure");
          }
          stepState.status = "completed";
          stepState.result = { summary: result.summary, confidence: result.confidence };
          stepState.tokensUsed = result.tokensUsed ?? 0;
          stepState.completedAt = Date.now();
          this.emitStep(state, stepState, stepIndex);
          if (step.outputKey) state.sharedState[step.outputKey] = result.summary;
          state.sharedState[`${step.id}.output.summary`] = result.summary;
          const idx = stepIndex;
          if (idx >= 0) {
            state.sharedState[`steps[${idx}].output.summary`] = result.summary;
            state.sharedState[`steps[${idx}].output.confidence`] = result.confidence;
          }
          completed.add(step.id);
          pending.delete(step.id);
          this.onRender(`  ✅ Step: ${step.name} complete`);
        } catch (err: any) {
          stepState.status = "failed";
          stepState.error = err?.message ?? String(err);
          stepState.completedAt = Date.now();
          this.emitStep(state, stepState, stepIndex);
          pending.delete(step.id);
          this.onRender(`  ❌ Step: ${step.name} failed`);
        }
      });

      await Promise.all(promises);

      // A cancel during this wave must stop scheduling dependents.
      if (String(state.status) === "failed" || signal?.aborted) {
        state.status = "failed";
        return;
      }
    }

    state.status = completed.size === workflow.steps.length ? "completed" : "failed";
  }

  /**
   * Evaluate a step condition string, e.g. `$steps.step1.confidence == 'high'`.
   * References resolve against shared state (`steps[N].output.*`).
   *
   * Fail-closed: an unparseable expression, an unsupported reference, or a
   * reference to a step that does not exist SKIPS the step and surfaces a
   * warning. A typo must never silently let a step run — that was the old
   * fail-open behaviour (return true on anything it could not parse).
   */
  private evaluateCondition(cond: string, workflow: WorkflowDefinition, state: WorkflowInstanceState): boolean {
    const fail = (reason: string): boolean => {
      this.onRender(`  ⚠ Step skipped — condition ${reason}: ${cond.trim()}`);
      return false;
    };
    try {
      const m = cond.trim().match(/^(.+?)\s*(==|!=|>=|<=|>|<|contains)\s*(.+)$/);
      if (!m) return fail("unparseable");
      const [, refRaw, op, valRaw] = m;
      const ref = refRaw.trim().replace(/^\$/, "");

      const stepM = ref.match(/^steps\.(.+?)\.(summary|confidence)$/);
      if (!stepM) return fail(`has an unsupported reference "${ref}"`);
      const stepId = stepM[1];
      const field = stepM[2];
      const idx = workflow.steps.findIndex((s) => s.id === stepId);
      if (idx < 0) return fail(`references an unknown step "${stepId}"`);

      const actual = String(state.sharedState[`steps[${idx}].output.${field}`] ?? "");
      const want = valRaw.trim().replace(/^['"]|['"]$/g, "");
      switch (op) {
        case "==": return actual === want;
        case "!=": return actual !== want;
        case "contains": return actual.includes(want);
        case ">": return Number(actual) > Number(want);
        case ">=": return Number(actual) >= Number(want);
        case "<": return Number(actual) < Number(want);
        case "<=": return Number(actual) <= Number(want);
        default: return fail(`uses an unknown operator "${op}"`);
      }
    } catch (err: any) {
      return fail(`failed to evaluate (${err?.message ?? String(err)})`);
    }
  }

  private interpolate(template: string, state: WorkflowInstanceState): string {
    let result = template;

    // {{input.*}} — parsed command args/flags
    if (state.sharedState.input) {
      const input = state.sharedState.input as ParsedSlashCommand;
      result = result.replace(/\{\{input\.(\w+)\}\}/g, (_, key) => {
        if (key === "target") return (input.flags["target"] as string) ?? input.args[0] ?? "";
        return (input.flags[key] as string) ?? input.args[0] ?? "";
      });
    }

    // {{steps[N].output.*}} — previous step results
    result = result.replace(/\{\{steps\[(\d+)\]\.output\.(\w+)\}\}/g, (_, idx, key) => {
      return String(state.sharedState[`steps[${idx}].output.${key}`] ?? "");
    });

    // {{userFeedback}} — interactive mode input
    result = result.replace(/\{\{userFeedback\}\}/g, state.userFeedback ?? "");

    // {{project.mainLanguage}} etc.
    result = result.replace(/\{\{project\.\w+\}\}/g, "[project context]");

    // {{timestamp}}, {{sessionId}}
    result = result.replace(/\{\{timestamp\}\}/g, new Date().toISOString());
    result = result.replace(/\{\{sessionId\}\}/g, this.sessionId);

    return result;
  }

  private emitStart(workflow: WorkflowDefinition, state: WorkflowInstanceState): void {
    try {
      this.onStart?.({
        instanceId: state.instanceId,
        workflowId: workflow.id,
        type: workflow.type,
        total: workflow.steps.length,
        steps: workflow.steps,
      });
    } catch  (__ouroborosErr) { reportError("orchestration.workflow-engine", __ouroborosErr);  /* notifications must never break a run */ }
  }

  private emitStep(state: WorkflowInstanceState, step: WorkflowStepState, index: number): void {
    try {
      this.onStep?.({
        instanceId: state.instanceId,
        stepId: step.stepId,
        name: step.name,
        index,
        status: step.status,
        attempts: step.attempts,
        error: step.error,
      });
    } catch  (__ouroborosErr) { reportError("orchestration.workflow-engine", __ouroborosErr);  /* notifications must never break a run */ }
  }

  private emitState(state: WorkflowInstanceState, status: WorkflowInstanceState["status"], message?: string): void {
    try {
      this.onState?.({
        instanceId: state.instanceId,
        status,
        currentStepIndex: state.currentStepIndex,
        message,
      });
    } catch  (__ouroborosErr) { reportError("orchestration.workflow-engine", __ouroborosErr);  /* notifications must never break a run */ }
  }

  private emitWorkflowEvent(event: string, instanceId: string, workflowId: string): void {
    this.bus.emit({
      eventId: randomUUID(),
      type: "STATE_CHANGE",
      timestamp: performance.now(),
      sessionId: this.sessionId,
      causalChainId: randomUUID(),
      payload: {
        previous: "",
        current: `${event}:${workflowId}`,
        reason: `Workflow ${event}`,
        agentId: instanceId,
      },
    } as any);
  }
}
