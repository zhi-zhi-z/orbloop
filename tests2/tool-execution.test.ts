// =============================================================================
// 工具执行层：ToolExecutor 的前置筛选/记账/截断、shell-harness 的环境拼装，
// 以及 bash 工具的超时/取消/危险命令分类真正接线。
//
// 断言打真源码；所有文件落在 mkdtemp 的临时目录，不碰用户数据、不联网。
// 现有 concurrency-sandbox.test.ts 已覆盖 BashSandbox 规则本身，这里补的是
// “规则 → setBashClassifier → ouroboros:bash”这条真实接线，以及取消/超时。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { EventBus } from "../src/bus/event-bus.js";
import { BudgetTracker } from "../src/budget/tracker.js";
import { builtinTools, setBashClassifier } from "../src/tools/builtin-tools.js";
import { BashSandbox } from "../src/virtualization/bash-sandbox.js";
import {
  __resetShellHarnessCache,
  buildShellEnv,
  cmdExe,
  gitBashPath,
  gitExePath,
  gitUnixToolsPath,
} from "../src/tools/shell-harness.js";
import type { AgentContract } from "../src/types/agents.js";
import type { ToolDefinition } from "../src/types/tools.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 一条“会保持运行且不依赖第三方可执行文件”的慢命令。
 * 不用 `node -e`：本机测试进程的 PATH 可能没有 node.exe（agent 沙箱用绝对路径
 * 启动 node），而 bash 工具只继承 PATH —— 那会把“取消没生效”误报成 127。
 * Windows 的 `ping` 在 cmd.exe 与 Git Bash 下都在 System32（buildShellEnv 保证）。
 */
const slowCommand = (seconds: number): string =>
  process.platform === "win32" ? `ping -n ${seconds} 127.0.0.1` : `sleep ${seconds}`;

function tempDir(prefix = "ouro-tools-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

function ctx() {
  return {
    agentId: "test-agent",
    instanceId: "test-instance",
    emit: () => {},
    getBudget: () => ({ turnsUsed: 0, tokensUsed: 0 }),
  };
}

function toolDef(
  fqn: string,
  execute: ToolDefinition["execute"],
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    fqn,
    description: `test tool ${fqn}`,
    parameters: [],
    defaultVisibility: "all",
    dangerous: false,
    source: "builtin",
    execute,
    ...overrides,
  };
}

// ---- 1. ToolExecutor --------------------------------------------------------

test("executor: 未知工具直接拒绝，不进入任何执行", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  let ran = false;
  registry.register(toolDef("ns:known", async () => { ran = true; return { success: true, output: "" }; }));

  const r = await exec.execute("ns:missing", {}, ctx());
  assert.strictEqual(r.success, false);
  assert.match(String(r.error), /Unknown tool: ns:missing/);
  assert.strictEqual(ran, false);
});

test("executor: 缺必填参数在**执行前**拦截", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  let ran = false;
  registry.register(toolDef(
    "ns:tool",
    async () => { ran = true; return { success: true, output: "should not run" }; },
    { parameters: [{ name: "path", type: "string", required: true, description: "p" }] },
  ));

  const r = await exec.execute("ns:tool", {}, ctx());
  assert.strictEqual(r.success, false);
  assert.match(String(r.error), /Missing required parameter: path/);
  assert.strictEqual(ran, false);

  const ok = await exec.execute("ns:tool", { path: "a" }, ctx());
  assert.strictEqual(ok.success, true);
  assert.strictEqual(ran, true);
});

test("executor: 单工具调用预算在**执行前**拦截（不是执行后再报错）", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  let ran = 0;
  registry.register(toolDef("ns:tool", async () => { ran++; return { success: true, output: "ok" }; }));

  const budget = new BudgetTracker({
    maxTurns: 10, maxTokens: 1000, timeoutMs: 60_000,
    maxToolCalls: { "ns:tool": 1 }, maxFilesModified: 10,
  });
  budget.recordToolCall("ns:tool"); // 已用掉唯一额度

  const blocked = await exec.execute("ns:tool", {}, ctx(), budget);
  assert.strictEqual(blocked.success, false);
  assert.match(String(blocked.error), /Tool budget exceeded for ns:tool: 1\/1 calls/);
  assert.strictEqual(ran, 0, "预算耗尽时不该真正执行工具");
});

test("executor: 写工具在文件预算耗尽时于执行前拦截", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  let ran = 0;
  registry.register(toolDef("ns:write", async () => {
    ran++;
    return { success: true, output: "wrote", modifiedFiles: ["f2"] };
  }));

  const budget = new BudgetTracker({
    maxTurns: 10, maxTokens: 1000, timeoutMs: 60_000,
    maxToolCalls: {}, maxFilesModified: 1,
  });
  budget.recordFileModified("f1");

  const blocked = await exec.execute("ns:write", {}, ctx(), budget);
  assert.strictEqual(blocked.success, false);
  assert.match(String(blocked.error), /File modification budget exceeded: 1\/1 files/);
  assert.strictEqual(ran, 0);
});

test("executor: 成功后记账 tool call 与 modifiedFiles；输出超过 100KB 被截断", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  const big = "a".repeat(100_006);
  registry.register(toolDef("ns:tool", async () => ({
    success: true,
    output: big,
    modifiedFiles: ["src/a.ts", "src/b.ts"],
  })));

  const budget = new BudgetTracker({
    maxTurns: 10, maxTokens: 1000, timeoutMs: 60_000,
    maxToolCalls: {}, maxFilesModified: 10,
  });

  const r = await exec.execute("ns:tool", {}, ctx(), budget);
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.output.length, 100_000 + "\n... [truncated 6 bytes]".length);
  assert.ok(r.output.startsWith("a".repeat(100_000)));
  assert.ok(r.output.endsWith("[truncated 6 bytes]"));

  const status = budget.getStatus();
  assert.strictEqual(status.toolCallsByType["ns:tool"], 1);
  assert.deepStrictEqual(status.filesModified, ["src/a.ts", "src/b.ts"]);
});

test("executor: 工具抛异常被 registry 转成 success=false 的 ToolResult", async () => {
  const registry = new ToolRegistry();
  const exec = new ToolExecutor(registry, new EventBus("s"), "s");
  registry.register(toolDef("ns:tool", async () => { throw new Error("kaboom"); }));

  const r = await exec.execute("ns:tool", {}, ctx());
  assert.strictEqual(r.success, false);
  assert.match(String(r.error), /kaboom/);
});

test("registry 可见性矩阵：无 bash/写能力的 agent 在权限层就看不到危险工具", () => {
  const registry = new ToolRegistry();
  registry.register(toolDef("ouroboros:read", async () => ({ success: true, output: "" })));
  registry.register(toolDef("ouroboros:bash", async () => ({ success: true, output: "" }), { dangerous: true, defaultVisibility: "all" }));
  registry.register(toolDef("ouroboros:write", async () => ({ success: true, output: "" }), { dangerous: true, defaultVisibility: "all" }));
  registry.register(toolDef("ouroboros:coord_only", async () => ({ success: true, output: "" }), { defaultVisibility: "Coordinator" }));

  const worker: AgentContract = {
    identity: { source: "builtin", name: "worker", version: "v1", displayName: "w", description: "" },
    type: "Worker",
    capabilities: {
      canReadFiles: true, canWriteFiles: false, canExecuteBash: false,
      canDelegate: false, canModifyContext: false, providedTools: [], domainTags: [],
    },
    contextPolicy: { level: "none" },
    systemPrompt: "",
  };

  const m = registry.buildVisibilityMatrix(worker);
  assert.ok(m.visibleTools.includes("ouroboros:read"));
  assert.ok(!m.visibleTools.includes("ouroboros:bash"));
  assert.ok(!m.visibleTools.includes("ouroboros:write"));
  assert.deepStrictEqual(m.blockedTools.sort(), ["ouroboros:bash", "ouroboros:write"]);

  const capable: AgentContract = {
    ...worker,
    capabilities: { ...worker.capabilities, canExecuteBash: true, canWriteFiles: true },
  };
  const m2 = registry.buildVisibilityMatrix(capable);
  assert.ok(m2.visibleTools.includes("ouroboros:bash"));
  assert.ok(m2.visibleTools.includes("ouroboros:write"));
  assert.deepStrictEqual(m2.blockedTools, []);
});

// ---- 2. shell-harness -------------------------------------------------------

test("shell-harness: cmdExe 解析为可用路径；git 系解析结果自洽且缓存稳定", () => {
  __resetShellHarnessCache();
  try {
    const cmd = cmdExe();
    assert.strictEqual(typeof cmd, "string");
    assert.ok(cmd.length > 0);
    if (process.platform === "win32") {
      assert.match(cmd, /cmd\.exe/i);
    }

    const bash1 = gitBashPath();
    const bash2 = gitBashPath();
    assert.strictEqual(bash1, bash2, "gitBashPath 应缓存");
    if (bash1) {
      assert.ok(existsSync(bash1));
      // 实现里把 <400KB 的 WSL shim 排除掉；真 Git Bash 是几 MB。
      assert.ok(statSync(bash1).size >= 400_000, `bash 候选太小，疑似 WSL shim: ${bash1}`);
    }

    const unixTools = gitUnixToolsPath();
    if (unixTools) {
      assert.ok(
        existsSync(join(unixTools, "grep.exe")) || existsSync(join(unixTools, "grep")),
        `gitUnixToolsPath 必须真的带 grep: ${unixTools}`,
      );
    }

    const gitExe = gitExePath();
    if (gitExe) assert.ok(existsSync(gitExe));

    __resetShellHarnessCache();
    assert.strictEqual(gitBashPath(), bash1, "重置缓存后重新扫描应得到同一结果");
  } finally {
    __resetShellHarnessCache();
  }
});

test("shell-harness: buildShellEnv 不修改入参、去重、保证 System32/Windows 与 .CMD", () => {
  __resetShellHarnessCache();
  const base: NodeJS.ProcessEnv = {
    PATH: "C:\\custom;c:\\windows\\system32",
    PATHEXT: ".EXE",
    FOO: "bar",
  };
  const beforePath = base.PATH;
  const env = buildShellEnv(base);

  assert.strictEqual(base.PATH, beforePath, "入参 PATH 不能被就地改写");
  assert.strictEqual(base.PATHEXT, ".EXE");
  assert.strictEqual(env.FOO, "bar");

  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const norm = (p: string): string => p.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "").toLowerCase();
    const entries = String(env.PATH).split(";").filter((p) => p.trim() !== "");
    const norms = entries.map(norm);

    assert.ok(norms.includes(norm(join(sysRoot, "System32"))), "System32 必须在 PATH");
    assert.ok(norms.includes(norm(sysRoot)), "Windows 根目录必须在 PATH");
    assert.ok(norms.includes("c:\\custom"), "原有 PATH 条目不能被丢掉");
    assert.strictEqual(norms.filter((p) => p === norm(join(sysRoot, "System32"))).length, 1, "System32 不能重复");

    assert.ok(String(env.PATHEXT).startsWith(".COM;.EXE;.BAT;.CMD;"), `PATHEXT 要补 .CMD，实际 ${env.PATHEXT}`);

    // 幂等：把结果再喂回去，不应继续膨胀
    const again = buildShellEnv(env);
    const againEntries = String(again.PATH).split(";").filter((p) => p.trim() !== "").map(norm);
    assert.deepStrictEqual(againEntries, norms);

    // 空 PATHEXT → 标准默认集
    const noExt = buildShellEnv({ PATH: "", PATHEXT: "" });
    assert.match(String(noExt.PATHEXT), /\.CMD/);
  } else {
    assert.deepStrictEqual(env, base);
  }
});

test("shell-harness: PATHEXT 已有 .CMD 时不重复前置，大小写不敏感去重", () => {
  __resetShellHarnessCache();
  if (process.platform !== "win32") return; // Windows-only 语义
  const env = buildShellEnv({ PATH: "C:\\custom;C:\\CUSTOM", PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS" });
  const entries = String(env.PATH).split(";").filter((p) => p.trim() !== "");
  const customs = entries.filter((p) => p.trim().toLowerCase() === "c:\\custom");
  assert.strictEqual(customs.length, 1, "大小写不同的同一目录只能留一个");
  assert.strictEqual(env.PATHEXT, ".COM;.EXE;.BAT;.CMD;.VBS", "已含 .CMD 的 PATHEXT 不应被改写");
});

// ---- 3. bash 工具：危险分类接线 / 取消 / 超时 --------------------------------

const bashTool = builtinTools.find((t) => (t as any).fqn === "ouroboros:bash") as any;

test("bash 接线：BashSandbox（含 config 自定义规则）经 setBashClassifier 真正拦住命令", async () => {
  const dir = tempDir();
  const sandbox = new BashSandbox(dir, [{ pattern: /ouro-sentinel/, reason: "config rule: sentinel" }]);
  setBashClassifier((cmd) => sandbox.classifyCommand(cmd));
  try {
    const blocked = await bashTool.execute({ command: "echo ouro-sentinel", cwd: dir, timeout: 5000 }, {});
    assert.strictEqual(blocked.success, false);
    assert.match(String(blocked.error), /BLOCKED by sandbox: config rule: sentinel/);

    // 摘掉分类器后同一条命令必须能跑 —— 证明拦住它的是接线，不是命令本身
    setBashClassifier(null);
    const allowed = await bashTool.execute({ command: "echo ouro-sentinel", cwd: dir, timeout: 5000 }, {});
    assert.strictEqual(allowed.success, true, String(allowed.error));
    assert.match(String(allowed.output), /ouro-sentinel/);
  } finally {
    setBashClassifier(null);
    cleanup(dir);
  }
});

test("bash 取消：ctx.onAbort 触发后子进程被真正杀掉，结果标记 INTERRUPTED", { timeout: 20_000 }, async () => {
  const dir = tempDir();
  setBashClassifier(null);
  let abort: (() => void) | null = null;
  const started = Date.now();
  try {
    const pending = bashTool.execute(
      { command: slowCommand(30), cwd: dir, timeout: 60_000 },
      { onAbort: (cb: () => void) => { abort = cb; } },
    );
    await sleep(700);
    assert.ok(abort, "ctx.onAbort 必须在命令启动时注册回调");
    (abort as unknown as () => void)();

    const r = await pending;
    assert.strictEqual(r.success, false);
    assert.match(String(r.output), /INTERRUPTED by user/);
    assert.ok(Date.now() - started < 15_000, "取消应在远小于 30s 的 sleep 时长内生效");
  } finally {
    cleanup(dir);
  }
});

// 回归：`timeout` 参数曾经只赋值给 requestedTimeout、从未挂到 timer 上。
// 现在它是硬截止时间（60s idle / 30s stall 仍作为兜底保留）。
//
// 断言口径：这里证明的是「300ms 硬截止先于命令自然完成把进程杀掉了」，而不是
// 「从 execute 到 close 的墙钟耗时 < N ms」。Windows 上杀进程树必须走
// `taskkill /F /T`，实测稳定要 ~1s（与 timeout 是否接线无关），把它算进
// 延迟断言会随机器负载抖动。所以：
//   • 命令选自然耗时 ~9s 的（ping -n 10 / sleep 9），远大于 taskkill 收尾；
//   • success=false + [TIMEOUT ⇒ 不是自然跑完；而 idle=60s / stall=30s 都长于
//     9s，能在 9s 内结束它的只可能是 300ms 硬截止；
//   • 总耗时再兜一道 < 7s，防止硬截止被误配成 60s 之类的回归。
test(
  "bash 超时：文档承诺的 timeout 参数到期应终止命令并标记 TIMEOUT",
  { timeout: 20_000 },
  async () => {
    const dir = tempDir();
    setBashClassifier(null);
    const started = Date.now();
    try {
      const r = await bashTool.execute(
        // Windows: ping -n 10 ≈ 9s；POSIX: sleep 9
        { command: process.platform === "win32" ? "ping -n 10 127.0.0.1" : "sleep 9", cwd: dir, timeout: 300 },
        {},
      );
      const elapsed = Date.now() - started;
      assert.strictEqual(r.success, false, "超过 timeout 的命令不能算成功");
      assert.match(String(r.output), /\[TIMEOUT/);
      assert.ok(elapsed < 7000, `timeout=300ms 的命令应在自然完成（~9s）前被终止，实际 ${elapsed}ms`);
    } finally {
      cleanup(dir);
    }
  },
);

test("bash 正常路径仍然可用（临时 cwd + 本机 shell）", { timeout: 20_000 }, async () => {
  const dir = tempDir();
  setBashClassifier(null);
  try {
    writeFileSync(join(dir, "hello.txt"), "hi", "utf-8");
    const r = await bashTool.execute({ command: "echo plain-ok", cwd: dir, timeout: 5000 }, {});
    assert.strictEqual(r.success, true, String(r.error));
    assert.match(String(r.output), /plain-ok/);
    assert.match(String(r.output), /Exit: 0/);
  } finally {
    cleanup(dir);
  }
});
