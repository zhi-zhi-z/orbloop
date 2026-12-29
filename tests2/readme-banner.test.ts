// =============================================================================
// README banner 守护：README 里的 banner 代码块必须与运行时真实输出**逐字节相等**。
//
// 背景：v1.25.7 的 README 曾把 figlet Big 的形变字抄错（每行尾部 padding 空格丢失），
// 而当时的"核对"用了 rtrim + 丢空行的宽松比较，所以误报一致。这条测试不做任何
// trim / 空白折叠：只去掉 ANSI 颜色序列（终端专属），其余字符（含行首/行尾空格）严格比较。
//
// v1.25.14：banner 从 6 行 ASCII 大字改成 2 行（wordmark + 版本号 / tagline）。
// 同时锁住两条"退路"：控制台不支持 UTF-8 时自动降级成纯文本 `orbloop`，
// ORBLOOP_NO_BANNER=1 时整块 banner 不出现（状态行与「试试」仍在）。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";
import { VERSION } from "../src/version.js";
import { TAGLINE } from "../src/runtime/startup-guidance.js";

const README_PATH = join(REPO_ROOT, "README.md");
const BANNER_START = "OrbLoop v"; // wordmark 行（ASCII 退路里是 orbloop v…）
const BANNER_END = TAGLINE; // tagline 行
const EXPECTED_HEIGHT = 2; // wordmark（含版本号）+ tagline
const VERSION_LINE = `◉ OrbLoop v${VERSION}`;
const ASCII_VERSION_LINE = `orbloop v${VERSION}`;
const ASCII_TAGLINE = "local-first coding agent | terminal + desktop";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** 从 README 里取出 banner 代码块（fence 内的原始行，保留全部空白）。 */
function readmeBannerBlock(): string[] {
  const lines = readFileSync(README_PATH, "utf-8").split(/\r?\n/);
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith("```")) continue;
    if (open === -1) { open = i; continue; }
    const body = lines.slice(open + 1, i);
    if (body.some((l) => l.includes(BANNER_START)) && body.some((l) => l.includes(BANNER_END))) {
      return body;
    }
    open = -1;
  }
  assert.fail(`README (${README_PATH}) 里找不到 banner 代码块`);
}

/** 起一个真实 REPL（stdin 立刻 EOF），返回去掉 ANSI 后的完整 stdout。 */
async function runRepl(envOverrides: Record<string, string | undefined>, timeoutMs = 120_000): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "orbloop-banner-"));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  // 只关心 banner 渲染，关掉会话总结与自动学习（避免任何模型调用）。
  mkdirSync(join(workspace, ".orbloop"), { recursive: true });
  writeFileSync(join(workspace, ".orbloop", "config.yaml"), "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n", "utf-8");
  const child: ChildProcess = spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
    cwd: workspace,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: join(root, "data"),
      DEEPSEEK_API_KEY: "sk-test-readme-banner-not-a-real-key",
      NO_COLOR: "1",
      // 版本检查在后台跑，但结果是随机的网络事实：抓字节时一律关掉。
      ORBLOOP_SKIP_UPDATE_CHECK: "1",
      ...envOverrides,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer | string) => { out += String(d); });
  try {
    child.stdin?.end();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        reject(new Error(`REPL 未在 ${timeoutMs}ms 内退出（banner 抓取失败）`));
      }, timeoutMs);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("close", () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    await stopChild(child);
    cleanupTempDir(root, "readme-banner");
  }
  return stripAnsi(out).split(/\r?\n/);
}

/** 取 banner 那一段：wordmark 行到 tagline 行（含）。三个字形档都认。 */
function bannerSlice(lines: string[], out: string): string[] {
  const first = lines.findIndex((l) => /^(?:[◉◆] OrbLoop|orbloop) v\d/.test(l));
  const last = lines.findIndex((l) => /^local-first coding agent [·|] terminal \+ desktop$/.test(l));
  assert.ok(first >= 0 && last > first, `运行时输出里找不到 banner。实际输出：\n${out.slice(0, 1200)}`);
  return lines.slice(first, last + 1);
}

test("README banner 与运行时输出逐字节相等（不 trim、不折叠空白）", { timeout: 180_000 }, async () => {
  const readme = readmeBannerBlock();
  // TERM 明确给一个支持 UTF-8 的终端名：这台机器上的 CI 管道也会走 unicode 档。
  const lines = await runRepl({ TERM: "xterm-256color", CI: "1" });
  const runtime = bannerSlice(lines, lines.join("\n"));

  assert.equal(readme.length, EXPECTED_HEIGHT, `README banner 应为 ${EXPECTED_HEIGHT} 行，实际 ${readme.length} 行`);
  assert.equal(runtime.length, EXPECTED_HEIGHT, `运行时 banner 应为 ${EXPECTED_HEIGHT} 行，实际 ${runtime.length} 行`);
  // 版本行同时钉住品牌名、版本号与标语（任何一边改动都必须两边一起改），再做逐字节比较。
  assert.equal(runtime[0], VERSION_LINE, `运行时 banner 首行应为 ${JSON.stringify(VERSION_LINE)}`);
  assert.equal(runtime[EXPECTED_HEIGHT - 1], TAGLINE, `运行时 tagline 应为 ${JSON.stringify(TAGLINE)}`);

  const diffs: string[] = [];
  for (let i = 0; i < EXPECTED_HEIGHT; i++) {
    if (readme[i] !== runtime[i]) {
      diffs.push(`  行 ${i + 1}:\n    README : ${JSON.stringify(readme[i])}\n    runtime: ${JSON.stringify(runtime[i])}`);
    }
  }
  assert.equal(
    diffs.length,
    0,
    `README banner 与真实输出不一致（${diffs.length} 行）。JSON 里可看出行首/行尾空格的差异：\n${diffs.join("\n")}\n` +
      `修法：直接把这 ${EXPECTED_HEIGHT} 行替换成运行时 stdout 去掉 ANSI 后的原样拷贝。`,
  );
});

test("控制台不支持 UTF-8 时 banner 自动降级成纯文本 orbloop（用户不配置任何变量）", { timeout: 180_000 }, async () => {
  // TERM=dumb 是"这个控制台连 UTF-8 都不保证"的真实信号；程序自己判断，
  // 不打 ◉ 也不打 ·，而是一行纯 ASCII。
  const lines = await runRepl({ TERM: "dumb", CI: "1" });
  const runtime = bannerSlice(lines, lines.join("\n"));
  assert.deepEqual(runtime, [ASCII_VERSION_LINE, ASCII_TAGLINE], "降级形态必须是纯文本可打印的");
});

test("ORBLOOP_NO_BANNER=1 只隐藏 banner，状态行与「试试」照旧", { timeout: 180_000 }, async () => {
  const lines = await runRepl({ TERM: "xterm-256color", CI: "1", ORBLOOP_NO_BANNER: "1" });
  const text = lines.join("\n");
  assert.equal(text.includes("OrbLoop"), false, `banner 必须完全不出现：\n${text.slice(0, 800)}`);
  assert.equal(text.includes(TAGLINE), false, "tagline 也属于 banner");
  assert.ok(lines.some((l) => l.startsWith("当前工作区：")), "状态行不是 banner，仍然要打印");
  assert.ok(lines.some((l) => l.startsWith("试试：")), "「试试」不是 banner，仍然要打印");
});
