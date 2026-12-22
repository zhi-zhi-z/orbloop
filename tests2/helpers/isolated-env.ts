// =============================================================================
// isolated-env —— 「测试起的引擎绝不许碰用户真实数据」的唯一实现。
//
// 🐛 这条铁律是被真实事故换来的（2026-09-14 查出来的）：
//   `tests/engine.test.ts` 里 `spawnEngine()` 有一处没有覆盖任何环境变量，而
//   测试经常是被 **agent 通过 bash 工具**跑的 —— 那时环境里带着宿主引擎的
//   `OUROBOROS_SESSION_ID` / `OUROBOROS_AGENT_ID` / `OUROBOROS_DATA_HOME`。
//   子引擎继承之后：
//     ① 以**宿主那个会话的身份**启动（引擎的 pinned identity 语义），于是脚本化的
//        测试提问被当成「用户输入」写进**用户真实的会话记录** —— 用户在自己和小 B
//        的对话里看到了 "echo hello" / "bash allow" / "hang forever" 这些脏东西；
//     ② 数据目录落到 ~/.ouroboros，一次运行就多一个真实会话目录（实测攒了 195 个）。
//
// 所以这里只做一件事，但**所有要 spawn 引擎的测试都必须走它**：
//   把宿主进程的 OUROBOROS_* 全部剥掉，再把数据目录钉到临时目录。
//   —— 身份与落盘位置都不能从宿主继承，这是不变量，不是"顺手清一下"。
// =============================================================================

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let sharedHome: string | null = null;

/**
 * 本次测试运行共享的隔离数据目录（同一进程内复用，避免每个用例留一堆临时目录）。
 * 想给单个用例单独隔离就自己 mkdtemp，然后传给 isolatedEngineEnv({ OUROBOROS_DATA_HOME })。
 */
export function sharedTestHome(prefix = "ouro-test-home-"): string {
  if (!sharedHome) sharedHome = mkdtempSync(join(tmpdir(), prefix));
  return sharedHome;
}

/** 宿主上的 provider 密钥：一律不继承，避免测试意外打真实 API。 */
const HOST_SECRET_RE = [
  /^DEEPSEEK_API_KEY$/,
  /^OPENAI_API_KEY$/,
  /^ANTHROPIC_API_KEY$/,
  /^OUROBOROS_API_KEY$/,
];

/**
 * 组装"起一个子进程"要用的干净环境（不预设任何引擎开关）。
 * 剥掉宿主身份（OUROBOROS_*）、微信通道与 provider 密钥。
 */
export function isolatedProcessEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    // ① 剥身份/落盘位置：OUROBOROS_* 一个都不留（宿主的 session/agent/home 全在这批里）
    if (k.startsWith("OUROBOROS_")) continue;
    // ② 剥微信通道（历史遗留：测试里不希望真的去连）
    if (k.startsWith("WECHAT_")) continue;
    // ③ 剥 provider 密钥：真要用真实模型必须由用例显式传回
    if (HOST_SECRET_RE.some((re) => re.test(k))) continue;
    env[k] = v;
  }
  // overrides 里的 `undefined` = 显式删掉这个默认值（而不是留下字符串 "undefined"）。
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  // c8 sets NODE_V8_COVERAGE relative to the parent cwd; engine/child tests run
  // with a temp cwd, which would make Node write coverage into that temp dir
  // (and get deleted). Pin it absolute so subprocess coverage reaches c8.
  if (env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = resolve(env.NODE_V8_COVERAGE);
  return env;
}

/**
 * 组装"起一个测试引擎"要用的环境。
 *
 * @param overrides 该用例自己的覆盖（例如它自己的临时 home、或它想钉住的 session id）。
 *                  **注意**：连 overrides 里的 OUROBOROS_SESSION_ID 都只影响这一个子进程，
 *                  不会泄漏到别的用例 —— 因为我们是从干净底子重建的，不是在宿主 env 上补。
 */
export function isolatedEngineEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  return isolatedProcessEnv({
    OUROBOROS_ENGINE: "1",
    OUROBOROS_TEST: "1",
    // ④ 默认就落到临时目录 —— 忘了传 DATA_HOME 也只是多一个临时目录，不会伤到真实数据
    OUROBOROS_DATA_HOME: sharedTestHome(),
    /**
     * ⑤ 钉死「全局默认工作区」= 未设置（2026-10-21）。
     *
     * 项目级 config（`<cwd>/.ouroboros/config.yaml`）是**开发者本机**的那份，
     * 里面可能有真实用户设的 security.workspaceRoot —— 测试不应该随它漂：
     * 系统提示词的黄金快照、写入范围、相对路径归属都会因此变化。
     * 需要测全局默认的用例自己在 overrides 里传一个临时目录；
     * 要测"从项目配置里读"的用例传 `undefined` 把这个变量删掉。
     */
    OUROBOROS_WORKSPACE_ROOT: "",
    // ⑥ bootstrap() 硬性要求这个键存在（repl.ts:2505-2518），否则 process.exit(1)。
    //    给一个无效哨兵：启动能过，但任何真实调用都会失败，不会消耗真实额度。
    DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
    ...overrides,
  });
}

/** 诊断用：当前测试进程继承到的、可能污染子引擎的宿主变量。 */
export function inheritedHostIdentity(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["OUROBOROS_SESSION_ID", "OUROBOROS_AGENT_ID", "OUROBOROS_DATA_HOME", "OUROBOROS_ENGINE"]) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
}
