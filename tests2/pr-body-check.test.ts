// =============================================================================
// PR body shape check (scripts/check-pr-body.mjs): the CI gate that makes
// .github/PULL_REQUEST_TEMPLATE.md more than decoration.
//
// The script is the whole contract, so it is tested as a real subprocess (its
// exit code and ::error/::warning annotations are what CI consumes, not a
// returned object). Rules under test, and nothing else:
//   1. `## Verification` / `## 验证` / `## 测试` section exists (outside fences)
//   2. non-empty after HTML comments are stripped
//   3. contains a backtick, `npm run`, or a link
// Plus the trust/visibility split: same-repo violations exit 1, fork and
// unknown-origin violations only warn.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";

const SCRIPT = join(REPO_ROOT, "scripts", "check-pr-body.mjs");
const BASE = "zhi-zhi-z/orbloop";

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

function runCheck(
  body: string,
  options: {
    headRepo?: string | undefined;
    headFork?: string | undefined;
    bodyFile?: string;
  } = {},
): RunResult {
  const dir = mkdtempSync(join(tmpdir(), "pr-body-check-"));
  const outputFile = join(dir, "github_output");
  const summaryFile = join(dir, "github_summary");
  try {
    writeFileSync(outputFile, "", "utf-8");
    writeFileSync(summaryFile, "", "utf-8");
    const env = isolatedProcessEnv({
      PR_BODY: options.bodyFile ? undefined : body,
      PR_BASE_REPO: BASE,
      PR_HEAD_REPO: options.headRepo === undefined ? BASE : options.headRepo,
      PR_HEAD_FORK: options.headFork,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });
    const args = [SCRIPT];
    if (options.bodyFile) args.push("--body-file", options.bodyFile);
    const r = spawnSync(process.execPath, args, { cwd: REPO_ROOT, env, encoding: "utf-8" });
    return {
      status: r.status,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      output: existsSync(outputFile) ? readFileSync(outputFile, "utf-8") : "",
    };
  } finally {
    cleanupTempDir(dir, "pr-body-check");
  }
}

const cmd = "`npm run typecheck`";
const withVerification = (section: string) => `## Summary\n\n改了点东西。\n\n## Verification\n\n${section}\n`;

test("missing verification section fails with the exact repair hint", () => {
  const r = runCheck("## Summary\n\n改了点东西。\n\n## Notes for reviewers\n\n无。\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /找不到验证段/);
  assert.match(r.stdout, /::error title=PR 正文缺少可核对的验证段::/);
  assert.match(r.stdout, /结论：\*\*未通过\*\*/);
});

test("an empty body fails (no section to find)", () => {
  const r = runCheck("");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /找不到验证段/);
  assert.equal(r.output.trim(), "fork_reminder=false");
});

test("a section with only HTML comments counts as empty", () => {
  const r = runCheck("## Verification\n\n<!-- 列出实际跑过的命令和结果；没跑的写原因。 -->\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /去掉 HTML 注释后是空的/);
});

test("a heading with nothing under it counts as empty", () => {
  const r = runCheck("## Verification\n\n## Notes for reviewers\n\n无。\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /去掉 HTML 注释后是空的/);
});

test("prose without a command or link is rejected (shape-first, not tone-only)", () => {
  const r = runCheck(withVerification("都跑过了，应该没问题。"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /没有可核对的内容/);
});

test("a backticked command passes", () => {
  const r = runCheck(withVerification(`- ${cmd} — 0 error`));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /PASS/);
  assert.equal(r.output.trim(), "fork_reminder=false");
});

test("`npm run` without backticks passes", () => {
  const r = runCheck(withVerification("- npm run typecheck：0 error"));
  assert.equal(r.status, 0);
});

test("a lone link passes", () => {
  const r = runCheck("## 测试\n\n见 https://github.com/zhi-zhi-z/orbloop/actions/runs/1 的 Windows job。\n");
  assert.equal(r.status, 0);
});

test("a command nested under a ### subheading still counts (subsections stay inside)", () => {
  const r = runCheck(withVerification(`### 单元测试\n\n- ${cmd} 通过\n\n## Notes for reviewers\n\n无。`));
  assert.equal(r.status, 0);
});

test("a `#` line inside a ~~~ fence does not truncate the section", () => {
  const body = [
    "## Verification",
    "",
    "~~~bash",
    "# 先跑类型检查",
    "npm run typecheck",
    "~~~",
    "",
    "结果：0 error。",
  ].join("\n");
  const r = runCheck(`${body}\n`);
  assert.equal(r.status, 0, "the fence body must stay inside the section");
});

test("a `## Verification` inside a fenced block is not a real section", () => {
  const body = ["~~~bash", "## Verification", "", "npm run typecheck", "~~~", "", "没有真的验证段。"].join("\n");
  const r = runCheck(`${body}\n`);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /找不到验证段/);
});

test("the unfilled repository template fails (empty template must not look green)", () => {
  const r = runCheck("", { bodyFile: join(REPO_ROOT, ".github", "PULL_REQUEST_TEMPLATE.md") });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /去掉 HTML 注释后是空的/);
});

test("same-repo branch violation is red", () => {
  const r = runCheck("## Summary\n\n无验证段。\n", { headRepo: BASE });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /同仓库分支/);
  assert.equal(r.output.trim(), "fork_reminder=false");
});

test("fork violation only warns and asks the workflow for a reminder comment", () => {
  const r = runCheck("## Summary\n\n无验证段。\n", { headRepo: "someone/orbloop", headFork: "true" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning title=PR 正文缺少可核对的验证段::/);
  assert.doesNotMatch(r.stdout, /::error/);
  assert.equal(r.output.trim(), "fork_reminder=true");
});

test("an unknown head repository is treated like a fork (never red a stranger)", () => {
  const r = runCheck("## Summary\n\n无验证段。\n", { headRepo: "" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /来源未知/);
  assert.equal(r.output.trim(), "fork_reminder=true");
});

test("a passing body on a fork needs no reminder", () => {
  const r = runCheck(withVerification(`- ${cmd} — 0 error`), { headRepo: "someone/orbloop", headFork: "true" });
  assert.equal(r.status, 0);
  assert.equal(r.output.trim(), "fork_reminder=false");
});
