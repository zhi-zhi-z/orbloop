// =============================================================================
// Rewind — Restore session to a previous checkpoint (Phase 4; durable v1.11)
// =============================================================================
import { randomUUID } from "node:crypto";
import { CheckpointManager } from "./checkpoint.js";
import type { EventBus } from "../bus/event-bus.js";
import type { TranscriptWriter } from "./transcript.js";

export interface RewindResult {
  success: boolean;
  checkpointId: string;
  messagesRestored: number;
  error?: string;
  /** True when the transcript was truncated to the checkpoint boundary. */
  durable?: boolean;
  /** Files are NOT rolled back: checkpoints store paths, not file snapshots. */
  filesRestored?: number;
  modifiedFiles?: string[];
  warning?: string;
  /** Full pre-rewind transcript backup (bounded retention, 5 by default). */
  transcriptBackupPath?: string;
}

/**
 * Rewind the current session to a checkpoint.
 * - Restores messages + shared state.
 * - If the checkpoint recorded a transcript line boundary, truncates the
 *   append-only transcript to that boundary BEFORE appending the rewind audit
 *   event, so a restart/resume no longer replays post-checkpoint turns.
 * - Files are never rolled back by this operation (no file snapshots exist);
 *   modifiedFiles is reported so callers can warn explicitly.
 * - Legacy checkpoints without a boundary still restore memory only and return
 *   durable:false + a warning.
 */
export function rewindTo(
  checkpointId: string,
  ckptManager: CheckpointManager,
  bus: EventBus,
  transcript: TranscriptWriter,
  sessionId: string,
  stateRef: {
    contentLines: string[];
    sharedState: Record<string, unknown>;
    messages: any[];
  },
): RewindResult {
  const ckpt = ckptManager.restore(checkpointId);
  if (!ckpt) {
    return { success: false, checkpointId, messagesRestored: 0, error: "Checkpoint not found" };
  }

  // Restore messages
  stateRef.messages = ckpt.messages;

  // Restore content lines (rebuild from messages for simplicity)
  stateRef.contentLines.length = 0;
  stateRef.contentLines.push(`[Rewound to checkpoint: ${ckpt.label}]`);
  for (const msg of ckpt.messages) {
    stateRef.contentLines.push(`[${msg.role}] ${msg.content.slice(0, 120)}`);
  }

  // Restore shared state
  for (const key of Object.keys(stateRef.sharedState)) {
    delete stateRef.sharedState[key];
  }
  Object.assign(stateRef.sharedState, ckpt.sharedState);

  // Durable boundary: drop post-checkpoint transcript lines before appending the
  // rewind event. Without this, a restart replays the "rewound" old turns.
  const boundary = ckpt.transcriptLineCount;
  let durable = false;
  let transcriptBackupPath: string | undefined;
  let warning: string | undefined;
  if (typeof boundary === "number" && Number.isFinite(boundary) && boundary >= 0) {
    const trunc = transcript.truncateTo(boundary);
    transcriptBackupPath = trunc.backupPath;
    durable = true;
  } else {
    warning = "legacy checkpoint has no transcript boundary: transcript was not truncated; old turns may replay after restart";
  }
  const modifiedFiles = ckpt.modifiedFiles ?? [];
  if (modifiedFiles.length > 0) {
    const fileNote = `files are NOT rolled back by rewind (${modifiedFiles.length} modified file(s) reported)`;
    warning = warning ? `${warning}; ${fileNote}` : fileNote;
  }

  // Append rewind event to transcript
  const rewindEvent = {
    eventId: randomUUID(),
    type: "STATE_CHANGE",
    timestamp: performance.now(),
    sessionId,
    causalChainId: randomUUID(),
    payload: {
      previous: "active",
      current: "rewound",
      reason: `Rewind to checkpoint ${checkpointId}: ${ckpt.label}`,
      agentId: "system",
    },
  };

  transcript.append(rewindEvent as any);

  // Emit rewind on bus
  bus.emit({
    eventId: randomUUID(),
    type: "STATE_CHANGE",
    timestamp: performance.now(),
    sessionId,
    causalChainId: randomUUID(),
    payload: {
      previous: "active",
      current: "rewound",
      reason: `Rewound to ${checkpointId}`,
    },
  } as any);

  return {
    success: true,
    checkpointId,
    messagesRestored: ckpt.messages.length,
    durable,
    filesRestored: 0,
    modifiedFiles,
    ...(transcriptBackupPath ? { transcriptBackupPath } : {}),
    ...(warning ? { warning } : {}),
  };
}
