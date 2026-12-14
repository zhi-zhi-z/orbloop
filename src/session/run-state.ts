// =============================================================================
// Run State — the small, durable slice of a session that is NOT derivable from
// the transcript: the current goal and the plan/task status. The transcript
// replays messages, but it cannot tell you which goal is active or which plan
// items were still pending when the process died.
// =============================================================================

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskEntry } from "../types/orchestration.js";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoSnapshot {
  id: number;
  content: string;
  status: TodoStatus;
}

export interface RunStateSnapshot {
  goal: string;
  todos: TodoSnapshot[];
  tasks: TaskEntry[];
}

const EMPTY: RunStateSnapshot = { goal: "", todos: [], tasks: [] };

/** Read `sessions/<id>/session-state.json` defensively. */
export function readRunState(sessionDir: string): RunStateSnapshot {
  const path = join(sessionDir, "session-state.json");
  if (!existsSync(path)) return { ...EMPTY };
  try {
    const s = JSON.parse(readFileSync(path, "utf-8"));
    const todos: TodoSnapshot[] = Array.isArray(s.todos)
      ? s.todos
          .filter((t: any) => t && typeof t.id === "number" && typeof t.content === "string")
          .map((t: any) => ({
            id: t.id,
            content: t.content,
            status: ["pending", "in_progress", "completed", "cancelled"].includes(t.status)
              ? t.status
              : "pending",
          }))
      : [];
    const tasks: TaskEntry[] = Array.isArray(s.tasks)
      ? s.tasks.filter((t: any) => t && typeof t.taskId === "string")
      : [];
    return {
      goal: typeof s.goal === "string" ? s.goal : "",
      todos,
      tasks,
    };
  } catch {
    return { ...EMPTY };
  }
}
