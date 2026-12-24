// =============================================================================
// bin/path-env.js unit tests — the `orbloop` bin shim's PATH construction.
//
// Regression guard: Windows env blocks spell the variable `Path`, so spreading
// `process.env` yields `Path` (not `PATH`). Reading only `env.PATH` used to
// rebuild PATH out of nothing, dropping `D:\Tools\nodejs` and making `npx`
// unresolvable — orbloop failed on every Windows machine.
//
// The builder is platform-parameterised, so these run identically on Windows
// and Linux. All paths are derived with path.join() so separator style matches
// whatever the shim computes.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { buildChildEnv } from "../bin/path-env.js";

const SYS_ROOT = "C:\\Windows";
const SYS32 = join(SYS_ROOT, "System32");
const CWD = "C:\\repo\\orbloop";
const BIN_DIR = join(CWD, "node_modules", ".bin");
const NODE_DIR = "D:\\Tools\\nodejs";

function entries(value: string | undefined): string[] {
  return String(value ?? "").split(";").filter((p) => p.trim() !== "");
}

const win32 = { platform: "win32" as const, cwd: CWD };

test("win32: Path-only env keeps the inherited nodejs dir and publishes a single PATH key", () => {
  const env = buildChildEnv({ Path: [NODE_DIR, SYS32].join(";"), SystemRoot: SYS_ROOT }, win32);

  assert.equal(env.Path, undefined, "Path 必须被删除，否则会遮蔽重建后的 PATH");
  assert.ok(entries(env.PATH).includes(NODE_DIR), `重建后的 PATH 必须保留原始 nodejs 目录，实际 ${env.PATH}`);
  // System32 already present → not duplicated; Windows root + repo .bin prepended.
  assert.deepEqual(entries(env.PATH), [SYS_ROOT, BIN_DIR, NODE_DIR, SYS32]);
});

test("win32: PATH-only env behaves identically", () => {
  const env = buildChildEnv({ PATH: [NODE_DIR, SYS32].join(";"), SystemRoot: SYS_ROOT }, win32);

  assert.ok(entries(env.PATH).includes(NODE_DIR), `PATH-only 输入也不许丢掉 nodejs 目录，实际 ${env.PATH}`);
  assert.deepEqual(entries(env.PATH), [SYS_ROOT, BIN_DIR, NODE_DIR, SYS32]);
});

test("win32: both spellings present but different → Path wins, stale PATH is discarded", () => {
  const stale = "E:\\stale\\only-here";
  const env = buildChildEnv(
    { Path: [NODE_DIR, SYS32].join(";"), PATH: stale, SystemRoot: SYS_ROOT },
    win32,
  );

  const got = entries(env.PATH);
  assert.equal(env.Path, undefined, "两个键同时存在时也必须只留 PATH 一个键");
  assert.ok(got.includes(NODE_DIR), `必须以 Path 的值为准并保留 nodejs 目录，实际 ${env.PATH}`);
  assert.ok(!got.includes(stale), `过期的 PATH 值不应混入，实际 ${env.PATH}`);
  assert.deepEqual(got, [SYS_ROOT, BIN_DIR, NODE_DIR, SYS32]);
});

test("non-win32: env is passed through untouched", () => {
  const base = { PATH: "/usr/local/bin:/usr/bin", HOME: "/home/u" };
  const env = buildChildEnv(base, { platform: "linux", cwd: "/repo/orbloop" });

  assert.deepEqual(env, base);
  assert.notEqual(env, base, "应返回浅拷贝，不能就地改写调用方的 env");
  assert.ok(!String(env.PATH).includes("/repo/orbloop/node_modules/.bin"));
});
