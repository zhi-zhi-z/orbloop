// =============================================================================
// README banner 守护：README 里的 banner 代码块必须与运行时真实输出**逐字节相等**。
//
// 背景：v1.25.7 的 README 曾把 figlet Big 的形变字抄错（每行尾部 padding 空格丢失），
// 而当时的"核对"用了 rtrim + 丢空行的宽松比较，所以误报一致。这条测试不做任何
// trim / 空白折叠：只去掉 ANSI 颜色序列（终端专属），其余字符（含行首/行尾空格）严格比较。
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

const README_PATH = join(REPO_ROOT, "README.md");
const BANNER_START = "____"; // figlet 第一行
const BANNER_END = "OrbLoop v"; // 版本行
const EXPECTED_HEIGHT = 8; // 6 行形变字 + 分隔线 + 版本行
/** 版本行基准：标语是产品定位的一部分，改动必须同时改 README 与运行时。 */
const TAGLINE = "a local-first coding agent for your terminal";
const VERSION_LINE = `  OrbLoop v${VERSION} — ${TAGLINE}`;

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

/** 起一个真实 REPL（stdin 立刻 EOF），抓取 banner 的原始字节。 */
async function runtimeBanner(timeoutMs: number): Promise<string[]> {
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
  const lines = stripAnsi(out).split(/\r?\n/);
  const first = lines.findIndex((l) => l.includes(BANNER_START));
  const last = lines.findIndex((l) => l.includes(BANNER_END));
  assert.ok(first >= 0 && last > first, `运行时输出里找不到 banner。实际输出：\n${out.slice(0, 1200)}`);
  return lines.slice(first, last + 1);
}

test("README banner 与运行时输出逐字节相等（不 trim、不折叠空白）", { timeout: 180_000 }, async () => {
  const readme = readmeBannerBlock();
  const runtime = await runtimeBanner(120_000);

  assert.equal(readme.length, EXPECTED_HEIGHT, `README banner 应为 ${EXPECTED_HEIGHT} 行，实际 ${readme.length} 行`);
  assert.equal(runtime.length, EXPECTED_HEIGHT, `运行时 banner 应为 ${EXPECTED_HEIGHT} 行，实际 ${runtime.length} 行`);
  // 版本行同时钉住版本号与标语（标语改动必须两边一起改），再做逐字节比较。
  assert.equal(runtime[EXPECTED_HEIGHT - 1], VERSION_LINE, `运行时版本行应为 ${JSON.stringify(VERSION_LINE)}`);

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
      `修法：直接把这 8 行替换成运行时 stdout 去掉 ANSI 后的原样拷贝。`,
  );
});
