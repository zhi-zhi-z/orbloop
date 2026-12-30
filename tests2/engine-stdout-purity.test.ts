// =============================================================================
// Engine stdout purity (1.25.9): the desktop engine child speaks JSONL on
// stdout. The new startup guidance (workspace line, danger warning, non-TTY
// reminder, first-run examples) must therefore add NOT ONE BYTE there — this
// test parses every single stdout line as JSON and greps for the guidance copy.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedEngineEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";

/** Copy that only the human REPL may print. */
const REPL_ONLY = ["当前工作区：", "  ✕ ", "  · 原因：", "  · 下一步：", "不会回显", "试试：", "OrbLoop v"];

test("engine child stdout is pure JSONL — the REPL guidance never leaks in", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-engine-purity-"));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  writeFileSync(join(work, ".orbloop", "config.yaml"), "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n", "utf-8");

  const child: ChildProcess = spawnTsx([join(REPO_ROOT, "src", "engine.ts")], {
    cwd: work,
    env: isolatedEngineEnv({
      ORBLOOP_DATA_HOME: join(root, "data"),
      ORBLOOP_TEST_PROVIDER_MODULE: join(REPO_ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer | string) => { stdout += String(d); });
  child.stderr?.on("data", (d: Buffer | string) => { stderr += String(d); });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !stdout.includes("\"ready\"")) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.match(stdout, /"type":"ready"/, `engine never became ready\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr.slice(-2000)}`);

  child.stdin?.write(JSON.stringify({ cmd: "exit" }) + "\n");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 20_000);
    child.on("close", () => { clearTimeout(timer); resolve(); });
  });
  try { await stopChild(child); } catch { /* already gone */ }

  try {
    const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
    assert.ok(lines.length >= 1, `expected at least the ready event, got:\n${stdout}`);
    const bad: string[] = [];
    for (const line of lines) {
      try { JSON.parse(line); } catch { bad.push(line); }
    }
    assert.deepEqual(bad, [], "every stdout line must be valid JSON — no extra bytes at all");

    for (const text of REPL_ONLY) {
      assert.equal(stdout.includes(text), false, `engine stdout must not contain ${JSON.stringify(text)}`);
      assert.equal(stderr.includes(text), false, `engine stderr must not contain REPL guidance ${JSON.stringify(text)}`);
    }

    // The conversation marks (src/tui/answer-mark.ts) are a CLI-screen layer
    // only: the desktop draws its own bubbles, so the engine child prints
    // neither the reply mark nor a system-line prefix. stdout stays pure JSONL.
    for (const mark of ["● ", "  · turn:", "  · Saved"]) {
      assert.equal(stdout.includes(mark), false, `engine stdout must not contain the screen mark ${JSON.stringify(mark)}`);
      assert.equal(stderr.includes(mark), false, `engine stderr must not contain the screen mark ${JSON.stringify(mark)}`);
    }
  } finally {
    cleanupTempDir(root, "engine-stdout-purity");
  }
});
