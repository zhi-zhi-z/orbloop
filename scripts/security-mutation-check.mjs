#!/usr/bin/env node
// =============================================================================
// Security-gate mutation checks.
//
// Temporarily breaks one security invariant at a time and asserts that its
// regression tests fail ("mutant killed"), then restores the source. This
// guards against tests that silently stop protecting a security boundary.
//
// Run: npm run test:mutation
// Nightly workflow runs this after coverage. Source is restored in `finally`.
// =============================================================================

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSX = resolve(ROOT, "node_modules/tsx/dist/cli.mjs");

const MUTATIONS = [
  {
    name: "config-server auth bypass",
    file: "src/web/config-server.ts",
    from: 'return url.searchParams.get("token") === token;',
    to: "return true;",
    test: "tests2/config-server-security.test.ts",
  },
  {
    name: "provider signal dropped",
    file: "src/llm/openai-provider.ts",
    from: "params.signal ? { signal: params.signal } : undefined,",
    to: "undefined,",
    test: "tests2/abort-signal.test.ts",
  },
  {
    name: "permission bypass ignored",
    file: "src/security/permission-mode.ts",
    from: 'if (m === "bypass") return true;',
    to: 'if (m === "bypass") return null;',
    test: "tests2/permission-mode.test.ts",
  },
  {
    name: "redact key-name regression",
    file: "src/security/redact.ts",
    from: '"$1[REDACTED]$3"',
    to: '"$1: [REDACTED]$3"',
    test: "tests2/file-tool-limits.test.ts",
  },
  {
    name: "proxy credentials handed to children",
    file: "src/security/proxy-env.ts",
    from: "out[key] = stripProxyCredentials(value);",
    to: "out[key] = value;",
    test: "tests2/proxy-credentials.test.ts",
  },
  {
    name: "write cap bypassed",
    file: "src/tools/builtin-tools.ts",
    from: "if (contentBytes > limit) {",
    to: "if (false) {",
    test: "tests2/file-tool-limits.test.ts",
  },
  {
    // The golden fixture locks the assembled system prompt byte-for-byte, so any
    // edit to a static guidance line must fail it. Anchored on the full line: the
    // read-only branch carries a near-identical twin ("… right read-only tool.").
    name: "prompt golden drift",
    file: "src/runtime/prompt.ts",
    from: "- THINK first: understand what the user wants, then pick the right tool.",
    to: "- THINK after acting: understand what the user wants, then pick the right tool.",
    test: "tests2/prompt-golden.test.ts",
  },
  {
    name: "model-call clean abort ignored",
    file: "src/runtime/model-call.ts",
    from: "if (ac.signal.aborted || input.isGlobalAborted()) {",
    to: "if (false) {",
    test: "tests2/model-call.test.ts",
  },
  {
    name: "tool-batch permission pre-pass ignored",
    file: "src/runtime/tool-batch.ts",
    from: "if (item.dangerous) {",
    to: "if (false) {",
    test: "tests2/permission-mode.test.ts",
  },
  {
    name: "finish_task todo clear skipped",
    file: "src/runtime/tool-batch.ts",
    from: "input.setTodoList([]);",
    to: "/* todo clear skipped */",
    test: "tests2/tool-batch.test.ts",
  },
  {
    name: "runtime-state permission mode disconnected",
    file: "src/security/permission-ask.ts",
    from: "permissionModeAutoAllow(state.permissionMode, toolName)",
    to: 'permissionModeAutoAllow("ask", toolName)',
    test: "tests2/permission-mode.test.ts",
  },
  {
    name: "finish_task TurnState disconnected",
    file: "src/runtime/tool-batch.ts",
    from: "turn.finishRequested = true;",
    to: "turn.finishRequested = false;",
    test: "tests2/completion.test.ts",
  },
];

let failed = 0;
for (const m of MUTATIONS) {
  const path = resolve(ROOT, m.file);
  const original = readFileSync(path, "utf-8");
  if (!original.includes(m.from)) {
    process.stdout.write(`${m.name}: MUTATION-APPLY-FAILED (pattern not found)\n`);
    failed++;
    continue;
  }
  // `replace` hits the first match only, so a non-unique anchor silently mutates
  // some other site and the check no longer proves what its name claims.
  if (original.split(m.from).length > 2) {
    process.stdout.write(`${m.name}: MUTATION-APPLY-FAILED (pattern is not unique)\n`);
    failed++;
    continue;
  }
  try {
    writeFileSync(path, original.replace(m.from, m.to), "utf-8");
    const r = spawnSync(process.execPath, [TSX, "--test", m.test], { cwd: ROOT, encoding: "utf-8", timeout: 120_000 });
    if (r.status !== 0) {
      process.stdout.write(`${m.name}: MUTANT KILLED (exit ${r.status})\n`);
    } else {
      process.stdout.write(`${m.name}: MUTANT SURVIVED\n`);
      failed++;
    }
  } finally {
    writeFileSync(path, original, "utf-8");
  }
}

if (failed > 0) {
  process.stderr.write(`\n${failed} mutation check(s) failed.\n`);
  process.exit(1);
}
process.stdout.write(`All ${MUTATIONS.length} mutation checks killed.\n`);
