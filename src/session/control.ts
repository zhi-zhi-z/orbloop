// Session lifecycle control: instance rename, metrics snapshot, GC tick and
// post-query finalization. Extracted from src/repl.ts; state + telemetry +
// side-effect callbacks are injected so this module has no repl import.
import { dataPath } from "../data-home.js";
import { runSessionGc } from "./session-gc.js";
import { makeMetricsSnapshot, writeMetricsSnapshot } from "../observability/metrics-registry.js";
import type { TelemetryCollector } from "../observability/telemetry.js";
import type { ReadyRuntimeState } from "../runtime/state.js";
import { A } from "../tui/render.js";
import { reportError } from "../util/error-report.js";
import { DEFAULT_INSTANCE_NAME } from "../instance-name.js";

export interface SessionControlDeps {
  state: ReadyRuntimeState;
  telemetry: Pick<TelemetryCollector, "getMetrics" | "getLatencySamples">;
  logEvent: (type: string, payload: any) => void;
  write: (line: string) => void;
  saveSessionState: () => void;
  syncSubtasks: () => void;
  syncGroupContext: () => void;
  stampOwnerMeta: () => void;
}

export interface SessionControl {
  setInstanceName: (name: string) => void;
  writeCurrentMetrics: (stateOverride?: string) => void;
  sessionGcTick: (reason: string) => void;
  finalizeQuery: (input: string, loopResult: string) => Promise<void>;
}

export function createSessionControl(deps: SessionControlDeps): SessionControl {
  const state = deps.state;

  /** Runtime instance-name rename (engine `set_instance_name`): live blackboard
   *  + inbox sender + meta owner, no restart. Grouped agents use the roster name. */
  function setInstanceName(name: string): void {
    const clean = (name ?? "").trim().slice(0, 40);
    if (!clean) return;
    state.instanceName = clean;
    if (state.services.myGroupContext) { deps.syncGroupContext(); return; } // roster name wins for grouped
    try { state.services.blackboard?.sync({ name: clean }); } catch (e) { reportError("session.control", e); }
    try { state.services.inbox?.setName?.(clean); } catch (e) { reportError("session.control", e); }
    deps.stampOwnerMeta();
  }

  /** Publish this instance's telemetry snapshot for the cross-instance /api/metrics view. */
  function writeCurrentMetrics(stateOverride?: string): void {
    if (!state.sessionId) return;
    try {
      const me = state.services.blackboard?.me();
      writeMetricsSnapshot(dataPath("instances"), makeMetricsSnapshot({
        sessionId: state.sessionId,
        name: state.instanceName || me?.name || DEFAULT_INSTANCE_NAME,
        device: me?.device || "",
        state: stateOverride ?? me?.state ?? "idle",
        metrics: deps.telemetry.getMetrics(),
        latency: deps.telemetry.getLatencySamples(),
      }));
    } catch (e) { reportError("session.control", e); /* observability is best-effort */ }
  }

  /** Session/checkpoint retention + size warning. Never touches the current or
   *  live sessions; never truncates an active transcript (see session-gc.ts). */
  function sessionGcTick(reason: string): void {
    try {
      const gc = state.services.config.garbageCollection;
      const r = runSessionGc({
        sessionsDir: dataPath("sessions"),
        instancesDir: dataPath("instances"),
        protectedSessionIds: [state.sessionId],
        maxSessionSizeBytes: state.services.config.storage.maxSessionSizeBytes,
        sessionRetentionDays: gc.sessionRetentionDays,
        keepRecentSessions: gc.keepRecentSessions,
        maxTotalSessionBytes: gc.maxTotalSessionBytes,
        pruneCheckpointsKeep: gc.pruneCheckpointsKeep,
        trashRetentionHours: gc.trashRetentionHours,
        dryRun: false,
      });
      if (r.entries.length > 0 || r.warnings.length > 0) {
        deps.logEvent("SESSION_GC", {
          reason,
          trashed: r.trashedSessionIds.length,
          checkpoints: r.prunedCheckpointIds.length,
          trashRemoved: r.removedTrash.length,
          bytesBefore: r.totalBytesBefore,
          bytesAfter: r.totalBytesAfter,
          warnings: r.warnings.slice(0, 5),
        });
        for (const w of r.warnings.slice(0, 3)) deps.write(`  ${A.y}⚠ GC: ${w}${A.R}`);
      }
    } catch (e) { reportError("session.control", e); /* GC must never break startup or the loop */ }
  }

  /** Post-query finalization shared by CLI + engine: memory extraction, session
   *  state save, blackboard idle sync, subtask sync and metrics. */
  async function finalizeQuery(input: string, loopResult: string): Promise<void> {
    if (loopResult && loopResult.length > 100) {
      try {
        state.services.memoryExtractor?.extract({ taskDescription: input, userInput: input, workerResult: loopResult, agentId: "coordinator", sessionId: state.sessionId });
        state.services.memoryStorage?.flushToDisk();
      } catch (e) { reportError("session.control", e); /* memory extraction must never break query completion */ }
    }
    deps.saveSessionState();
    state.services.blackboard?.sync({ state: "idle", currentTask: "", lastTask: input.slice(0, 120), lastResult: String(loopResult ?? "").slice(0, 300) } as any);
    deps.syncSubtasks();
    writeCurrentMetrics("idle");
  }

  return { setInstanceName, writeCurrentMetrics, sessionGcTick, finalizeQuery };
}
