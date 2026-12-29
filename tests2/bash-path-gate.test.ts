// =============================================================================
// Issue #36 — bash 的路径门。
//
// 症状：read/write/edit 都过 guardRead/guardWrite，只有 bash 不过，所以
// `cat ~/.ssh/id_rsa`、`echo x > .env`、`echo x > .git/config` 只被"危险命令
// 模式"筛过一遍，从没被当成路径判过。
//
// 两条设计原则在本文件里逐条钉住：
//   ① bash 只调纯判定（judgeWritePath/judgeReadPath/judgeDeletePath），不调会
//      弹窗的 guardWrite —— ctx.onWriteOutsideWorkspace 一次都不许被 bash 调到，
//      否则用户会先被问"越界能不能写"、紧接着又被拒，分不清谁在问什么。
//   ② 正常命令静默，不输出"已检查 N 个目标"；只有静态看不见的成分（node -e、
//      sed -i、find -delete、$(...)、变量、通配符、xargs）才输出一行缺口告警。
// =============================================================================

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builtinTools, configureBashRuntime, guardWrite, setBashClassifier } from "../src/tools/builtin-tools.js";
import {
  analyzeBashPaths,
  formatBashPathGap,
  judgeBashCommand,
  judgeBashPaths,
} from "../src/tools/bash-path-gate.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig, setSelectedWorkspace } from "../src/security/paths.js";

const bashTool = builtinTools.find((t) => (t as any).fqn === "orbloop:bash") as any;
/** 本机 node 的绝对路径：bash 子进程的 PATH 未必定有 node（同 bash-exit-semantics.test.ts）。 */
const NODE = `"${process.execPath.replace(/\\/g, "/")}"`;

const ws = mkdtempSync(join(tmpdir(), "ouro-pathgate-ws-"));
const outsideDir = mkdtempSync(join(tmpdir(), "ouro-pathgate-out-"));
const outsideFile = join(outsideDir, "outside.txt");

setSecurityPathsConfig({ workspaceRoot: ws });
setSelectedWorkspace(ws);
configureBashRuntime({ enabled: true, timeoutMs: 20_000 });
setBashClassifier(() => ({ class: "safe" }));

after(() => {
  setBashClassifier(null);
  configureBashRuntime({ enabled: true, timeoutMs: 120_000 });
  _resetSecurityPathsConfigForTest();
  for (const d of [ws, outsideDir]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
});

function run(command: string, ctx: Record<string, unknown> = {}) {
  return bashTool.execute({ command, cwd: ws, timeout: 20_000 }, ctx);
}

// ---------------------------------------------------------------------------
// 静态分析：命令里写明的目标
// ---------------------------------------------------------------------------

test("字面量目标：重定向/写类/读类都解析成绝对路径", () => {
  const w = analyzeBashPaths("echo hi > out.txt", ws);
  assert.deepEqual(w.targets.map((t) => [t.kind, t.path]), [["write", join(ws, "out.txt")]]);
  assert.deepEqual(w.gaps, [], "纯字面量命令不许有缺口告警");

  const append = analyzeBashPaths("echo hi >> logs/app.log 2> err.log", ws);
  assert.deepEqual(append.targets.map((t) => t.path).sort(), [join(ws, "err.log"), join(ws, "logs", "app.log")].sort());

  const dels = analyzeBashPaths("rm -rf build tmp && mkdir out", ws);
  assert.deepEqual(
    dels.targets.filter((t) => t.kind === "delete").map((t) => t.path).sort(),
    [join(ws, "build"), join(ws, "tmp")].sort(),
  );
  assert.deepEqual(dels.targets.filter((t) => t.kind === "write").map((t) => t.path), [join(ws, "out")]);

  const copy = analyzeBashPaths("cp a.txt b.txt", ws);
  assert.deepEqual(copy.targets.map((t) => [t.kind, t.path]), [
    ["read", join(ws, "a.txt")],
    ["write", join(ws, "b.txt")],
  ]);
});

test("引号里的 `>` 不是写：git commit -m \"a > b\" 一个字都不动", () => {
  const a = analyzeBashPaths('git commit -m "a > b"', ws);
  assert.deepEqual(a.targets, [], "引号里的 > 不能当重定向");
  assert.deepEqual(a.gaps, []);

  const b = analyzeBashPaths('echo "a > b" > ok.txt', ws);
  assert.deepEqual(b.targets.map((t) => [t.kind, t.path]), [["write", join(ws, "ok.txt")]]);
});

test("设备名白名单：/dev/null、2>&1、nul 都不打扰", () => {
  for (const cmd of ["echo x > /dev/null", "echo x > /dev/null 2>&1", "echo x >&2", "echo x 2>nul"]) {
    const a = analyzeBashPaths(cmd, ws);
    assert.deepEqual(a.targets, [], cmd);
    assert.deepEqual(a.gaps, [], cmd);
  }
});

test("裸词不是路径：grep foo bar.txt 只看 bar.txt", () => {
  const a = analyzeBashPaths("grep -n foo bar.txt", ws);
  assert.deepEqual(a.targets.map((t) => [t.kind, t.path]), [["read", join(ws, "bar.txt")]]);
  // 但 .env 这种带点的仍要进 secret 检查
  const env = analyzeBashPaths("cat .env", ws);
  assert.deepEqual(env.targets.map((t) => t.path), [join(ws, ".env")]);
});

// ---------------------------------------------------------------------------
// 原则 ②：只有静态看不见的成分才输出缺口告警
// ---------------------------------------------------------------------------

test("缺口：node -e / bash -c / sed -i / find -delete / xargs / $( ) / 通配符 各报一条", () => {
  const cases: Array<[string, RegExp]> = [
    [`${NODE} -e "require('fs').writeFileSync('x','y')"`, /node.*-e/],
    ['bash -c "cat /etc/hosts"', /bash -c/],
    ["sed -i 's/a/b/' note.txt", /sed -i/],
    ['find . -name "*.tmp" -delete', /find -delete/],
    ["echo a | xargs rm", /xargs/],
    ["cat $(ls)", /\$\(\.\.\.\)/],
    ["cat file*.txt", /通配符/],
    ['cat "$DIR/x.txt"', /变量展开/],
  ];
  for (const [cmd, re] of cases) {
    const a = analyzeBashPaths(cmd, ws);
    assert.equal(a.gaps.length, 1, `应恰好一条缺口：${cmd} → ${JSON.stringify(a.gaps)}`);
    assert.match(a.gaps[0], re, cmd);
  }
  assert.match(formatBashPathGap(["某个动态成分"]), /动态部分未做路径检查/);
});

test("缺口不误报：纯静态命令、单引号里的元字符都不告警", () => {
  for (const cmd of ["echo hi > out.txt", "cp a.txt b.txt", "mkdir -p src/lib", "grep -n todo src/app.ts"]) {
    assert.deepEqual(analyzeBashPaths(cmd, ws).gaps, [], cmd);
  }
  // 单引号里的 * 是字面量星号，不是通配符
  assert.deepEqual(analyzeBashPaths("grep '*' note.txt", ws).gaps, []);
});

// ---------------------------------------------------------------------------
// 拒绝：.git / .orbloop / .env、secret、越界
// ---------------------------------------------------------------------------

test("重定向写 .git / .orbloop / .env 一律拒绝", async () => {
  for (const cmd of ["echo x > .env", "echo x > .git/config", "echo x > .orbloop/state.json", "echo A=1 >> .env.local"]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒`);
    assert.match(String(r.error || ""), /Blocked:|DENIED:/, `${cmd} → ${r.error}`);
  }
});

test("rm 删 .git 被拒；读 secret 文件被拒", async () => {
  const del = await run("rm -rf .git");
  assert.equal(del.success, false);
  assert.match(String(del.error || ""), /protected workspace metadata \(\.git\)/);
  assert.match(String(del.error || ""), /出口：/, "拒绝要给出替代做法，不能只丢一句拒绝");

  writeFileSync(join(ws, ".env"), "TOKEN=abc\n", "utf-8");
  const read = await run("cat .env");
  assert.equal(read.success, false, "cat .env 必须走 secret 检查");
  assert.match(String(read.error || ""), /secret-like file/);
});

test("工作区内的递归删除放行：rm -rf node_modules / find . -delete", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n", "utf-8");
  const rm = await run("rm -rf node_modules");
  assert.equal(rm.success, true, `工作区内递归删除不该被拒：${rm.error || ""}`);
  assert.equal(existsSync(join(ws, "node_modules")), false);

  writeFileSync(join(ws, "stale.tmp"), "x\n", "utf-8");
  // 起始目录是工作区根（"."）也要放行：门只管受保护段，不管递归深度。
  const find = await run('find . -maxdepth 1 -name "*.tmp" -delete');
  assert.equal(find.success, true, `find . -delete 不该被拒：${find.error || ""}`);
  assert.equal(existsSync(join(ws, "stale.tmp")), false);
  assert.match(find.output, /find -delete/, "匹配集仍然是缺口");
});

test("含受保护段的递归删除仍拒（并用出口说明替代做法）", async () => {
  mkdirSync(join(ws, ".orbloop"), { recursive: true });
  for (const cmd of ["rm -rf .orbloop", "rm -rf src/.git", "find .git -delete", "rm -rf .env"]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒`);
    assert.match(String(r.error || ""), /protected workspace metadata/, `${cmd} → ${r.error}`);
    assert.match(String(r.error || ""), /出口：/, `${cmd} 的拒绝要给出口`);
  }
});

test(".env 的拒绝信息给出替代做法：手动创建 / 环境变量，且不谎称 write/edit 能写", async () => {
  const r = await run("echo A=1 > .env");
  assert.equal(r.success, false);
  const err = String(r.error || "");
  assert.match(err, /protected workspace metadata \(\.env\)/);
  assert.match(err, /手工创建/);
  assert.match(err, /环境变量|密钥存储/);
  assert.match(err, /write\/edit 工具同样不会写它/, "不能建议一个同样会被拒的出口");
});

test("越界写/读被拒，且不再弹第二个窗（ctx.onWriteOutsideWorkspace 一次都不调）", async () => {
  let prompts = 0;
  const ctx = { onWriteOutsideWorkspace: async () => { prompts++; return true; } };

  const wr = await run(`echo x > "${outsideFile.replace(/\\/g, "/")}"`, ctx);
  assert.equal(wr.success, false, "工作区外写必须拒绝");
  assert.match(String(wr.error || ""), /bash path gate/);
  assert.match(String(wr.error || ""), /不构成越界/);
  assert.equal(prompts, 0, "bash 不许复用 guardWrite 的弹窗");
  assert.equal(existsSync(outsideFile), false);

  const rd = await run("cat ~/.ssh/id_rsa", ctx);
  assert.equal(rd.success, false, "读工作区外文件必须拒绝");
  assert.match(String(rd.error || ""), /bash path gate/);
  assert.equal(prompts, 0, "读也不许借道写授权弹窗");
});

test("纯判定与带弹窗的 guardWrite 分工没变：后者仍然只问一次", async () => {
  let prompts = 0;
  const gate = await guardWrite(outsideFile, { onWriteOutsideWorkspace: async () => { prompts++; return true; } });
  assert.equal(gate, null, "文件工具拿到授权后应放行");
  assert.equal(prompts, 1, "文件工具的授权通道保留，且只问一次");
});

// ---------------------------------------------------------------------------
// 端到端：正常命令静默、被拒命令不落盘、缺口行在输出里
// ---------------------------------------------------------------------------

test("正常命令静默：输出里没有路径门字样", async () => {
  const r = await run("echo hello");
  assert.equal(r.success, true, String(r.error || ""));
  assert.match(r.output, /hello/);
  assert.doesNotMatch(r.output, /bash path gate/);
  assert.doesNotMatch(r.output, /checked/);
});

test("sed -i：工作区内文件照常改写，输出带一条缺口告警", async () => {
  writeFileSync(join(ws, "note.txt"), "hello\n", "utf-8");
  const r = await run("sed -i 's/hello/bye/' note.txt");
  assert.equal(r.success, true, String(r.error || ""));
  assert.equal(readFileSync(join(ws, "note.txt"), "utf-8").trim(), "bye");
  assert.match(r.output, /bash path gate: 本条命令的动态部分未做路径检查/);
  assert.match(r.output, /sed -i/);
});

test("node -e：内联写文件不执行（它是缺口，但命令本身允许跑）", async () => {
  const r = await run(`${NODE} -e "console.log('inline-ok')"`);
  assert.equal(r.success, true, String(r.error || ""));
  assert.match(r.output, /inline-ok/);
  assert.match(r.output, /内联代码/);
});

test("find -delete：工作区内按条件删除生效，输出带缺口告警", async () => {
  // 子目录与工作区根都放行（见"工作区内的递归删除放行"用例）：门只拒受保护段。
  mkdirSync(join(ws, "build"), { recursive: true });
  writeFileSync(join(ws, "build", "junk.tmp"), "x\n", "utf-8");
  const r = await run('find build -name "*.tmp" -delete');
  assert.equal(r.success, true, String(r.error || ""));
  assert.equal(existsSync(join(ws, "build", "junk.tmp")), false);
  assert.match(r.output, /find -delete/);
});

test("/dev/null 不打扰：重定向到设备名既不拒绝也不告警", async () => {
  const r = await run("echo probe > /dev/null");
  assert.equal(r.success, true, String(r.error || ""));
  assert.doesNotMatch(r.output, /bash path gate/);
});

test("拒绝时也带缺口行：门没覆盖到的部分不会被说成全查完了", async () => {
  const verdict = judgeBashCommand(`node -e "1" && echo x > "${outsideFile.replace(/\\/g, "/")}"`, ws);
  assert.ok(verdict.deny, "越界写仍要拒");
  assert.ok(verdict.gaps.some((g) => /内联代码/.test(g)), JSON.stringify(verdict.gaps));
  const only = judgeBashPaths(analyzeBashPaths("mkdir -p src/lib", ws));
  assert.equal(only.deny, undefined);
  assert.deepEqual(only.gaps, []);
});
