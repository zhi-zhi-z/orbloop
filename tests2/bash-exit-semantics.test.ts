// =============================================================================
// Issue #60 — 退出码与管道语义。两个真实症状都要求端到端用例：
//   ① `grep -c xxx file` 无匹配 exit 1，被标成 success:false —— 探测型命令的
//      「否定答案」不是失败；
//   ② `node script.js | tail -3` 里 node 崩溃，崩溃栈被 tail 截走，工具仍报
//      success:true。
// 判定口径只有一处（src/tools/exit-semantics.ts）：probe 豁免与 pipefail 必须
// 对同一条「谁拥有退出码」的规则生效，否则原型命令 `grep … | head -5` 会再次误判。
// =============================================================================

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builtinTools, setBashClassifier } from "../src/tools/builtin-tools.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig, setSelectedWorkspace } from "../src/security/paths.js";
import {
  analyzeCommand,
  detectCrashSignature,
  firstProgram,
  interpretExit,
  parseExitCodeList,
} from "../src/tools/exit-semantics.js";

const bashTool = builtinTools.find((t) => (t as any).fqn === "orbloop:bash") as any;

/** 本机 node 的绝对路径：bash 子进程的 PATH 未必定有 node（同 tool-execution.test.ts 的注释）。 */
const NODE = `"${process.execPath.replace(/\\/g, "/")}"`;

const dir = mkdtempSync(join(tmpdir(), "ouro-bash-exit-"));
// 这些用例在临时目录里跑（cwd: dir），而 bash 现在有字面量路径门（#36）：相对
// 目标按工作区判定，所以把该目录选成工作区，`cat big.txt` 才算工作区内读。
// 用例本身只关心退出码语义，不该被越界判定干扰。
setSecurityPathsConfig({ workspaceRoot: dir });
setSelectedWorkspace(dir);
after(() => {
  _resetSecurityPathsConfigForTest();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

writeFileSync(join(dir, "a.txt"), "hello\nworld\n", "utf-8");
// 真崩溃：未捕获异常 → 栈 + "Node.js vX.Y.Z" 尾部，exit 1。
writeFileSync(join(dir, "crash.mjs"), 'throw new Error("boom");\n', "utf-8");
// 崩溃栈但 exit 0：模拟「栈被管道吞掉、退出码却是 0」的症状 ②。
writeFileSync(
  join(dir, "fake-crash-exit0.mjs"),
  'console.error("Error: boom\\n    at main (/proj/app.js:1:1)\\n\\nNode.js v22.0.0");\nprocess.exit(0);\n',
  "utf-8",
);
writeFileSync(join(dir, "exit1.mjs"), "process.exit(1);\n", "utf-8");
writeFileSync(join(dir, "exit3.mjs"), "process.exit(3);\n", "utf-8");
// 任何命令都「不该」因为看到这段文本就判失败：cat 一个日志不是崩溃。
writeFileSync(
  join(dir, "crash.log"),
  "Traceback (most recent call last):\n  File \"x.py\", line 1\nValueError: boom\nNode.js v22.0.0\n",
  "utf-8",
);
// 触发真实 SIGPIPE：grep 写不完，head 提前关闭管道。
writeFileSync(join(dir, "big.txt"), "needle\n".repeat(200_000), "utf-8");

setBashClassifier(null);

function run(command: string, args: Record<string, unknown> = {}) {
  return bashTool.execute({ command, cwd: dir, timeout: 30_000, ...args }, {});
}

// ---------------------------------------------------------------------------
// 口径本身：只有一处判定，probe 与 pipefail 不可能再互相打架
// ---------------------------------------------------------------------------

test("probe 口径：单段 probe、probe+过滤器是 probe；可失败程序在管道里就不是", () => {
  const plain = analyzeCommand('grep -c "xxx" a.txt');
  assert.equal(plain.isPipeline, false);
  assert.equal(plain.isProbe, true, "单段 grep 就是 probe");

  const prototype = analyzeCommand('grep "xxx" a.txt | head -5');
  assert.equal(prototype.isPipeline, true);
  assert.equal(prototype.isProbe, true, "grep + 无副作用过滤器仍是 probe（issue 的原型命令）");

  const realWork = analyzeCommand("node build.js | grep -i error");
  assert.equal(realWork.isProbe, false, "node 可能真的失败，所以 exit 1 不能豁免");
});

test("`;` / `&&` / `||` 结束语句，`|` 才是管道；只有最后一条语句的退出码可见", () => {
  const semi = analyzeCommand("grep a a.txt; echo done");
  assert.equal(semi.statementCount, 2);
  assert.equal(semi.isPipeline, false, "`;` 串起来的命令不是 pipeline");
  assert.equal(semi.segments.length, 1);
  assert.equal(semi.segments[0].trim(), "echo done", "分析的是最后一条语句");

  const and = analyzeCommand("npm run build && grep err out.txt");
  assert.equal(and.statementCount, 2);
  assert.equal(and.isPipeline, false);

  const piped = analyzeCommand("cat a.txt | head -2; grep err out.txt");
  assert.equal(piped.statementCount, 2);
  assert.equal(piped.isPipeline, false, "前面的管道不影响最后一条语句的判定");

  const redirect = analyzeCommand("node crash.mjs 2>&1 | tail -3");
  assert.equal(redirect.isPipeline, true, "2>&1 里的 & 是重定向，不是语句分隔符");
  assert.equal(redirect.headProgram, "node");
});

test("首个程序的解析：绝对值路径、裸命令、环境变量前缀、包装器", () => {
  assert.equal(firstProgram('grep -c x f'), "grep");
  assert.equal(firstProgram('"C:/Program Files/nodejs/node.exe" crash.mjs'), "node");
  assert.equal(firstProgram("NODE_ENV=test node x.js"), "node");
  assert.equal(firstProgram("sudo time grep x f"), "grep");
  assert.equal(firstProgram("[ -f a.txt ]"), "[");
});

test("退出码判定表：成功 / 否定答案 / SIGPIPE / 失败", () => {
  const probe = analyzeCommand('grep -c x a.txt');
  const probePipe = analyzeCommand("grep x a.txt | head -5");
  const work = analyzeCommand("node build.js | tail -3");
  assert.deepEqual(interpretExit(probe, 0), { kind: "ok" });
  assert.deepEqual(interpretExit(probe, 1), { kind: "probe-negative" });
  assert.deepEqual(interpretExit(probe, 2), { kind: "failure" }, "grep 2 是真错误");
  assert.deepEqual(interpretExit(probePipe, 1), { kind: "probe-negative" });
  assert.deepEqual(interpretExit(work, 1), { kind: "failure" });
  assert.deepEqual(interpretExit(work, 141), { kind: "sigpipe" });
  assert.deepEqual(interpretExit(analyzeCommand("node x.js"), 141), { kind: "failure" }, "单条命令的 141 不是 SIGPIPE 语义");
});

test("崩溃特征识别 + expectedExitCodes 解析", () => {
  assert.match(detectCrashSignature("...\nNode.js v22.13.0\n") ?? "", /Node\.js/);
  assert.match(detectCrashSignature("Traceback (most recent call last):\n") ?? "", /python/);
  assert.match(detectCrashSignature("    at foo (node:internal/modules/run_main:123:1)") ?? "", /Node\.js/);
  assert.equal(detectCrashSignature("all good\n"), null);
  assert.deepEqual(parseExitCodeList("1"), [1]);
  assert.deepEqual(parseExitCodeList([1, 2]), [1, 2]);
  assert.deepEqual(parseExitCodeList("0,2 3"), [0, 2, 3]);
  assert.deepEqual(parseExitCodeList("999 1"), [1]);
  assert.deepEqual(parseExitCodeList(undefined), []);
});

// ---------------------------------------------------------------------------
// 症状 ①：探测型命令的否定答案
// ---------------------------------------------------------------------------

test("症状 ①：grep -c 无匹配 exit 1 仍算成功，并标注为否定答案", { timeout: 30_000 }, async () => {
  const r = await run('grep -c "definitely_absent_token" a.txt');
  assert.equal(r.success, true, `exit 1 的探测命令不能判失败: ${r.error}`);
  assert.match(String(r.output), /Exit: 1/, "退出码要如实呈现");
  assert.match(String(r.output), /negative ANSWER/);
});

test("原型命令：grep … | head -5 判成功（probe 与 pipefail 同一口径）", { timeout: 30_000 }, async () => {
  const r = await run('grep "definitely_absent_token" a.txt | head -5');
  assert.equal(r.success, true, `pipefail 把 grep 的 exit 1 报成状态，但它是否定答案: ${r.error}`);
  const out = String(r.output);
  assert.match(out, /pipeline: 2 segments/);
  // 有 pipefail 时状态来自 grep（1），必须被读成否定答案；没有 pipefail 的
  // shell 上状态来自 head（0），同样不能判失败。
  if (/Exit: 1/.test(out)) assert.match(out, /negative ANSWER/);
  else assert.match(out, /Exit: 0/);
});

test("SIGPIPE：下游 head 提前关管道，整条管道仍是成功", { timeout: 30_000 }, async () => {
  const r = await run("grep needle big.txt | head -2");
  assert.equal(r.success, true, `SIGPIPE 不是失败: ${r.error}`);
  const out = String(r.output);
  if (/Exit: 141/.test(out)) assert.match(out, /SIGPIPE/);
  else assert.match(out, /Exit: 0/);
});

// ---------------------------------------------------------------------------
// 症状 ②：被管道吞掉的崩溃
// ---------------------------------------------------------------------------

test("症状 ②：node 崩溃被 tail 吞掉，仍然是失败", { timeout: 30_000 }, async () => {
  const r = await run(`${NODE} crash.mjs 2>&1 | tail -3`);
  assert.equal(r.success, false, "崩溃 + 管道不能显示成功");
  assert.match(String(r.error || ""), /Exit: [1-9]/);
});

test("崩溃栈 + exit 0 也要降级：栈被吞掉不等于没崩", { timeout: 30_000 }, async () => {
  const r = await run(`${NODE} fake-crash-exit0.mjs 2>&1 | tail -3`);
  assert.match(String(r.output), /Exit: 0/, "退出码确实是 0（被管道吞掉）");
  assert.equal(r.success, false, "有崩溃栈就不能显示成功");
  assert.match(String(r.output), /CRASH SIGNATURE/);
  assert.match(String(r.error || ""), /crash detected/);
});

test("cat 一个写着栈的日志不是崩溃（非 runtime 头部不降级）", { timeout: 30_000 }, async () => {
  const r = await run("cat crash.log | head -5");
  assert.equal(r.success, true, `读日志不应被判成命令崩溃: ${r.error}`);
  assert.match(String(r.output), /Traceback/);
});

// ---------------------------------------------------------------------------
// 边界：probe 豁免不能盖住真失败；`;` 与 `|` 的标注要对得上
// ---------------------------------------------------------------------------

test("probe 边界：管道里有可失败程序时 exit 1 就是失败", { timeout: 30_000 }, async () => {
  const piped = await run(`${NODE} exit1.mjs | grep nothing`);
  assert.equal(piped.success, false, "node 的失败不能因为管道里有 grep 被豁免");

  const middle = await run(`echo ok | ${NODE} exit1.mjs | cat`);
  assert.equal(middle.success, false, "pipefail 让中间段的失败可见");
});

test("`;` 串起来的命令按语句标注，不冒充管道", { timeout: 30_000 }, async () => {
  const r = await run('echo first; grep -c "definitely_absent_token" a.txt');
  assert.equal(r.success, true, "最后一条语句是 probe，exit 1 是否定答案");
  assert.match(String(r.output), /not a pipeline/);
  assert.match(String(r.output), /status belongs to the last statement only/);
  assert.ok(!/\[pipeline:/.test(String(r.output)), "`;` 不能被写成 pipeline");
});

test("expectedExitCodes 只做输出标注，绝不翻转 success", { timeout: 30_000 }, async () => {
  const before = await run(`${NODE} exit3.mjs`);
  assert.equal(before.success, false);
  assert.ok(!/expectedExitCodes/.test(String(before.output)));

  const annotated = await run(`${NODE} exit3.mjs`, { expectedExitCodes: "3" });
  assert.equal(annotated.success, false, "声明期望码不能把失败改成成功");
  assert.match(String(annotated.output), /expectedExitCodes declared 3/);
  assert.match(String(annotated.output), /does NOT change success/);
});
