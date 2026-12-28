// =============================================================================
// v1.25.7 回归：REPL 的 stdin EOF（Ctrl+D / 管道输入结束）必须优雅退出。
//
// 缺陷现场：`echo "" | orbloop` 打印 banner 后一直挂着，只能 Ctrl+C。
// 根因：readline 在 EOF 时只发 "close" 事件，repl.ts 没有注册 close 处理，
//       bootstrap() 里的定时器（memory consolidate 600s / blackboard heartbeat
//       30s）继续把事件循环撑住，进程因此永不退出。
// 修法：src/cli/stdin-eof.ts 的 guard —— 空闲时立刻走 /exit 的退出路径；
//       有回合在跑时等它跑完再退（绝不打断工具执行）。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createEofExitGuard } from "../src/cli/stdin-eof.js";
import { VERSION } from "../src/version.js";
import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";

/** 退出预算：tsx 启动 + bootstrap（含 5s 上限的更新检查）+ 收尾落盘。 */
const EOF_EXIT_BUDGET_MS = 60_000;

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** 起一个真实 REPL（非 engine 模式），cwd 用临时工作区，数据落临时 home。 */
function spawnRepl(cwd: string, dataHome: string): ChildProcess {
  mkdirSync(cwd, { recursive: true });
  // 关掉退出时的会话总结：这条用例只验证 EOF 收尾路径，不需要额外的模型调用
  // （哨兵 key 下必然失败），也让子进程不去执行 recipes/session-learn 的代码。
  mkdirSync(join(cwd, ".orbloop"), { recursive: true });
  writeFileSync(
    join(cwd, ".orbloop", "config.yaml"),
    "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n",
    "utf-8",
  );
  return spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
    cwd,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: dataHome,
      // bootstrap 硬性要求这个键存在；哨兵值保证不会有任何真实调用。
      DEEPSEEK_API_KEY: "sk-test-stdin-eof-not-a-real-key",
      NO_COLOR: "1",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function collect(child: ChildProcess): { out: () => string; err: () => string } {
  let out = "";
  let err = "";
  child.stdout?.on("data", (d: Buffer | string) => { out += strip(String(d)); });
  child.stderr?.on("data", (d: Buffer | string) => { err += strip(String(d)); });
  return { out: () => out, err: () => err };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null; elapsed: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      reject(new Error(`REPL 未在 ${timeoutMs}ms 内退出（stdin EOF 后挂住）`));
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, elapsed: Date.now() - started }); });
  });
}

/**
 * 退出必须「干净」：code 0、不是被信号杀死、stderr 里没有 libuv 断言。
 *
 * 为什么单独抽出来：Windows 上 `process.exit()` 撞上进行中的 stdin 异步读时，
 * 进程会 abort（`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
 * src\win\async.c:76`，退出码 0xC0000409 / 3221226505）。这是**收尾竞态**，
 * 只在特定时序下出现 —— 早先"全量 606 绿"时它其实单个跑就是红的。所以这里
 * 同时钉 code / signal / stderr 三件事，任何一个不对都失败。
 */
function assertCleanExit(
  r: { code: number | null; signal: NodeJS.Signals | null },
  io: { out: () => string; err: () => string },
): void {
  assert.equal(r.signal, null, `退出不得依赖信号（signal=${r.signal}）\nSTDOUT:\n${io.out()}\nSTDERR:\n${io.err()}`);
  assert.equal(r.code, 0, `退出码应为 0（实际 ${r.code}）\nSTDOUT:\n${io.out()}\nSTDERR:\n${io.err()}`);
  assert.doesNotMatch(
    io.err(),
    /Assertion failed/,
    `退出时不得有 libuv 断言（进程 abort 会给出 0xC0000409）\nSTDERR:\n${io.err()}`,
  );
}

async function waitForText(get: () => string, needle: RegExp, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (needle.test(get())) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待 ${needle} 超时（${timeoutMs}ms）。实际输出尾部：\n${get().slice(-1500)}`);
}

test("EOF guard: 空闲时收到 EOF 立刻走退出路径", () => {
  let exits = 0;
  const guard = createEofExitGuard(() => { exits++; });
  assert.equal(guard.eofSeen(), false);
  guard.onEof();
  assert.equal(guard.eofSeen(), true);
  assert.equal(exits, 1, "空闲 EOF 必须立刻退出");
  // 重复的 close（例如 stdin 被多次 end）不得触发第二次退出。
  guard.onEof();
  assert.equal(exits, 1);
});

test("EOF guard: 有回合在跑时等回合结束再退出，不中途打断", () => {
  let exits = 0;
  const guard = createEofExitGuard(() => { exits++; });
  guard.beginTurn();
  guard.beginTurn(); // 排队中的回合也算在飞行
  guard.onEof();
  assert.equal(exits, 0, "回合未结束时绝不能退出（会打断工具执行）");
  guard.endTurn();
  assert.equal(exits, 0, "还有一个回合在跑，继续等");
  guard.endTurn();
  assert.equal(exits, 1, "最后一个回合结束后退出");
});

test("version.ts 与 package.json 同版本（banner 不再有第二个版本源）", () => {
  const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test("管道输入 EOF：REPL 以退出码 0 结束，且 banner 显示真实版本", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-eof-pipe-"));
  const dataHome = join(root, "data");
  const workspace = join(root, "ws");
  const child = spawnRepl(workspace, dataHome);
  const io = collect(child);
  try {
    // echo "" | orbloop：stdin 立刻 EOF。
    child.stdin?.end();
    const { code, signal, elapsed } = await waitForExit(child, EOF_EXIT_BUDGET_MS);
    const out = io.out();
    assertCleanExit({ code, signal }, io);
    assert.ok(elapsed < EOF_EXIT_BUDGET_MS, `退出耗时 ${elapsed}ms 超出预算`);
    assert.match(
      out,
      new RegExp(`OrbLoop\\s+v${VERSION.replace(/\./g, "\\.")}\\s+—\\s+a local-first coding agent for your terminal`),
      `banner 必须打印 src/version.ts 的版本，实际输出：\n${out.slice(0, 800)}`,
    );
    assert.doesNotMatch(out + io.err(), /Fatal/, "不得以未捕获异常退出");
  } finally {
    await stopChild(child);
    cleanupTempDir(root, "repl-eof-pipe");
  }
});

test("交互式场景 EOF（提示符处 stdin 关闭）：正常收尾并落盘会话状态", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-eof-interactive-"));
  const dataHome = join(root, "data");
  const workspace = join(root, "ws");
  const child = spawnRepl(workspace, dataHome);
  const io = collect(child);
  try {
    // 先等 REPL 真正进到提示符（bootstrap 完成、readline 已接管 stdin），
    // 再关闭 stdin —— 这正是 Ctrl+D 触发的 "close" 事件路径。
    await waitForText(io.out, /You\s*>/, EOF_EXIT_BUDGET_MS);
    child.stdin?.end();
    const { code, signal } = await waitForExit(child, EOF_EXIT_BUDGET_MS);
    assertCleanExit({ code, signal }, io);
    // /exit 的收尾路径会保存会话状态；空闲 EOF 必须走同一条路。
    const sessionsDir = join(dataHome, "sessions");
    const saved = existsSync(sessionsDir)
      ? readdirSync(sessionsDir).filter((d) => existsSync(join(sessionsDir, d, "session-state.json")))
      : [];
    assert.ok(saved.length > 0, `EOF 退出必须保存会话状态（${sessionsDir} 下没有 session-state.json）`);
  } finally {
    await stopChild(child);
    cleanupTempDir(root, "repl-eof-interactive");
  }
});

// -----------------------------------------------------------------------------
// 真实安装形态：`orbloop` 命令走 bin shim → tsx CLI → node src/repl.ts。
// 只测 `node --import tsx/loader src/repl.ts` 会漏掉这一层；早先的崩溃（libuv
// abort）就在这条链上被漏掉了 —— 上面两个用例当时并不稳定复现。
// -----------------------------------------------------------------------------
test("真实 bin 形态：`echo \"\" | orbloop` 退出码 0，且无 libuv 断言", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-eof-bin-"));
  const dataHome = join(root, "data");
  const workspace = join(root, "ws");
  mkdirSync(join(workspace, ".orbloop"), { recursive: true });
  writeFileSync(
    join(workspace, ".orbloop", "config.yaml"),
    "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n",
    "utf-8",
  );
  const child = spawn(process.execPath, [join(REPO_ROOT, "bin", "orbloop.js")], {
    cwd: workspace,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: dataHome,
      DEEPSEEK_API_KEY: "sk-test-stdin-eof-not-a-real-key",
      NO_COLOR: "1",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const io = collect(child);
  try {
    child.stdin?.end();
    const { code, signal } = await waitForExit(child, EOF_EXIT_BUDGET_MS);
    assertCleanExit({ code, signal }, io);
    assert.match(io.out(), /Saved · orbloop continue/, `bin 形态 EOF 也必须走 /exit 收尾\nSTDOUT:\n${io.out()}`);
  } finally {
    await stopChild(child);
    cleanupTempDir(root, "repl-eof-bin");
  }
});
