// =============================================================================
// src/tools/shell-harness.ts buildShellEnv() — Windows `Path`/`PATH` casing.
//
// Same regression class as tests2/bin-path-env.test.ts (the PR #13 bin fix):
// Windows env blocks spell the variable `Path`, so a spread env read through
// `env.PATH` alone rebuilds PATH from nothing and drops `D:\Tools\nodejs` —
// the agent's own shelled-out commands then cannot find `node`.
//
// buildShellEnv now delegates the casing rule to bin/path-env.js (readAnyPath /
// normDir), so these tests also pin the shared contract: one `PATH` key, no
// `Path` key, inherited entries kept. `platform` is injectable, so every case
// runs identically on the Windows and Linux CI jobs. The prepended dirs are
// machine-dependent (Git unix tools / registry Git roots), so assertions target
// the inherited tail instead of an exact list.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { buildShellEnv } from "../src/tools/shell-harness.js";

const SYS_ROOT = "C:\\Windows";
const SYS32 = join(SYS_ROOT, "System32");
const NODE_DIR = "D:\\Tools\\nodejs";
const STALE = "E:\\stale\\only-here";

const win32 = { platform: "win32" as const };

function entries(value: string | undefined): string[] {
  return String(value ?? "").split(";").filter((p) => p.trim() !== "");
}

/** Every key an env object carries that Windows would resolve as "PATH". */
function pathKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((k) => k.toLowerCase() === "path");
}

test("win32: Path-only env keeps D:\\Tools\\nodejs and publishes a single PATH key", () => {
  const env = buildShellEnv({ Path: [NODE_DIR, SYS32].join(";"), SystemRoot: SYS_ROOT }, win32);
  const got = entries(env.PATH);

  assert.equal(env.Path, undefined, "Path 必须被删除，否则会遮蔽重建后的 PATH");
  assert.deepEqual(pathKeys(env), ["PATH"], `只允许存在一个 PATH 键，实际 ${pathKeys(env).join(",")}`);
  assert.ok(got.includes(NODE_DIR), `重建后的 PATH 必须保留原始 nodejs 目录，实际 ${env.PATH}`);
  assert.deepEqual(got.slice(-2), [NODE_DIR, SYS32], `继承条目必须原序保留，实际 ${env.PATH}`);
  assert.equal(got.filter((p) => p.toLowerCase() === SYS32.toLowerCase()).length, 1, "已有的 System32 不应重复");
});

test("win32: PATH-only env behaves identically", () => {
  const env = buildShellEnv({ PATH: [NODE_DIR, SYS32].join(";"), SystemRoot: SYS_ROOT }, win32);
  const got = entries(env.PATH);

  assert.deepEqual(pathKeys(env), ["PATH"]);
  assert.ok(got.includes(NODE_DIR), `PATH-only 输入也不许丢掉 nodejs 目录，实际 ${env.PATH}`);
  assert.deepEqual(got.slice(-2), [NODE_DIR, SYS32]);
});

test("win32: both spellings present but different → Path wins, stale PATH is discarded", () => {
  const env = buildShellEnv({ Path: [NODE_DIR, SYS32].join(";"), PATH: STALE, SystemRoot: SYS_ROOT }, win32);
  const got = entries(env.PATH);

  assert.equal(env.Path, undefined, "两个键同时存在时也必须只留 PATH 一个键");
  assert.deepEqual(pathKeys(env), ["PATH"]);
  assert.ok(got.includes(NODE_DIR), `必须以 Path 的值为准并保留 nodejs 目录，实际 ${env.PATH}`);
  assert.ok(!got.includes(STALE), `过期的 PATH 值不应混入，实际 ${env.PATH}`);
  assert.deepEqual(got.slice(-2), [NODE_DIR, SYS32]);
});

test("non-win32: env is passed through untouched", () => {
  const base = { PATH: "/usr/local/bin:/usr/bin", HOME: "/home/u" };
  const env = buildShellEnv(base, { platform: "linux" });

  assert.deepEqual(env, base);
  assert.notEqual(env, base, "应返回浅拷贝，不能就地改写调用方的 env");
  assert.ok(!String(env.PATH).includes("node_modules"), "非 Windows 不应注入任何目录");
});
