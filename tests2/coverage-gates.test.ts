// =============================================================================
// Coverage-gate evaluator: thresholds must pass when met and fail on regressions.
// (The real gate runs after c8 in `npm run test:coverage` / nightly.)
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCoverage, findCjsCoverageReports, THRESHOLDS } from "../scripts/check-coverage.mjs";
import { cleanupTempDir } from "./helpers/test-cleanup.js";

function entry(lines: number, branches: number, functions: number) {
  return { lines: { pct: lines }, branches: { pct: branches }, functions: { pct: functions } };
}

test("evaluateCoverage passes when every module meets its thresholds", () => {
  const summary: Record<string, any> = { total: entry(75, 75, 75) };
  for (const file of Object.keys(THRESHOLDS)) {
    summary[`D:/repo/${file}`] = entry(100, 100, 100);
  }
  const { rows, failures } = evaluateCoverage(summary);
  assert.equal(failures.length, 0);
  assert.equal(rows.length, Object.keys(THRESHOLDS).length);
  assert.ok(rows.every((r: any) => r.ok));
});

test("evaluateCoverage fails on a line/branch/function regression or missing module", () => {
  const summary: Record<string, any> = {};
  for (const file of Object.keys(THRESHOLDS)) summary[`D:/repo/${file}`] = entry(100, 100, 100);
  summary["D:/repo/src/security/permission-mode.ts"] = entry(10, 100, 100);
  summary["D:/repo/src/web/config-server.ts"] = entry(100, 10, 100);
  delete summary["D:/repo/src/coordination/auto-receipt.ts"];
  const { rows, failures } = evaluateCoverage(summary);
  assert.equal(failures.length, 3, "two low modules + one missing module");
  assert.match(failures.join("\n"), /permission-mode\.ts: lines 10%/);
  assert.match(failures.join("\n"), /config-server\.ts: branches 10%/);
  assert.match(failures.join("\n"), /auto-receipt\.ts: missing/);
  assert.equal(rows.find((r: any) => r.file === "src/coordination/auto-receipt.ts")?.ok, false);
});

test("hardened module set stays covered by gates", () => {
  for (const required of [
    "src/web/config-server.ts",
    "src/security/permission-mode.ts",
    "src/coordination/auto-receipt.ts",
    "src/session/message-sanitize.ts",
    "src/session/transcript-io.ts",
    "src/session/session-gc.ts",
    "src/session/resume.ts",
    "src/llm/openai-provider.ts",
    "src/runtime/prompt.ts",
    "src/runtime/post-turn.ts",
    "src/runtime/model-call.ts",
    "src/runtime/tool-batch.ts",
    "src/runtime/state.ts",
    "src/cli/slash/index.ts",
    "src/cli/slash/memory.ts",
    "src/cli/slash/coordination.ts",
    "src/cli/slash/sessions.ts",
    "src/cli/slash/runtime.ts",
    "src/cli/slash/workflows.ts",
    "src/runtime/turn-limits.ts",
    "src/security/paths.ts",
    "src/security/egress.ts",
    "src/mcp/policy.ts",
    "src/mcp/output.ts",
    "src/cli/skill-installer.ts",
    "src/security/caution-policy.ts",
    "src/runtime/model-recovery.ts",
    "src/security/secrets.ts",
    "src/wechat/headless-policy.ts",
    "src/wechat/shared-runtime.ts",
    "src/security/headless-policy.ts",
    "src/security/redact.ts",
    "src/security/proxy-env.ts",
    "src/security/command-actions.ts",
    "src/security/jit-permissions.ts",
    "src/util/private-files.ts",
    "src/runtime/cost.ts",
    "src/runtime/daily-cost.ts",
    "src/runtime/autonomy.ts",
    "src/runtime/coord-window.ts",
    "src/runtime/bash-sandbox-factory.ts",
    "src/session/persist.ts",
    "src/engine/api.ts",
    "src/engine.ts",
    "src/repl.ts",
    "src/tui/render.ts",
    "src/tools/output.ts",
    "src/security/permission-ask.ts",
    "src/security/grant-scope.ts",
    "src/runtime/tool-handlers.ts",
    "src/session/control.ts",
    "src/mcp/client.ts",
    "src/wechat/server.ts",
    "src/recipes/session-learn.ts",
    "src/skills/adapters/openclaw.ts",
    "src/coordination/file-lock.ts",
    "src/session/rewind.ts",
    "src/session/transcript.ts",
    "src/tools/executor.ts",
    "src/memory/storage.ts",
    "src/util/error-report.ts",
  ]) {
    assert.ok(required in THRESHOLDS, `${required} must have a coverage gate`);
  }
  assert.ok("src/repl.ts" in THRESHOLDS, "repl.ts (53 optional catches) is now gated with a ratchet floor");
});

test("findCjsCoverageReports catches CJS/ESM source-map variants in c8 raw reports", () => {
  const dir = mkdtempSync(join(tmpdir(), "orbloop-cov-raw-"));
  try {
    writeFileSync(join(dir, "coverage-esm.json"), JSON.stringify({
      result: [{ url: "file:///D:/repo/src/util/error-report.ts", functions: [{ functionName: "reportError" }] }],
    }), "utf-8");
    writeFileSync(join(dir, "coverage-cjs.json"), JSON.stringify({
      result: [{ url: "file:///D:/repo/src/coordination/file-lock.ts", functions: [{ functionName: "withFileLock" }, { functionName: "__copyProps" }] }],
    }), "utf-8");
    assert.deepEqual(findCjsCoverageReports(dir), ["coverage-cjs.json"]);
    assert.deepEqual(findCjsCoverageReports(join(dir, "does-not-exist")), []);
  } finally {
    cleanupTempDir(dir, "coverage-gates");
  }
});
