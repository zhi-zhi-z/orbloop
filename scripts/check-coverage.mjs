#!/usr/bin/env node
// =============================================================================
// Per-module coverage gates for security/protocol modules.
//
// Run after `c8` produced coverage/coverage-summary.json:
//   npm run test:coverage
//
// These are risk-based minimums, not a global percentage target. `repl.ts` is
// now gated too (lines floor 60, only ratchet upward) — the 53 optional catches
// live there, so a gate must cover the debt-heavy file instead of the clean ones.
// =============================================================================

import { readFileSync, appendFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Minimum percentages per module; keep ~5 points of headroom below baseline. */
export const THRESHOLDS = {
  "src/web/config-server.ts": { lines: 90, branches: 70, functions: 85 },
  "src/security/permission-mode.ts": { lines: 95, branches: 85, functions: 95 },
  "src/coordination/auto-receipt.ts": { lines: 95, branches: 85, functions: 95 },
  "src/session/message-sanitize.ts": { lines: 90, branches: 75, functions: 95 },
  "src/session/transcript-io.ts": { lines: 80, branches: 65, functions: 90 },
  "src/session/session-gc.ts": { lines: 90, branches: 70, functions: 95 },
  "src/session/resume.ts": { lines: 90, branches: 70, functions: 95 },
  "src/llm/openai-provider.ts": { lines: 75, branches: 65, functions: 80 },
  "src/runtime/prompt.ts": { lines: 90, branches: 75, functions: 95 },
  "src/runtime/post-turn.ts": { lines: 90, branches: 75, functions: 95 },
  "src/runtime/model-call.ts": { lines: 90, branches: 80, functions: 95 },
  "src/runtime/tool-batch.ts": { lines: 90, branches: 65, functions: 95 },
  "src/runtime/state.ts": { lines: 95, branches: 95, functions: 100 },
  "src/cli/slash/index.ts": { lines: 90, branches: 80, functions: 95 },
  "src/cli/slash/memory.ts": { lines: 75, branches: 45, functions: 95 },
  "src/cli/slash/coordination.ts": { lines: 75, branches: 55, functions: 95 },
  "src/cli/slash/sessions.ts": { lines: 65, branches: 45, functions: 95 },
  "src/cli/slash/runtime.ts": { lines: 50, branches: 50, functions: 95 },
  "src/cli/slash/workflows.ts": { lines: 50, branches: 30, functions: 95 },
  "src/runtime/turn-limits.ts": { lines: 95, branches: 85, functions: 95 },
  "src/security/paths.ts": { lines: 90, branches: 75, functions: 95 },
  "src/security/egress.ts": { lines: 80, branches: 55, functions: 95 },
  "src/mcp/policy.ts": { lines: 95, branches: 90, functions: 95 },
  "src/mcp/output.ts": { lines: 85, branches: 70, functions: 85 },
  "src/cli/skill-installer.ts": { lines: 70, branches: 60, functions: 65 },
  "src/security/caution-policy.ts": { lines: 95, branches: 90, functions: 95 },
  "src/runtime/model-recovery.ts": { lines: 95, branches: 85, functions: 95 },
  "src/security/secrets.ts": { lines: 90, branches: 70, functions: 95 },
  "src/wechat/headless-policy.ts": { lines: 95, branches: 90, functions: 95 },
  "src/wechat/shared-runtime.ts": { lines: 75, branches: 60, functions: 90 },
  "src/security/headless-policy.ts": { lines: 95, branches: 90, functions: 95 },
  "src/security/redact.ts": { lines: 90, branches: 50, functions: 95 },
  // Proxy credentials must not reach a child process or a persisted line; a
  // silent gap here leaks the user's proxy password, not a cosmetic string.
  "src/security/proxy-env.ts": { lines: 95, branches: 90, functions: 95 },
  // The ui log ships to the maintainer, so its redaction rules are a security
  // control: a silent gap here leaks a key, not a cosmetic line.
  "src/observability/ui-log-redact.ts": { lines: 90, branches: 80, functions: 95 },
  "src/security/command-actions.ts": { lines: 80, branches: 65, functions: 85 },
  "src/security/jit-permissions.ts": { lines: 80, branches: 60, functions: 80 },
  // Cross-platform module: each runner necessarily misses the other OS's branch.
  "src/util/private-files.ts": { lines: 85, branches: 50, functions: 90 },
  "src/runtime/cost.ts": { lines: 95, branches: 80, functions: 95 },
  "src/runtime/daily-cost.ts": { lines: 90, branches: 85, functions: 95 },
  "src/runtime/autonomy.ts": { lines: 80, branches: 65, functions: 80 },
  "src/runtime/coord-window.ts": { lines: 95, branches: 90, functions: 95 },
  "src/runtime/bash-sandbox-factory.ts": { lines: 85, branches: 60, functions: 90 },
  "src/session/persist.ts": { lines: 90, branches: 70, functions: 95 },
  "src/engine/api.ts": { lines: 90, branches: 65, functions: 95 },
  // Desktop protocol child: coverage comes from real subprocess E2Es (c8 temp
  // dir is pinned absolute + engines exit cleanly); floor starts at 70/35/60.
  "src/engine.ts": { lines: 70, branches: 35, functions: 60 },
  // Ratchet: current ~66/74/86; floor 60 lines, only raise from here.
  "src/repl.ts": { lines: 60, branches: 65, functions: 70 },
  // v1.24 extracted modules.
  "src/tui/render.ts": { lines: 70, branches: 65, functions: 80 },
  "src/tools/output.ts": { lines: 85, branches: 85, functions: 95 },
  "src/security/permission-ask.ts": { lines: 65, branches: 80, functions: 90 },
  // Issue #59: this module decides what a session-wide grant may cover. A silent
  // gap here re-opens write/edit/rm/bash without asking.
  "src/security/grant-scope.ts": { lines: 95, branches: 90, functions: 95 },
  "src/runtime/tool-handlers.ts": { lines: 90, branches: 55, functions: 95 },
  "src/session/control.ts": { lines: 75, branches: 50, functions: 90 },
  // v1.25 desktop protocol/review modules.
  "src/security/permission-summary.ts": { lines: 85, branches: 70, functions: 80 },
  "src/session/file-diff.ts": { lines: 90, branches: 80, functions: 90 },
  // Experimental / not-production-recommended surfaces: low baseline gates so
  // coverage cannot silently regress while the README flags them explicitly.
  "src/mcp/client.ts": { lines: 85, branches: 60, functions: 90 },
  // api-client is only imported (no real WeChat API calls) — keep the low floor.
  "src/wechat/api-client.ts": { lines: 30, branches: 90, functions: 5 },
  // HTTP handlers are now exercised by wechat-server.test.ts (health/verify/
  // encrypted POST/event). The old 90% branch floor was an artifact of loading
  // the module without executing its handler; file-send/markdown/error branches
  // remain untested, so floor is 80/40/80.
  "src/wechat/server.ts": { lines: 80, branches: 40, functions: 80 },
  "src/recipes/auto-learn.ts": { lines: 55, branches: 60, functions: 50 },
  "src/recipes/recipe-save.ts": { lines: 45, branches: 60, functions: 55 },
  "src/recipes/session-learn.ts": { lines: 30, branches: 90, functions: 10 },
  "src/skills/adapters/builtin.ts": { lines: 85, branches: 90, functions: 50 },
  "src/skills/adapters/claude-code.ts": { lines: 75, branches: 40, functions: 85 },
  "src/skills/adapters/mcp.ts": { lines: 30, branches: 90, functions: 50 },
  "src/skills/adapters/openclaw.ts": { lines: 25, branches: 90, functions: 50 },
  // Raised above the original 60/55/70 after root-causing the c8 drop: file-lock's
  // temp children were .ts outside the package scope, so tsx compiled them and
  // their transitive imports as CJS, creating a second source map under the same
  // URL as the ESM test run. They are now .mts with file:// imports (ESM only);
  // clean baseline is ~95.9/69.6/100. ~5pt headroom; never lower to pass a flake.
  "src/coordination/file-lock.ts": { lines: 90, branches: 60, functions: 90 },
  "src/session/rewind.ts": { lines: 95, branches: 80, functions: 95 },
  "src/session/transcript.ts": { lines: 85, branches: 55, functions: 90 },
  "src/tools/executor.ts": { lines: 95, branches: 90, functions: 95 },
  "src/memory/storage.ts": { lines: 75, branches: 65, functions: 80 },
  // Raised above the original 80/75/55. The v1.25.3 "worker loss" (42.1/92.72/50)
  // was the same CJS/ESM dual-source-map race from file-lock.test.ts temp children;
  // with ESM-only children its clean coverage is ~100/96/100 (standalone
  // 100/95/100). ~5pt headroom; never lower these floors again to pass a flake.
  "src/util/error-report.ts": { lines: 95, branches: 90, functions: 95 },
};

function normalizePath(p) {
  return String(p).replace(/\\/g, "/");
}

/**
 * @param {Record<string, any>} summary coverage-summary.json contents
 * @param {Record<string, {lines:number, branches:number, functions:number}>} thresholds
 * @returns {{rows: Array<{file:string, actual:any, min:any, ok:boolean}>, failures: string[]}}
 */
export function evaluateCoverage(summary, thresholds = THRESHOLDS) {
  const rows = [];
  const failures = [];
  const keys = Object.keys(summary).filter((k) => k !== "total");
  for (const [file, min] of Object.entries(thresholds)) {
    const key = keys.find((k) => normalizePath(k).endsWith(`/${file}`) || normalizePath(k) === file);
    if (!key) {
      failures.push(`${file}: missing from coverage summary`);
      rows.push({ file, actual: null, min, ok: false });
      continue;
    }
    const e = summary[key];
    const actual = {
      lines: Number(e?.lines?.pct ?? 0),
      branches: Number(e?.branches?.pct ?? 0),
      functions: Number(e?.functions?.pct ?? 0),
    };
    const problems = [];
    for (const metric of ["lines", "branches", "functions"]) {
      if (actual[metric] + 1e-9 < min[metric]) problems.push(`${metric} ${actual[metric]}% < ${min[metric]}%`);
    }
    const ok = problems.length === 0;
    if (!ok) failures.push(`${file}: ${problems.join(", ")}`);
    rows.push({ file, actual, min, ok });
  }
  return { rows, failures };
}

/**
 * Guard against the v1.25.3/v1.25.4 intermittent drop: temp test children
 * outside the package scope were compiled as CJS by tsx, so c8 saw two
 * incompatible source maps for the same src URL and picked whichever raw
 * report sorted last. Detecting CJS wrapper functions in raw reports for src
 * modules turns that silent variant race into a loud, actionable failure.
 *
 * @param {string} tempDir c8 raw report directory (default coverage/tmp)
 * @returns {string[]} raw report filenames containing a CJS-compiled src module
 */
export function findCjsCoverageReports(tempDir) {
  if (!tempDir || !existsSync(tempDir)) return [];
  const CJS_MARKERS = new Set(["__copyProps", "__export", "__toCommonJS"]);
  const bad = new Set();
  for (const file of readdirSync(tempDir)) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(tempDir, file), "utf-8"));
    } catch {
      continue;
    }
    if (!raw || !Array.isArray(raw.result)) continue;
    for (const script of raw.result) {
      const url = String(script?.url || "");
      if (!/\/src\/.*\.ts$/.test(url)) continue;
      if (Array.isArray(script.functions) && script.functions.some((f) => CJS_MARKERS.has(f?.functionName))) {
        bad.add(file);
      }
    }
  }
  return [...bad];
}

function main() {
  const summaryPath = resolve(ROOT, "coverage", "coverage-summary.json");
  if (!existsSync(summaryPath)) {
    process.stderr.write(`Coverage summary missing: ${summaryPath}\nRun: npm run test:coverage\n`);
    process.exit(1);
  }
  const summary = JSON.parse(readFileSync(summaryPath, "utf-8"));
  const { rows, failures } = evaluateCoverage(summary);
  const cjsRaw = findCjsCoverageReports(resolve(ROOT, "coverage", "tmp"));
  if (cjsRaw.length > 0) {
    failures.push(
      `CJS/ESM coverage variants detected in ${cjsRaw.length} raw report(s) (${cjsRaw.slice(0, 5).join(", ")}): ` +
      "temp test children or their imports were compiled as CJS. Use .mts/ESM temp fixtures (file:// imports on Windows); " +
      "c8 would otherwise pick one of two incompatible source maps at random.",
    );
  }

  const header = "Module coverage gates (lines / branches / functions):";
  process.stdout.write(`\n${header}\n`);
  for (const row of rows) {
    const a = row.actual;
    const m = row.min;
    const actualText = a ? `${a.lines}% / ${a.branches}% / ${a.functions}%` : "missing";
    const minText = `${m.lines}% / ${m.branches}% / ${m.functions}%`;
    process.stdout.write(`  ${row.ok ? "PASS" : "FAIL"}  ${row.file}  actual ${actualText}  min ${minText}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ["### Coverage gates", "", "| Module | Lines | Branches | Functions | Result |", "|---|---|---|---|---|"];
    for (const row of rows) {
      const a = row.actual;
      const m = row.min;
      lines.push(`| \`${row.file}\` | ${a?.lines ?? "?"}% (min ${m.lines}%) | ${a?.branches ?? "?"}% (min ${m.branches}%) | ${a?.functions ?? "?"}% (min ${m.functions}%) | ${row.ok ? "PASS" : "FAIL"} |`);
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
  if (failures.length > 0) {
    process.stderr.write(`\nCoverage gate failures:\n${failures.map((f) => `  - ${f}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("All module coverage gates passed.\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
