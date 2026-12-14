// =============================================================================
// Regression: `/session <id>` must NOT swap history into the current session
// anymore (the old path wrote target history under the current sessionId).
// It must refuse and point at `ourob continue` / `ourob resume`.
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-no-switch-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

test("/session <id> is disabled and leaves current history untouched", async () => {
  // A different session on disk with different history/goal.
  const targetDir = join(HOME, "sessions", "target-session");
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "session-state.json"), JSON.stringify({
    conversationHistory: [{ role: "user", content: "TARGET HISTORY" }],
    userInputs: ["TARGET HISTORY"],
    goal: "TARGET GOAL",
    todos: [],
    tasks: [],
  }), "utf-8");

  seam.resetHistory();
  seam.setSessionId("current-session");
  seam.history().push({ role: "user", content: "CURRENT HISTORY" });

  const handled = await seam.slash("/session target-session");
  assert.equal(handled, true);
  assert.deepEqual(seam.history().map((m: any) => m.content), ["CURRENT HISTORY"], "history must not be swapped");
  assert.equal(seam.activeGoal(), "", "current goal must not be replaced");
});
