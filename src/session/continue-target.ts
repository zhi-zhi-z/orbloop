import { reportError } from "../util/error-report.js";

// =============================================================================
// Continue-target resolution for `ourob continue <session-id>`.
//
// `continue` reuses the SAME session id (pinned via OUROBOROS_SESSION_ID) so
// transcript, per-session memory, goal/plan, group roster and usage all keep
// working across the restart. This module is the pre-bootstrap half:
//   - resolve a full id or a unique prefix against existing session dirs;
//   - refuse when the target session is still open in another live instance
//     (two writers on one transcript would corrupt both).
// =============================================================================

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface ContinueLiveOwner {
  name?: string;
  pid?: number;
  state?: string;
}

export interface ContinueResolution {
  ok: boolean;
  id?: string;
  error?: string;
  live?: ContinueLiveOwner;
}

/** Same freshness window as Blackboard.STALE_MS. */
export const LIVE_WINDOW_MS = 90_000;

export function resolveContinueTarget(
  input: string,
  sessionsDir: string,
  instancesDir: string,
  now: number = Date.now(),
  liveWindowMs: number = LIVE_WINDOW_MS,
): ContinueResolution {
  const raw = String(input ?? "").trim();
  if (!raw) return { ok: false, error: "Usage: ourob continue <session-id>" };

  let ids: string[] = [];
  try {
    ids = readdirSync(sessionsDir).filter((d) => existsSync(join(sessionsDir, d, "meta.json")));
  } catch  (__ouroborosErr) { reportError("session.continue-target", __ouroborosErr);  /* no sessions dir */ }

  let id: string | undefined;
  if (ids.includes(raw)) {
    id = raw;
  } else {
    const matches = ids.filter((x) => x.startsWith(raw)).sort().reverse();
    if (matches.length > 1) {
      return { ok: false, error: `Ambiguous session id "${raw}": ${matches.slice(0, 5).join(", ")} — specify the full id.` };
    }
    if (matches.length === 1) id = matches[0];
  }
  if (!id) return { ok: false, error: `Session not found: ${raw}` };

  // Live-writer guard: a heartbeat fresh enough to be considered alive and not
  // explicitly exited means another process still owns this transcript.
  try {
    const p = join(instancesDir, `${id}.json`);
    if (existsSync(p)) {
      const i = JSON.parse(readFileSync(p, "utf-8")) as { state?: string; heartbeat?: number; name?: string; pid?: number };
      const alive = i.state !== "exited" && now - (Number(i.heartbeat) || 0) < liveWindowMs;
      if (alive) {
        return {
          ok: false,
          id,
          live: { name: i.name, pid: i.pid, state: i.state },
          error: `Session ${id} is still open in instance${i.name ? ` "${i.name}"` : ""}${i.pid ? ` (pid ${i.pid})` : ""}. Exit that instance first.`,
        };
      }
    }
  } catch  (__ouroborosErr) { reportError("session.continue-target", __ouroborosErr);  /* unreadable/absent blackboard entry = no live owner */ }

  return { ok: true, id };
}
