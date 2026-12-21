// =============================================================================
// Checkpoint Manager — Session state snapshots for rewind/fork/resume (Phase 4)
// =============================================================================

import { randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FormattedMessage } from "../types/messages.js";
import type { BudgetStatus } from "../types/budget.js";

export interface CheckpointData {
  checkpointId: string;
  createdAt: number;
  label: string;
  messages: FormattedMessage[];
  sharedState: Record<string, unknown>;
  budgets: Record<string, BudgetStatus>;
  /** File paths modified since last checkpoint */
  modifiedFiles: string[];
  /** Transcript line count at checkpoint time (durable rewind boundary). */
  transcriptLineCount?: number;
}

export class CheckpointManager {
  private checkpointsDir: string;
  private sessionDir: string;

  constructor(sessionDir: string) {
    this.sessionDir = sessionDir;
    this.checkpointsDir = join(sessionDir, "checkpoints");
    mkdirSync(this.checkpointsDir, { recursive: true });
  }

  /** Create a checkpoint snapshot */
  create(params: {
    messages: FormattedMessage[];
    sharedState: Record<string, unknown>;
    budgets: Record<string, BudgetStatus>;
    label?: string;
    modifiedFiles?: string[];
    /** Current transcript line count; lets rewind truncate post-checkpoint events. */
    transcriptLineCount?: number;
  }): CheckpointData {
    // Date.now() alone collides when two checkpoints are created in the same
    // millisecond (the second would overwrite the first directory). UUID is
    // collision-free; keep the timestamp prefix for human-readable sorting.
    const checkpointId = `ckpt-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const ckptDir = join(this.checkpointsDir, checkpointId);
    mkdirSync(ckptDir, { recursive: true });

    const data: CheckpointData = {
      checkpointId,
      createdAt: Date.now(),
      label: params.label ?? `checkpoint-${checkpointId}`,
      messages: params.messages,
      sharedState: params.sharedState,
      budgets: params.budgets,
      modifiedFiles: params.modifiedFiles ?? [],
      transcriptLineCount: params.transcriptLineCount,
    };

    writeFileSync(join(ckptDir, "messages.json"), JSON.stringify(params.messages, null, 2), "utf-8");
    writeFileSync(join(ckptDir, "shared_state.json"), JSON.stringify(params.sharedState, null, 2), "utf-8");
    writeFileSync(join(ckptDir, "budget.json"), JSON.stringify(params.budgets, null, 2), "utf-8");
    writeFileSync(join(ckptDir, "meta.json"), JSON.stringify(data, null, 2), "utf-8");

    return data;
  }

  /** Restore from a checkpoint */
  restore(checkpointId: string): CheckpointData | null {
    const ckptDir = join(this.checkpointsDir, checkpointId);
    if (!existsSync(ckptDir)) return null;

    try {
      const messages = JSON.parse(readFileSync(join(ckptDir, "messages.json"), "utf-8"));
      const sharedState = JSON.parse(readFileSync(join(ckptDir, "shared_state.json"), "utf-8"));
      const budgets = JSON.parse(readFileSync(join(ckptDir, "budget.json"), "utf-8"));
      const meta = JSON.parse(readFileSync(join(ckptDir, "meta.json"), "utf-8"));

      return {
        checkpointId,
        createdAt: meta.createdAt,
        label: meta.label,
        messages,
        sharedState,
        budgets,
        modifiedFiles: meta.modifiedFiles ?? [],
        transcriptLineCount: typeof meta.transcriptLineCount === "number" ? meta.transcriptLineCount : undefined,
      };
    } catch {
      return null;
    }
  }

  /** List all checkpoints for current session */
  list(): Array<{ id: string; createdAt: number; label: string }> {
    if (!existsSync(this.checkpointsDir)) return [];
    return readdirSync(this.checkpointsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        try {
          const meta = JSON.parse(readFileSync(join(this.checkpointsDir, d.name, "meta.json"), "utf-8"));
          return { id: d.name, createdAt: meta.createdAt, label: meta.label };
        } catch {
          return { id: d.name, createdAt: 0, label: "unknown" };
        }
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }
}
