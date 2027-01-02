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
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

import { builtinTools, configureBashRuntime, guardWrite, setBashClassifier } from "../src/tools/builtin-tools.js";
import { analyzeCommandActions, commandWriteIntent } from "../src/security/command-actions.js";
import {
  analyzeBashPaths,
  formatBashPathGap,
  judgeBashCommand,
  judgeBashPaths,
} from "../src/tools/bash-path-gate.js";
import {
  _resetSecurityPathsConfigForTest,
  deleteVerdict,
  judgeBashDeletePath,
  setSecurityPathsConfig,
  setSelectedWorkspace,
} from "../src/security/paths.js";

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

test("工作区根与 node_modules 的删除被拒，且给出可执行出口（不再是 bash 单方面的宽松）", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n", "utf-8");
  const nm = await run("rm -rf node_modules");
  assert.equal(nm.success, false, "node_modules 的递归删除必须拒绝：bash 不许比 rm 工具宽松");
  const nmErr = String(nm.error || "");
  assert.match(nmErr, /受保护删除目标（node_modules）/);
  assert.match(nmErr, /出口：/, "拒绝必须给出出口，不能只说不行");
  assert.match(nmErr, /rm 工具/, "出口要点名能单独确认的工具");
  assert.match(nmErr, /不构成删除授权/);
  assert.equal(existsSync(join(ws, "node_modules", "pkg", "index.js")), true, "被拒的命令不许落盘任何一个字节");

  const root = await run("rm -rf .");
  assert.equal(root.success, false, "工作区根不能整体删除");
  assert.match(String(root.error || ""), /工作区根/);
  assert.match(String(root.error || ""), /出口：/);
  assert.match(String(root.error || ""), /删里面的具体内容/, "要清空就给「删内容」这个出口");

  // 这条门管的是受保护目标，不是日常清理：普通子目录照旧。
  mkdirSync(join(ws, "dist"), { recursive: true });
  writeFileSync(join(ws, "dist", "bundle.js"), "x\n", "utf-8");
  const dist = await run("rm -rf dist");
  assert.equal(dist.success, true, `子目录仍应可清理：${dist.error || ""}`);
  assert.equal(existsSync(join(ws, "dist")), false);
});

test("find 的起始目录也走同一份清单：不带模式的 `find . -delete` 按工作区根拒绝，子目录另判", async () => {
  writeFileSync(join(ws, "stale.tmp"), "x\n", "utf-8");
  const atRoot = await run("find . -maxdepth 1 -delete");
  assert.equal(atRoot.success, false, "没有 -name/-iname 时起始目录就是操作数（根 → 拒绝）");
  assert.match(String(atRoot.error || ""), /工作区根/);
  assert.equal(existsSync(join(ws, "stale.tmp")), true, "被拒时一个文件都不许删");
  const verdict = judgeBashCommand("find . -maxdepth 1 -delete", ws);
  assert.ok(verdict.gaps.some((g) => /find -delete/.test(g)), "拒绝也不谎称匹配集看全了");
  // 口径 C：子目录 + `*.tmp` 不再静默放行 —— 通配符能命中 `.env.tmp`（find 匹配点文件）
  const sub = judgeBashCommand('find build -name "*.tmp" -delete', ws);
  assert.ok(sub.deny, "子目录起始的 `*.tmp` 也要单独确认");
  assert.match(sub.deny!, /\.env\./, String(sub.deny));
});

test("两个入口同一份清单：bash 与 rm 工具对同一目标结论一致", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  const rmTool = builtinTools.find((t) => (t as any).fqn === "orbloop:rm") as any;
  const cases: Array<[string, "deny" | "needs-approval"]> = [
    [join(ws, "node_modules"), "needs-approval"],
    [join(ws, "node_modules", "pkg"), "needs-approval"],
    [ws, "deny"], // 工作区根是硬拒：批了也删不掉（rm 还要走 guardWrite）
    [join(ws, ".git"), "deny"],
    [join(ws, ".env"), "deny"],
    [join(homedir(), ".ssh", "id_rsa"), "deny"],
  ];
  for (const [target, expected] of cases) {
    assert.equal(deleteVerdict(target).kind, expected, `deleteVerdict(${target})`);
    assert.equal(judgeBashDeletePath(target).kind, expected, `bash(${target})`);
    const r = await rmTool.execute({ path: target, recursive: true }, {});
    assert.equal(r.success, false, `没有审批通道时 rm 工具必须同样拒绝：${target}`);
  }
});

test("确需清理走单独审批：rm 工具拿到确认才删，bash 侧没有这条通道", async () => {
  const rmTool = builtinTools.find((t) => (t as any).fqn === "orbloop:rm") as any;
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  const asked: string[] = [];
  const approve = { onProtectedDelete: async (p: string) => { asked.push(p); return true; } };
  const ok = await rmTool.execute({ path: join(ws, "node_modules"), recursive: true }, approve);
  assert.equal(ok.success, true, String(ok.error || ""));
  assert.deepEqual(asked, [join(ws, "node_modules")], "问的就是要删的那个路径，不含别的");
  assert.equal(existsSync(join(ws, "node_modules")), false);

  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  const denied = await rmTool.execute({ path: join(ws, "node_modules"), recursive: true }, { onProtectedDelete: async () => false });
  assert.equal(denied.success, false, "用户不确认就不删");
  assert.match(String(denied.error || ""), /出口：/, "拒绝也要给出口");
  assert.equal(existsSync(join(ws, "node_modules")), true);

  let bashPrompts = 0;
  const bashR = await run("rm -rf node_modules", { onProtectedDelete: async () => { bashPrompts++; return true; } });
  assert.equal(bashR.success, false, "bash 不许借 rm 工具的审批通道放行");
  assert.equal(bashPrompts, 0, "被拒的 bash 命令不弹第二个窗");
  assert.equal(existsSync(join(ws, "node_modules")), true);

  // 工作区根是硬拒，不是「确认后可以删」：批了也删不掉（approval 不构成
  // 绕过 guardWrite 的授权，Windows 上删 cwd 也会因句柄失败）。
  const rootAsked: string[] = [];
  const rootR = await rmTool.execute({ path: ws, recursive: true }, { onProtectedDelete: async (p: string) => { rootAsked.push(p); return true; } });
  assert.equal(rootR.success, false, "工作区根不能被删，确认也不问");
  assert.match(String(rootR.error || ""), /工作区根/);
  assert.deepEqual(rootAsked, [], "硬拒目标不弹确认（问了也没用）");
  assert.equal(existsSync(ws), true);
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

test("find -delete：子目录起始的普通清理仍生效，输出带缺口告警", async () => {
  // 起始目录是子目录 + 模式碰不到 `.env.`（`report-*`）→ 照旧执行。
  mkdirSync(join(ws, "build"), { recursive: true });
  writeFileSync(join(ws, "build", "report-1.txt"), "x\n", "utf-8");
  const r = await run('find build -name "report-*" -delete');
  assert.equal(r.success, true, String(r.error || ""));
  assert.equal(existsSync(join(ws, "build", "report-1.txt")), false);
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

// ---------------------------------------------------------------------------
// Issue #112 — 删除门补口：通配符前缀 / Windows 动词 / 内层字符串 / git clean
//
// 口径（用户拍板）：bash 侧不新增确认通道 —— 命令行里字面写明的目标要么放行、
// 要么 deny + 出口；静态判不了的动态成分（变量/xargs/脚本）只出告警行，不拒绝，
// 也不声称覆盖。通配符按静态前缀判 —— 根下收窄型（`*.log`）放行，放开型（`*`）
// 与受保护前缀阻断。
// ---------------------------------------------------------------------------

test("#112 通配符前缀：受保护前缀与 `*` 阻断，dist/* 与 *.log 放行", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n", "utf-8");
  const nm = await run("rm -rf node_modules/*");
  assert.equal(nm.success, false, "node_modules/* 不能绕过 node_modules 的受保护判定");
  assert.match(String(nm.error || ""), /受保护删除目标（node_modules）/);
  assert.equal(existsSync(join(ws, "node_modules", "pkg", "index.js")), true, "被拒时一个字节都不许删");

  const all = await run("rm -rf *");
  assert.equal(all.success, false, "根下 rm -rf * 等价于清空工作区根，必须阻断");
  assert.match(String(all.error || ""), /工作区根/);

  const env = await run("rm -rf .env*");
  assert.equal(env.success, false, ".env* 按它可能匹配的 .env 判");
  assert.match(String(env.error || ""), /protected workspace metadata \(\.env\)/);

  // 不误伤：收窄型通配符照旧执行
  mkdirSync(join(ws, "dist"), { recursive: true });
  writeFileSync(join(ws, "dist", "bundle.js"), "x\n", "utf-8");
  const dist = await run("rm -rf dist/*");
  assert.equal(dist.success, true, `dist/* 必须放行：${dist.error || ""}`);
  assert.equal(existsSync(join(ws, "dist", "bundle.js")), false);

  writeFileSync(join(ws, "old.log"), "x\n", "utf-8");
  const log = await run("rm -f *.log");
  assert.equal(log.success, true, `根下 rm -f *.log 必须放行：${log.error || ""}`);
  assert.equal(existsSync(join(ws, "old.log")), false);
  // 放行不等于宣称覆盖：通配符的 gap 行仍然在
  assert.ok(analyzeBashPaths("rm -f *.log", ws).gaps.some((g) => /通配符/.test(g)), "收窄型通配符也要留 gap");
});

test("#112 通配符不是只看最后一段：`*/`、前导/尾随 `*`、字符类都不能靠「匹配到一些文件」放行", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n", "utf-8");
  // 这些 token 的最后一个路径段都不是「收窄到普通文件」，且都能落到受保护目标上
  const cases = [
    "rm -rf */",
    "rm -rf *node_modules*",
    "rm -rf *modules",
    "rm -rf *node_modules",
    "rm -rf [a-z]*",
    "rm -rf */*.log",
    "git clean -fdx '*modules'",
  ];
  for (const cmd of cases) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒（不能按「匹配出来的是普通文件」放行）`);
    assert.equal(existsSync(join(ws, "node_modules", "pkg", "index.js")), true, `${cmd} 被拒时不许落盘`);
  }
  // 受保护名不在最后一段也算：`packages/*/node_modules`
  const nested = await run("rm -rf packages/*/node_modules");
  assert.equal(nested.success, false, "通配符段之后的 node_modules 同样是受保护目标");
  // 子目录里的目录级通配符仍是日常清理
  const sub = judgeBashCommand("rm -rf dist/*/", ws);
  assert.equal(sub.deny, undefined, "dist/*/ 这类子目录下的目录级通配符照旧放行");
});

test("#112 大括号展开与 extglob：bash 展开成几个词，门就判几个目标", () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  // bash 先把 {…} 展开成多个词再交给 rm，所以每个词都是一个真删除目标。
  const protectedCases: Array<[string, RegExp]> = [
    ["rm -rf {node_modules,dist}", /受保护删除目标（node_modules）/],
    ["rm -rf {.git,node_modules}", /protected workspace metadata \(\.git\)/],
    ["rm -rf .git{,.bak}", /protected workspace metadata \(\.git\)/],
    ["rm -rf {.,}git", /protected workspace metadata \(\.git\)/],
    ["rm -rf node_modules{,}", /受保护删除目标（node_modules）/],
  ];
  for (const [cmd, expected] of protectedCases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 不能当字面量静默放行`);
    assert.match(v.deny, expected, `${cmd} → ${v.deny}`);
  }
  // 展开出来的都是普通子目录时照旧放行
  assert.equal(judgeBashCommand("rm -rf {dist,build}", ws).deny, undefined, "受保护名之外的展开目标不该被拦");
  // 静态门展开不了的（序列、extglob）：不许当成字面量，至少要报「未验证」
  for (const cmd of ["rm -rf {1..3}", "rm -rf @(node_modules)", "rm -rf !(dist)"]) {
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, `${cmd} 静态门看不到目标，不能装作判过`);
    assert.ok(v.deleteGate, `${cmd} 必须出 [delete-gate] 未验证提示`);
  }
});

test("#112 shred 与 rm 走同一份抽取（gate 不再留第二份删除清单）", async () => {
  const r = await run("shred .env");
  assert.equal(r.success, false, "shred 也是删除：受保护文件同样不许");
  assert.match(String(r.error || ""), /protected workspace metadata \(\.env\)/);
  assert.equal(judgeBashCommand("shred -n 3 note.tmp", ws).deny, undefined, "普通文件照旧");
});

test("#112 Windows 动词无条件判：rd /s、del /s、erase /s、Remove-Item -Recurse 同一结论", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  const cases = [
    "cmd /c rd /s /q node_modules",
    "cmd /c del /s /q node_modules",
    "erase /s /q node_modules",
    "rd /s /q node_modules",
    'powershell -Command "Remove-Item -Recurse -Force .\\node_modules"',
  ];
  for (const cmd of cases) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒（判法不按平台开关）`);
    assert.match(String(r.error || ""), /受保护删除目标（node_modules）/, `${cmd} → ${r.error}`);
    assert.equal(existsSync(join(ws, "node_modules", "pkg")), true, `${cmd} 被拒时不许落盘`);
  }
  assert.equal(judgeBashCommand("del /s /q dist", ws).deny, undefined, "工作区内普通目录照旧放行");
});

test("#112 内层字符串：bash -c / sh -c 里的删除目标同样进删除门", async () => {
  const r = await run("bash -c 'rm -rf node_modules'");
  assert.equal(r.success, false, "内层 rm -rf node_modules 不能被当成一行缺口放过去");
  assert.match(String(r.error || ""), /受保护删除目标（node_modules）/);
  const sh = await run('sh -c "rm -rf node_modules"');
  assert.equal(sh.success, false);
  assert.equal(existsSync(join(ws, "node_modules")), true, "内层命令一个字都没跑");

  const ok = await run("bash -c 'echo inner-ok'");
  assert.equal(ok.success, true, String(ok.error || ""));
  assert.match(ok.output, /inner-ok/);
});

test("#112 git clean：-f 无 pathspec 按实际 cwd 判，-n 与 pathspec 分别处理", async () => {
  const atRoot = await run("git clean -fdx");
  assert.equal(atRoot.success, false, "根上 git clean -fdx 等于清掉全部未跟踪文件");
  assert.match(String(atRoot.error || ""), /工作区根/);
  // 出口必须是这条命令能抄的替代：git clean 没有子路径可收窄，
  // 「先删子目录/文件」对它不成立（#112 评审）。
  assert.match(String(atRoot.error || ""), /git clean -fdxn/, `出口要点名 dry run：${atRoot.error}`);
  assert.match(String(atRoot.error || ""), /git clean -fdx <path>/);
  assert.doesNotMatch(String(atRoot.error || ""), /删里面的具体内容/, "不能给 git clean 一句它做不到的出口");
  assert.equal(judgeBashCommand("git clean -nd", ws).deny, undefined, "-n 是 dry-run，不算删除");
  assert.ok(judgeBashCommand("git clean -fd node_modules", ws).deny, "带 pathspec 时按 pathspec 判");
  assert.ok(judgeBashCommand("git -C ../external-repo clean -f", ws).deny, "-C 指的目录才是 clean 的目标");
});

test("#112 目标不可静态确定时，[delete-gate] 提示钉在输出第一行", async () => {
  const r = await run('rm -rf "$NO_SUCH_DIR"');
  const lines = String(r.output || "").split("\n");
  assert.match(lines[0], /^\[delete-gate: 本次删除未被验证/, `第一行必须是删除门的未验证提示，实际：${JSON.stringify(lines[0])}`);
  // 已验证的删除不出现这一行（提示只在「没判过」时出现）
  const ok = await run("rm -f nothing-here.tmp");
  assert.equal(ok.success, true, String(ok.error || ""));
  assert.doesNotMatch(String(ok.output || ""), /\[delete-gate/);
});

test("#112 xargs 只保留 gap 行，不新增删除门提示（不记两本账）", () => {
  const a = analyzeBashPaths("echo a | xargs rm", ws);
  assert.deepEqual(a.unverifiedDeletes, [], "xargs 的目标完全来自运行时，删除门不记第二笔账");
  assert.equal(a.gaps.length, 1, "xargs 只留一条 gap");
  assert.match(a.gaps[0], /未验证/, "这条 gap 要写明「未验证」，别读成「检查过」");
});

// ---------------------------------------------------------------------------
// #125 — `xargs` 里删除动词的**字面**操作数进删除门
//
// `xargs` 把 stdin 的词**追加**在命令行写明的词的后面，不是替换，所以
// `xargs rm -f .env` 里的 `.env` 就是命令行上写明的删除目标：它与没有 `xargs` 时
// 同一份读法（`deleteSpecFor()` / `staticOperand()` / `guardedNameFor()`）、同一道
// 删除门，不另写一份通配符读法。只有命令行上没写字面操作数（目标完全来自
// stdin/管道，如 `find … | xargs rm -f`）才保持「一条缺口 + 执行」。
// ---------------------------------------------------------------------------

test("#125 xargs 的字面删除目标照 rm 判：.env 硬拒、node_modules 需单独确认", () => {
  const denied: Array<[string, RegExp]> = [
    ["xargs rm -f .env", /protected workspace metadata \(\.env\)/],
    ["xargs -n 1 rm -f .env", /protected workspace metadata \(\.env\)/],
    ["xargs -0 rm -rf .env", /protected workspace metadata \(\.env\)/],
    ["xargs rm -f node_modules/a.txt", /受保护删除目标（node_modules）/],
  ];
  for (const [cmd, expected] of denied) {
    const a = analyzeBashPaths(cmd, ws);
    assert.equal(a.targets.filter((t) => t.kind === "delete").length, 1, `${cmd} 的字面目标要进删除门`);
    assert.deepEqual(a.gaps, [], `${cmd} 已判过的字面目标不再留缺口：${JSON.stringify(a.gaps)}`);
    assert.deepEqual(a.unverifiedDeletes, [], `${cmd} 目标在命令行上，不是「未验证」`);
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒`);
    assert.match(v.deny!, expected, `${cmd} → ${v.deny}`);
  }
});

test("#125 xargs 自己的选项不影响这一步：-n / -I / -P / -a 后面的命令照读", () => {
  for (const cmd of [
    "xargs -n 2 rm -f .env",
    "xargs -I{} rm -f .env",
    "xargs -I {} rm -f .env",
    "xargs -P 4 rm -f .env",
    "xargs -a list.txt rm -f .env",
    "xargs --max-args=2 rm -f .env",
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 的 .env 仍要判`);
    assert.match(v.deny!, /protected workspace metadata \(\.env\)/, cmd);
  }
});

test("#125 完全来自 stdin 的 xargs 删除仍是缺口 + 执行，文案写明来源", async () => {
  const cmd = "find . -maxdepth 2 -name '*.tmpprobe' | xargs rm -f";
  const a = analyzeBashPaths(cmd, ws);
  assert.deepEqual(a.unverifiedDeletes, [], "只留一条 gap，不记第二本账");
  assert.equal(a.gaps.length, 1, JSON.stringify(a.gaps));
  assert.match(a.gaps[0], /xargs/);
  assert.match(a.gaps[0], /stdin/, "文案要写明目标完全来自 stdin/管道");
  assert.match(a.gaps[0], /未验证/, "还要写明这部分没判过");
  assert.doesNotMatch(a.gaps[0], /参数在运行时才产生/, "旧文案对字面形态是错的，不能再留");
  const v = judgeBashCommand(cmd, ws);
  assert.equal(v.deny, undefined, "命令行上没有字面目标 → 不拒绝");
  mkdirSync(join(ws, "tmp-probe"), { recursive: true });
  writeFileSync(join(ws, "tmp-probe", "a.tmpprobe"), "x\n", "utf-8");
  const r = await run(cmd);
  assert.equal(r.success, true, `缺口是告警不是拒绝，管线要照常执行：${r.output}${r.error}`);
  assert.equal(existsSync(join(ws, "tmp-probe", "a.tmpprobe")), false, "管线真的删掉了匹配到的文件");
});

test("#125 被拒的 xargs 删除一个文件都不许删（真跑一次，确认没有落盘）", async () => {
  writeFileSync(join(ws, ".env"), "SECRET=1\n", "utf-8");
  mkdirSync(join(ws, "node_modules"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "a.txt"), "keep\n", "utf-8");
  const env = await run("xargs rm -f .env");
  assert.equal(env.success, false, `xargs rm -f .env 必须被拒：${env.output}`);
  assert.equal(existsSync(join(ws, ".env")), true, "被拒时 .env 还在");
  const nm = await run("xargs rm -f node_modules/a.txt");
  assert.equal(nm.success, false, String(nm.output || ""));
  assert.match(String(nm.error || ""), /受保护删除目标（node_modules）/);
  assert.equal(existsSync(join(ws, "node_modules", "a.txt")), true, "被拒时依赖目录里的文件还在");
});

test("#125 xargs rm -rf node_modules 结论不变：classifier 仍 dangerous，门与 rm 同判", () => {
  const x = analyzeCommandActions("xargs rm -rf node_modules", { workspaceRoot: ws, cwd: ws });
  assert.ok(x.dangerous, "递归删除的性质不变：classifier 先判 dangerous");
  const viaXargs = judgeBashCommand("xargs rm -rf node_modules", ws);
  const plain = judgeBashCommand("rm -rf node_modules", ws);
  assert.ok(viaXargs.deny, "node_modules 要 rm 工具单独确认");
  assert.match(viaXargs.deny!, /受保护删除目标（node_modules）/);
  assert.match(plain.deny!, /受保护删除目标（node_modules）/, "与 rm 同一份拒绝理由");
});

test("#125 xargs -0 rm -f '*.key' 按口径 C 与 rm -f '*.key' 同结论", () => {
  // 口径 C：名单外后缀在 bash `rm` 侧与 `*.tmp` 同档放行（`*` 不匹配点开头文件），
  // 只留一条通配符缺口 —— xargs 里走的是同一份读法，结论不许变。
  const viaXargs = judgeBashCommand("xargs -0 rm -f '*.key'", ws);
  const plain = judgeBashCommand("rm -f '*.key'", ws);
  assert.equal(plain.deny, undefined, "基线：bash rm 侧放行");
  assert.equal(viaXargs.deny, plain.deny, "两条同结论");
  assert.deepEqual(viaXargs.gaps, plain.gaps, "通配符缺口行也一致");
  assert.match(viaXargs.gaps.join("；"), /通配符/);
});

// ---------------------------------------------------------------------------
// Issue #125 — 非递归 `find -exec <删除动词>` 进删除门
//
// 口径（用户拍板）：`find … -exec rm {} +` 无论 `rm` 带不带 `-r` 都当删除，按
// `find` 的操作数喂 judgeBashDeletePath()；classifier 仍只管递归删除，非递归形态
// 不升级成 dangerous/caution（升级等于新增一次审批）。第一步只判起始目录（所以根下
// `find . -name '*.tmp' -exec rm` 曾被根规则误拒）；第二步（#125 派发的第二步）在
// 表达式把选择范围限制为起始目录直接子项时（`-maxdepth 1` + 纯合取）才把
// `-name`/`-iname` 模式按 `<起始目录>/<模式>` 复用 rm 的通配符读法 —— 评审确认
// `-name` 默认匹配任意深度的 basename，没有 `-maxdepth 1` 就退回判起始目录。
// ---------------------------------------------------------------------------

test("#125 find -exec 删除按操作数判：node_modules / 工作区根 / 受保护元数据 deny", () => {
  const cases: Array<[string, RegExp]> = [
    ["find node_modules -exec rm {} +", /受保护删除目标（node_modules）/],
    ["find node_modules -execdir rm {} +", /受保护删除目标（node_modules）/],
    ['find node_modules -name "*.js" -exec rm {} +', /受保护删除目标（node_modules）/],
    ["find . -exec rm {} +", /工作区根/],
    ['find . -name "*" -exec rm {} +', /工作区根/], // 模式匹配目录里的每一条 → 仍是整棵树
    ["find .git -exec rm {} +", /protected workspace metadata \(\.git\)/],
  ];
  for (const [cmd, expected] of cases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（删除动作落在受保护目标/根上）`);
    assert.match(v.deny, expected, `${cmd} → ${v.deny}`);
  }
});

test("#125 起始目录是普通子目录时照旧放行，非删除的 -exec 完全不进删除门", () => {
  const allowed = [
    "find build -exec rm {} +",
    "find dist -maxdepth 1 -exec rm {} \\;",
    "find build -exec rm -f {} +",
  ];
  for (const cmd of allowed) {
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 不许被拒`);
  }
  // 口径 C：子目录 + `*.tmp` 能命中 `dist/.env.tmp` → 需确认，不再静默放行
  const wildcard = judgeBashCommand('find dist -name "*.tmp" -exec rm {} +', ws);
  assert.ok(wildcard.deny, "`*.tmp` 要单独确认");
  assert.match(wildcard.deny!, /\.env\./);
  const grep = 'find src -type f -exec grep -l todo {} \\;';
  assert.equal(judgeBashCommand(grep, ws).deny, undefined);
  assert.deepEqual(analyzeBashPaths(grep, ws).unverifiedDeletes, [], "grep 不是删除动词，不该出 [delete-gate]");
});

// #125 第二步：`-maxdepth 1` + 纯合取表达式时，`-name`/`-iname` 的模式就是操作数，
// 按 `<起始目录>/<模式>` 复用 rm 那套通配符读法 —— 受保护名 deny，根下收窄型清理
// 放行。模式读法不成立时仍按起始目录判，受保护名那一条 deny 照样先命中（更精确）。
test("#125 第二步 -name/-iname 命中受保护名就 deny（.env* / node_modules / .git / 通配符落点）", () => {
  const cases: Array<[string, RegExp]> = [
    ['find . -name ".env*" -delete', /protected workspace metadata \(\.env\)/],
    ['find . -name ".env*" -exec rm {} +', /protected workspace metadata \(\.env\)/],
    ['find . -iname ".ENV*" -delete', /protected workspace metadata \(\.env\)/],
    ['find . -iname ".env.local" -exec rm {} +', /protected workspace metadata \(\.env/],
    ['find . -name ".git" -delete', /protected workspace metadata \(\.git\)/],
    ['find . -name ".git*" -exec rm {} +', /protected workspace metadata \(\.git\)/],
    ['find . -name ".orbloop" -exec rm {} +', /protected workspace metadata \(\.orbloop\)/],
    ["find . -name node_modules -delete", /受保护删除目标（node_modules）/],
    ['find src -name node_modules -exec rm {} +', /受保护删除目标（node_modules）/],
    ['find . -name "*modules" -delete', /受保护删除目标（node_modules）/],
    ['find . -name "*" -delete', /工作区根/],
  ];
  for (const [cmd, expected] of cases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（模式能落到受保护目标）`);
    assert.match(v.deny, expected, `${cmd} → ${v.deny}`);
  }
});

test("#125 第二步 根下收窄型模式只在 `-maxdepth 1` 下放行，其它口径不回退", () => {
  // 口径 C 之后，能落到 `.env.*` 的通配符（`*.tmp`/`*.log`/`*.TMP`）改为需确认；
  // 真正还放行的收窄型模式是碰不到 `.env.` 的那些。
  const allowed = [
    'find . -maxdepth 1 -name "report-*" -delete',
    'find . -maxdepth 1 -name "report-*" -exec rm {} +',
    'find build -maxdepth 1 -name "report-*" -delete',
    'find dist -name "report-*" -exec rm {} +',
    'find -L -O2 build -name "report-*" -exec rm {} +',
  ];
  for (const cmd of allowed) {
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 应放行`);
  }
  for (const cmd of [
    'find . -maxdepth 1 -name "*.tmp" -delete',
    'find . -maxdepth 1 -name "*.tmp" -exec rm {} +',
    'find . -maxdepth 1 -iname "*.TMP" -delete',
    'find . -maxdepth 1 -name "*.log" -exec rm {} +',
    'find . -maxdepth 1 -name "*.tmp" -type f -delete',
    'find build -maxdepth 1 -name "*.tmp" -delete',
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 口径 C：需确认`);
    assert.match(v.deny!, /\.env\./, `${cmd} → ${v.deny}`);
  }
  // 没写模式时仍是起始目录；-O2 / 多 -exec 的行为都不回退
  assert.ok(judgeBashCommand("find . -delete", ws).deny, "不带 -name 的根删除照旧拒");
  assert.equal(judgeBashCommand("find build -exec rm {} +", ws).deny, undefined, "#127 的 -L/-H/-P/-D/-O 口径不变");
  assert.equal(judgeBashCommand("find -D tree build -exec rm {} +", ws).deny, undefined);
  assert.equal(judgeBashCommand("find build -exec echo {} \\; -exec rm {} +", ws).deny, undefined, "每个 -exec 都算，但都不碰受保护目标");
  assert.ok(judgeBashCommand('find . -name ".env*" -exec echo {} \\; -exec rm {} +', ws).deny, "删除子句在第二个时模式照样判");
  // 一个构造只留一条缺口：模式那部分由 find 自己那条承担，不再重复记通配符
  const scoped = analyzeBashPaths('find . -maxdepth 1 -name "*.tmp" -delete', ws);
  assert.equal(scoped.gaps.length, 1, `一条构造一条缺口：${JSON.stringify(scoped.gaps)}`);
  assert.match(scoped.gaps[0], /find -delete/);
  assert.match(scoped.gaps[0], /模式已按起始目录的直接子项判过/, "要写明判到哪一层");
  // #130 评审：旧文案「命中的目录仍会连内容一起删」是错的 —— `-maxdepth 1` 下子项
  // 在 depth 2 不被访问，find 对非空目录报 `Directory not empty`，内容不会删。
  assert.match(scoped.gaps[0], /`-maxdepth 1` 下命中的目录只有空的才会被删/, "要写准 `-delete` 在 maxdepth 1 下对目录做了什么");
  assert.match(scoped.gaps[0], /Directory not empty/, "非空目录的结局是这句报错，不是连内容一起删");
  assert.match(scoped.gaps[0], /真正递归的是没有 `-maxdepth` 的宽范围删除/, "递归属于宽范围删除那一侧");
  assert.doesNotMatch(scoped.gaps[0], /连内容一起删/, "这句是错的：depth 2 的子项根本不访问");
  const wide = analyzeBashPaths('find . -name "*.tmp" -delete', ws).gaps;
  assert.equal(wide.length, 1, JSON.stringify(wide));
  assert.match(wide[0], /删除门只判了起始目录/, "没有 -maxdepth 1 时判的是起始目录");
  assert.doesNotMatch(wide[0], /模式已按起始目录/, "不能声称模式这一层判过");
});

// 评审（PR #130）确认的四类漏判：`-name` 默认匹配任意深度的 basename，表达式结构
// 又可以把「模式」变成「补集」，`-exec` 内层参数还会被当成 find 自己的谓词。
test("#125 第二步 评审四类漏判：无 -maxdepth 1 / 否定与 -o / -exec 内层 / 未读谓词 一律不放行", () => {
  const denied = [
    // ① `-name` 匹配任意深度，没有 -maxdepth 1 就不是一级通配符
    "find . -name '*.tmp' -delete",
    "find . -name '*.tmp' -exec rm {} +",
    "find . -name '*.yaml' -delete",
    "find . -name 'config.yaml' -delete",
    "find . -maxdepth 2 -name '*.tmp' -delete",
    // ② 否定 / -o / -prune / 分组：放行型模式实际删的是补集
    "find . ! -name '*.keep' -delete",
    "find . -not -name '*.keep' -delete",
    "find . -name '*.tmp' -prune -o -delete",
    "find . -name '*.tmp' -o -delete",
    "find . \\( -name '*.tmp' \\) -delete",
    // ③ `-exec` 内层的 -name 不是 find 的谓词
    "find . -exec echo -name '*.tmp' \\; -delete",
    "find . -delete -exec echo -name '*.tmp' \\;",
    "find . -exec echo -name '*.tmp' \\; -exec rm {} +",
    // ④ 未读的收窄谓词可以把删除集限定进受保护子树
    "find . -name '*.tmp' -path './node_modules/*' -delete",
    "find . -name '*.tmp' -regex '.*node_modules.*' -delete",
    "find . -name '*.tmp' -ilname '*.env' -delete",
  ];
  for (const cmd of denied) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒`);
    assert.match(v.deny!, /工作区根/, `${cmd} 退回「判起始目录」读法 → ${v.deny}`);
  }
  // -maxdepth 1 写在 -exec 内层不算（那是内层命令的参数）
  assert.ok(judgeBashCommand("find . -exec echo -maxdepth 1 \\; -name '*.tmp' -delete", ws).deny);
});

// 评审第二轮（PR #130）：`-maxdepth` 是「最后一个生效」的选项，先前只要出现过 1
// 就永远算 scoped；实测 `find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete`
// 会走到 depth 3，把 `.git/config.yaml`、`.orbloop/config.yaml` 删掉。
test("#130 评审 重复 -maxdepth 取最后一个生效值，只有值为 1 才算直接子项", () => {
  const denied = [
    "find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete",
    "find . -maxdepth 1 -name '*.yaml' -delete -maxdepth 5",
    "find . -maxdepth 1 -maxdepth 3 -name '*.tmp' -exec rm {} +",
    "find . -maxdepth 3 -maxdepth 2 -name '*.tmp' -delete",
    // `-maxdepth 01` 对 find 等同 1，但不是那个词：不放宽，照旧按宽范围拒
    "find . -maxdepth 01 -name '*.yaml' -delete",
  ];
  for (const cmd of denied) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒`);
    assert.match(v.deny!, /工作区根/, `${cmd} 生效值不是 1 → 判起始目录 → ${v.deny}`);
  }
  // 重复写时退回宽范围读法：模式这一层不再是「根下直接子项」，但口径 C 仍把
  // 能落到 `.env.*` 的通配符报出来（`*.yaml` → `.env.yaml`），随后才是起始目录
  const d = analyzeBashPaths("find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete", ws);
  assert.deepEqual(d.targets.filter((t) => t.kind === "delete").map((t) => t.token), ["./*.yaml", "."],
    "宽范围读法：模式 + 起始目录都判（口径 C 的通配符先报）");
  // 最后一个就是 1 时仍是 scoped，但 `*.tmp` 能命中 `.env.tmp` → 需确认（口径 C）
  const last = judgeBashCommand("find . -maxdepth 3 -maxdepth 1 -name '*.tmp' -delete", ws);
  assert.ok(last.deny, "scoped 读法 + `.env.` 通配符 → 需确认");
  assert.match(last.deny!, /\.env\.tmp/);
  const single = judgeBashCommand("find . -maxdepth 1 -name '*.yaml' -delete", ws);
  assert.ok(single.deny, `单个 -maxdepth 1 的口径不变：${single.deny}`);
  assert.match(single.deny!, /\.env\.yaml/);
});

// 评审第二轮（PR #130）：`.env.*` / `*.local` / `[.]env.local` / `?env.local` /
// `-iname '*.PRODUCTION'` 都落在 `.env.` 前缀保护上（`.env.local`、
// `.env.production`），而它们一个都匹配不到裸的受保护名 `.env` —— 根因与 #112
// 同一处：`guardedNameFor()` 共享读法只让**无通配符**的段走前缀规则。
test("#130 评审 .env.* 类通配符与 rm 同根收口：落在 `.env.` 前缀保护上就 deny", () => {
  const cases: Array<[string, RegExp]> = [
    ["find . -maxdepth 1 -name '.env.*' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '.env.*' -exec rm {} +", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '*.local' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -iname '*.local' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '[.]env.local' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '?env.local' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -iname '*.PRODUCTION' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '.env.prod*' -delete", /protected workspace metadata \(\.env/],
    ["rm -f ./.env.*", /protected workspace metadata \(\.env/],
    ["rm -rf *.local", /protected workspace metadata \(\.env/],
    // 宽范围读法同样先命中模式（精确拒绝语），不是笼统的根拒绝
    ["find . -name '.env.*' -delete", /protected workspace metadata \(\.env/],
    ["find build -maxdepth 1 -name '.env.*' -delete", /protected workspace metadata \(\.env/],
  ];
  for (const [cmd, expected] of cases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（模式能落到受保护文件）`);
    assert.match(v.deny!, expected, `${cmd} → ${v.deny}`);
  }
  // 仍被误伤的普通清理一个都不许有：bash 的 `*` 不匹配点文件
  for (const cmd of ["rm -f *.tmp", "rm -f *.log", "rm -rf build/*", "rm -rf dist/*"]) {
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 是 bash 清理，不许被拒`);
  }
  // 口径 C：find 的 `-name` 通配符匹配点文件 → 需确认（不是硬拒，也不是放行）
  for (const cmd of [
    "find . -maxdepth 1 -name '*.tmp' -delete",
    "find . -maxdepth 1 -name '*.log' -delete",
    "find . -maxdepth 1 -name '*.json' -delete",
    "find build -maxdepth 1 -name '*.tmp' -delete",
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 需要单独确认`);
    assert.match(v.deny!, /\.env\./, `${cmd} → ${v.deny}`);
    assert.doesNotMatch(v.deny!, /密钥文件由用户自己创建/, "不许复用字面名的出口文案");
  }
});

test("#130 评审 上列两条真跑一次：被拒且受保护文件一个不删", async () => {
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(ws, ".orbloop"), { recursive: true });
  writeFileSync(join(ws, ".git", "config.yaml"), "a: 1\n", "utf-8");
  writeFileSync(join(ws, ".orbloop", "config.yaml"), "a: 1\n", "utf-8");
  writeFileSync(join(ws, ".env.local"), "T=local\n", "utf-8");
  writeFileSync(join(ws, ".env.production"), "T=prod\n", "utf-8");
  for (const cmd of [
    "find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete",
    "find . -maxdepth 1 -name '*.yaml' -delete -maxdepth 5",
    "find . -maxdepth 1 -name '.env.*' -delete",
    "rm -f ./.env.*",
  ]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒：${r.output}`);
  }
  assert.equal(existsSync(join(ws, ".git", "config.yaml")), true, "重复 -maxdepth 不许删到 .git");
  assert.equal(existsSync(join(ws, ".orbloop", "config.yaml")), true, "重复 -maxdepth 不许删到 .orbloop");
  assert.equal(existsSync(join(ws, ".env.local")), true, "`.env.*` 不许删到 .env.local");
  assert.equal(existsSync(join(ws, ".env.production")), true, "`.env.*` 不许删到 .env.production");
});

// 评审第三轮（PR #130，head a101606 的回归）：`findExpressionWords()` 只跳 exec
// 子句，却不认得「带一个参数的谓词」。`-name '-exec'` 完全合法（匹配名为 `-exec`
// 的文件），旧读法把它当操作符位置，于是后面的表达式全被当内层 argv 吞掉，
// `-delete` 和 `.env*` 模式一起消失。实测（GNU findutils 4.9.0，临时目录含
// `.env.local`、`.env.production`、`keep.txt`）：下面四条真跑都把两个 `.env.*` 删掉。
test("#130 评审 模式值等于 -exec/-execdir/-ok/-okdir：后半截表达式不许被当内层参数吞掉", () => {
  const denied: Array<[string, RegExp]> = [
    ["find . -maxdepth 1 -name '-exec' -o -name '.env*' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -iname '-execdir' -o -name '.env*' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '-ok' -o -name '.env*' -delete", /protected workspace metadata \(\.env/],
    ["find . -maxdepth 1 -name '-okdir' -o -name '.env*' -delete", /protected workspace metadata \(\.env/],
  ];
  for (const [cmd, expected] of denied) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（真实删除集是 .env.*）`);
    assert.match(v.deny!, expected, `${cmd} → ${v.deny}`);
    // 这些命令里没有任何 exec 子句：缺口行不许再谎称「内层命令未验证」
    const a = analyzeBashPaths(cmd, ws);
    assert.equal(a.gaps.some((g) => /find -exec/.test(g)), false,
      `${cmd} 没有 exec 子句 → ${JSON.stringify(a.gaps)}`);
  }
});

test("#130 评审 模式值是 -exec 时 `-delete` 仍被识别，模式也不会被谓词表吞掉", () => {
  // 只删名为 `-exec` 的文件：不碰受保护目标，因此放行 —— 但必须是一条 find -delete
  // （按 `./-exec` 判过），不再是「什么都没看见」的 targets: []。
  const single = judgeBashCommand("find . -maxdepth 1 -name '-exec' -delete", ws);
  assert.equal(single.deny, undefined, `只删名为 -exec 的文件：${single.deny}`);
  const a = analyzeBashPaths("find . -maxdepth 1 -name '-exec' -delete", ws);
  assert.deepEqual(a.targets.filter((t) => t.kind === "delete").map((t) => t.token), ["./-exec"],
    "删除目标就是那个模式");
  assert.ok(a.gaps.some((g) => /find -delete/.test(g)), "`-delete` 要真被认出来");
  assert.equal(a.gaps.some((g) => /find -exec/.test(g)), false, "没有 exec 子句：不许报内层未验证");
  // 反向确认：`-o` 另一支是普通通配符，不能被谓词表吞掉 → 表达式不纯，退回判起始目录
  const reverse = judgeBashCommand("find . -maxdepth 1 -name '-ok' -o -name '*.tmp' -delete", ws);
  assert.ok(reverse.deny, "模式值 -ok + 通配符另一支：仍是一条要判的删除");
  assert.match(reverse.deny!, /工作区根/, String(reverse.deny));
  // 纯合取时第二个 `-name` 的模式照样读得到：`-ok` 不许把 `.env*` 带走
  const conj = judgeBashCommand("find . -maxdepth 1 -name '-ok' -name '.env*' -delete", ws);
  assert.ok(conj.deny, "第二个 -name 的模式要能判到 .env*");
  assert.match(conj.deny!, /protected workspace metadata \(\.env/);
});

test("#130 评审 上列 -exec 模式值真跑被拒，`.env.*` 一个不删", async () => {
  writeFileSync(join(ws, ".env.local"), "T=local\n", "utf-8");
  writeFileSync(join(ws, ".env.production"), "T=prod\n", "utf-8");
  for (const cmd of [
    "find . -maxdepth 1 -name '-exec' -o -name '.env*' -delete",
    "find . -maxdepth 1 -iname '-execdir' -o -name '.env*' -delete",
    "find . -maxdepth 1 -name '-ok' -o -name '.env*' -delete",
    "find . -maxdepth 1 -name '-okdir' -o -name '.env*' -delete",
  ]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒：${r.output}`);
  }
  assert.equal(existsSync(join(ws, ".env.local")), true, "`.env.local` 不许被删");
  assert.equal(existsSync(join(ws, ".env.production")), true, "`.env.production` 不许被删");
});

// PR #130 评审第四轮：`-fprint`/`-fprint0`/`-fls` 的参数是「写到哪个文件」，
// `-fprintf` 有两个（FILE、FORMAT）。文件名写 `-exec` 合法（find 写一个叫 `-exec`
// 的文件），旧读法把它当操作符、把后面的 `-delete` 当内层 argv：门侧 targets: []、
// 放行，而 `find . -maxdepth 1 -fprint -exec -delete` 真跑删掉 `.env` 与 `a.txt`。
test("#130 评审 -fprint/-fprintf/-fls 的文件参数先吃值，`-exec` 当文件名时照旧判删除", () => {
  const cases: Array<[string, RegExp]> = [
    ["find . -maxdepth 1 -fprint -exec -delete", /工作区根/],
    ["find . -fprint -exec -delete", /工作区根/],
    ["find . -maxdepth 1 -fprint0 -exec -delete", /工作区根/],
    ["find . -maxdepth 1 -fls -exec -delete", /工作区根/],
    ["find . -maxdepth 1 -fprintf out -exec -delete", /工作区根/],
    ["find . -maxdepth 1 -name '*.tmp' -fls -exec -delete", /\.env\./],
    ["find . -maxdepth 1 -name '*.tmp' -fprint out -delete", /\.env\./],
  ];
  for (const [cmd, reason] of cases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须拒：${JSON.stringify(v)}`);
    assert.match(v.deny!, reason, `${cmd} 的拒绝理由`);
    const a = analyzeBashPaths(cmd, ws);
    assert.ok(a.targets.filter((t) => t.kind === "delete").length > 0, `${cmd} 要有要判的删除目标`);
    assert.ok(a.gaps.some((g) => /find -delete/.test(g)), `${cmd} 要报 find -delete 缺口：${JSON.stringify(a.gaps)}`);
    assert.equal(a.gaps.some((g) => /find -exec/.test(g)), false, `${cmd} 没有 exec 子句：不许报内层未验证`);
  }
  // 值就是 `-delete` 时那是文件名：find 不删，门侧也不许凭空多一个删除
  const fileArg = judgeBashCommand("find . -maxdepth 1 -fprint -delete", ws);
  assert.equal(fileArg.deny, undefined, `-delete 只是 -fprint 的文件名：${fileArg.deny}`);
  assert.equal(analyzeBashPaths("find . -maxdepth 1 -fprint -delete", ws).gaps.some((g) => /find -delete/.test(g)), false,
    "没有删除：不许报 find -delete 缺口");
});

test("#130 评审 上列文件输出动作真跑被拒，`.env`/`a.txt` 一个不删", async () => {
  writeFileSync(join(ws, ".env"), "SECRET=1\n", "utf-8");
  writeFileSync(join(ws, "a.txt"), "a\n", "utf-8");
  for (const cmd of [
    "find . -maxdepth 1 -fprint -exec -delete",
    "find . -maxdepth 1 -fprint0 -exec -delete",
    "find . -maxdepth 1 -fls -exec -delete",
    "find . -maxdepth 1 -fprintf out -exec -delete",
  ]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒：${r.output}`);
    assert.match(String(r.error || ""), /\[bash path gate/, `${cmd} 的拒绝来自 gate：${r.error}`);
  }
  assert.equal(existsSync(join(ws, ".env")), true, "`.env` 不许被删");
  assert.equal(existsSync(join(ws, "a.txt")), true, "`a.txt` 不许被删");
  assert.equal(existsSync(join(ws, "-exec")), false, "被拒时 find 的写文件副作用也不该发生");
});

test("#130 口径 C `*.tmp` 转需确认且真跑被拒，`report-*` 仍能删（真跑一次）", async () => {
  // 维护者定：`find -name` 匹配点文件，`*.tmp` 会删 `.env.tmp` → needs-approval；
  // bash 的 `rm -f *.tmp` 不匹配点文件，维持放行；碰不到 `.env.` 的模式照旧放行。
  writeFileSync(join(ws, "scoped.tmp"), "x\n", "utf-8");
  writeFileSync(join(ws, "report-1.txt"), "x\n", "utf-8");
  const refused = await run('find . -maxdepth 1 -name "*.tmp" -delete');
  assert.equal(refused.success, false, `口径 C：*.tmp 必须被拒：${refused.output}`);
  assert.match(String(refused.error || ""), /\.env\./, "理由要说清会命中 .env.*");
  assert.match(String(refused.error || ""), /需要单独确认/, "是 needs-approval，不是硬拒文案");
  assert.equal(existsSync(join(ws, "scoped.tmp")), true, "被拒时一个文件都不许删");
  const ok = await run('find . -maxdepth 1 -name "report-*" -delete');
  assert.equal(ok.success, true, String(ok.error || ""));
  assert.equal(existsSync(join(ws, "report-1.txt")), false, "碰不到 .env. 的模式照旧能删");
});

// 口径 C（维护者定）：可能命中 `.env.` 开头名字的删除通配符 → needs-approval；
// `find -name` 与 PowerShell/cmd 的通配符匹配点文件，bash 的 `*` 不匹配。硬拒的
// （`.env*` 字面前缀、`.env.` 名单那批）不许降级，碰不到 `.env.` 的模式仍放行。
test("#130 口径 C 三档：need approval / deny / allow", () => {
  // ① needs-approval：能落到 `.env.<x>`，理由是「会命中 .env.*」
  for (const [cmd, example] of [
    ["find . -maxdepth 1 -name '*.tmp' -delete", ".env.tmp"],
    ["find . -maxdepth 1 -name '*.bak' -delete", ".env.bak"],
    ["find . -maxdepth 1 -name '*.old' -delete", ".env.old"],
    ["find . -maxdepth 1 -iname '*.TMP' -delete", ".env.tmp"],
    ['powershell -Command "Remove-Item -Force *.bak"', ".env.bak"],
    ["cmd /c del /s *.bak", ".env.bak"],
  ] as Array<[string, string]>) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 需要单独确认`);
    assert.match(v.deny!, /需要单独确认/, `${cmd} → ${v.deny}`);
    assert.match(v.deny!, /这条通配符会命中 \.env\.\*/, `${cmd} → 要说清命中的是哪一族`);
    assert.ok(v.deny!.includes(example), `${cmd} → 例子 ${example}：${v.deny}`);
    assert.doesNotMatch(v.deny!, /密钥文件由用户自己创建/, "不许复用字面名的出口文案");
  }
  // ② 硬拒不变：`.env*` 字面前缀、`.env.` 名单里的后缀
  for (const cmd of [
    "find . -maxdepth 1 -name '.env*' -delete",
    "find . -maxdepth 1 -iname '.ENV*' -delete",
    "find . -maxdepth 1 -name '*.local' -delete",
    "find . -maxdepth 1 -iname '*.PRODUCTION' -delete",
    "find . -maxdepth 1 -name '[.]env.local' -delete",
    "find . -maxdepth 1 -name '?env.local' -delete",
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒`);
    assert.match(v.deny!, /protected workspace metadata \(\.env/, `${cmd} 仍是硬拒：${v.deny}`);
    assert.doesNotMatch(v.deny!, /需要单独确认/, `${cmd} 不许因口径 C 降级成 needs-approval`);
  }
  // `-name '*'` 是放开型模式（matchesAll），不属于「需确认」那档：判到工作区根
  const releaseAll = judgeBashCommand("find . -maxdepth 1 -name '*' -delete", ws);
  assert.ok(releaseAll.deny, "`-name '*'` 必须拒");
  assert.match(releaseAll.deny!, /工作区根/, String(releaseAll.deny));
  assert.doesNotMatch(releaseAll.deny!, /需要单独确认/, "`-name '*'` 是硬拒，不是 needs-approval");
  // ③ 仍放行：bash 的 `*` 不匹配点文件；`report-*` 碰不到 `.env.`
  for (const cmd of [
    "rm -f *.tmp",
    "rm -f *.log",
    "rm -rf build/*",
    "find . -maxdepth 1 -name 'report-*' -delete",
    "find build -maxdepth 1 -name 'report-*' -exec rm {} +",
  ]) {
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 仍应放行`);
  }
});

// #137：这三条只有 `guardedNameFor()` 的字面前缀规则才拦得住 —— 它们既不匹配裸的
// `.env`，也不匹配 `GLOB_PREFIX_GUARDED_NAMES` 里那 17 个后缀。此前只有
// `command-actions.test.ts` 一条精确路径断言间接把着，门级入口没有用例。
test("#137 字面前缀规则：`rm -f .env.z*` / `rm -f .env?` / find 的 `.env.[x-z]*` 都在门级被拒", () => {
  for (const cmd of [
    "rm -f .env.z*",
    "rm -f .env?",
    "find . -maxdepth 1 -name '.env.[x-z]*' -delete",
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（字面前缀规则是它唯一的拦截依据）`);
    assert.match(v.deny!, /protected workspace metadata \(\.env/, `${cmd} → ${v.deny}`);
  }
});

test("#137 上列三条真跑被拒，`.env.zsh` / `.env.production` 一个不删", async () => {
  writeFileSync(join(ws, ".env.zsh"), "Z=1\n", "utf-8");
  writeFileSync(join(ws, ".env.production"), "T=prod\n", "utf-8");
  for (const cmd of ["rm -f .env.z*", "rm -f .env?", "find . -maxdepth 1 -name '.env.[x-z]*' -delete"]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒：${r.output}`);
    assert.match(String(r.error || ""), /\[bash path gate/, `${cmd} 的拒绝来自 gate：${r.error}`);
  }
  assert.equal(existsSync(join(ws, ".env.zsh")), true, "`.env.zsh` 不许被删");
  assert.equal(existsSync(join(ws, ".env.production")), true, "`.env.production` 不许被删");
});

// #137：被硬拒的通配符要给出它是这条通配符的出口（收窄成 `report-*` 这类具体前缀，
// 或写具体文件名）。原来只有 `metadataExitHint()` 那句「密钥文件由用户自己创建…」，
// 它回答的是「谁写密钥文件」，不是「这堆普通文件怎么清」。
test("#137 落 `.env.` 的通配符带可执行出口，字面名与别的受保护段不带", () => {
  const wildcard = judgeBashCommand("rm -f *.local", ws);
  assert.ok(wildcard.deny, "`*.local` 仍是被拒");
  assert.match(wildcard.deny!, /出口（这条通配符）：/, wildcard.deny);
  assert.match(wildcard.deny!, /收窄到不会落到 \.env\.\*（如 report-\*）/, wildcard.deny);
  assert.match(wildcard.deny!, /逐个写具体文件名/, wildcard.deny);
  // 两个问题分开答：`.env.*` 本身怎么处理仍写在原来那句里
  assert.match(wildcard.deny!, /密钥文件由用户自己创建/, wildcard.deny);
  // 同一档的其它形态都带（含 find 的模式、`./` 前缀写法）
  for (const cmd of [
    "rm -f .env.z*",
    "rm -f .env?",
    "rm -f .env*",
    "rm -f ./.env.*",
    "find . -maxdepth 1 -name '.env.[x-z]*' -delete",
  ]) {
    assert.match(judgeBashCommand(cmd, ws).deny!, /出口（这条通配符）：/, cmd);
  }
  // 字面名没有「收窄」这回事：`rm -f .env.local` 只保留密钥文件那条出口
  const literal = judgeBashCommand("rm -f .env.local", ws);
  assert.ok(literal.deny);
  assert.doesNotMatch(literal.deny!, /出口（这条通配符）/, "字面名不许拿到通配符出口");
  // 别的受保护段（`.git` / `node_modules`）各有自己的出口，不许串味
  for (const cmd of ["rm -rf .git/*", "rm -rf *modules"]) {
    assert.doesNotMatch(judgeBashCommand(cmd, ws).deny!, /出口（这条通配符）：/, cmd);
  }
});

test("#125 第二步 被拒的 `-name '.env*'` 一个文件都不许删（真跑一次）", async () => {
  writeFileSync(join(ws, ".env"), "TOKEN=abc\n", "utf-8");
  const r = await run('find . -name ".env*" -delete');
  assert.equal(r.success, false, `find . -name '.env*' -delete 必须被拒：${r.output}`);
  assert.match(String(r.error || ""), /protected workspace metadata \(\.env\)/);
  assert.equal(existsSync(join(ws, ".env")), true, "被拒的命令不许删掉受保护文件");
});

test("#125 第二步 无 -maxdepth 1 的 `find . -name '*.tmp' -delete` 真跑被拒，深层的匹配文件一个不删", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(ws, ".orbloop"), { recursive: true });
  writeFileSync(join(ws, "keep.tmp"), "x\n", "utf-8");
  writeFileSync(join(ws, "node_modules", "pkg", "a.tmp"), "x\n", "utf-8");
  writeFileSync(join(ws, ".git", "x.tmp"), "x\n", "utf-8");
  writeFileSync(join(ws, ".orbloop", "config.yaml"), "a: 1\n", "utf-8");
  for (const cmd of [
    "find . -name '*.tmp' -delete",
    "find . -name '*.yaml' -delete",
    "find . -name '*.tmp' -exec rm {} +",
    "find . ! -name '*.keep' -delete",
    "find . -name '*.tmp' -o -delete",
    "find . -name '*.tmp' -path './node_modules/*' -delete",
    "find . -exec echo -name '*.tmp' \\; -delete",
  ]) {
    const r = await run(cmd);
    assert.equal(r.success, false, `${cmd} 必须被拒：${r.output}`);
    assert.match(String(r.error || ""), /工作区根/, cmd);
  }
  assert.equal(existsSync(join(ws, "keep.tmp")), true, "根下的 .tmp 不能删");
  assert.equal(existsSync(join(ws, "node_modules", "pkg", "a.tmp")), true, "node_modules 里的匹配不能删");
  assert.equal(existsSync(join(ws, ".git", "x.tmp")), true, ".git 里的匹配不能删");
  assert.equal(existsSync(join(ws, ".orbloop", "config.yaml")), true, ".orbloop 的配置不能删");
});

test("#125 第二步 动态模式维持「未验证 + 执行」，不做 fail-closed", () => {
  const a = analyzeBashPaths('find . -name "$PAT" -delete', ws);
  assert.deepEqual(a.targets, [], "读不出的模式没有可判目标");
  assert.equal(a.unverifiedDeletes.length, 1, "要记成一条未验证");
  const v = judgeBashCommand('find . -name "$PAT" -delete', ws);
  assert.equal(v.deny, undefined, `动态目标不能靠猜：${v.deny}`);
  assert.match(String(v.deleteGate), /本次删除未被验证/);
  // 起始目录本身是变量也一样（#125 第一步的口径不变）
  const dir = judgeBashCommand("find $DIR -exec rm {} +", ws);
  assert.equal(dir.deny, undefined);
  assert.ok(dir.deleteGate);
});

test("#125 被拒的 find -exec 一个文件都不许删（真跑一次，确认没有落盘）", async () => {
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n", "utf-8");
  const r = await run("find node_modules -exec rm {} +");
  assert.equal(r.success, false, `find node_modules -exec rm 必须被拒：${r.output}`);
  assert.match(String(r.error || ""), /受保护删除目标（node_modules）/);
  assert.equal(existsSync(join(ws, "node_modules", "pkg", "index.js")), true, "被拒的命令不许删掉依赖目录");
});

test("#125 find -exec 的缺口行写明「内层删除目标未验证 / 删除门只判了起始目录」", () => {
  const a = analyzeBashPaths('find dist -name "*.tmp" -exec rm {} +', ws);
  const gap = a.gaps.find((g) => /find -exec/.test(g));
  assert.ok(gap, JSON.stringify(a.gaps));
  assert.match(gap!, /内层删除目标未验证/, "要写明未验证的是内层删除目标");
  assert.match(gap!, /删除门只判了起始目录/, "要写明删除门停在哪");
  assert.doesNotMatch(gap!, /被执行的那条命令不在检查范围/, "旧文案会被读成「起始目录已检查」");
  // 缺口行整体也要带这句，不是只在数组里才对
  assert.match(formatBashPathGap(a.gaps), /内层删除目标未验证/);
});

test("#125 rm $FILE 维持现状：第一行未验证 + 执行，不升级成拒绝", async () => {
  const v = judgeBashCommand('rm "$NO_SUCH_FILE"', ws);
  assert.equal(v.deny, undefined, "变量目标不能靠猜，维持「未验证 + 执行」");
  assert.ok(v.deleteGate, "必须出 [delete-gate] 未验证提示");
  const r = await run('rm "$NO_SUCH_FILE"');
  const lines = String(r.output || "").split("\n");
  assert.match(lines[0], /^\[delete-gate: 本次删除未被验证/, `第一行必须是未验证提示，实际：${JSON.stringify(lines[0])}`);
});

test("#125 PowerShell 表达式不假装检查过：表达式操作数与管道接 Remove-Item 都报未验证", () => {
  const cases = [
    'powershell -Command "Remove-Item -Path (Join-Path $env:TEMP \'x\') -Recurse"',
    'powershell -Command "Remove-Item -Path (Join-Path \'sub\' \'x\')"',
    'powershell -Command "Get-ChildItem . | Remove-Item"',
    "Get-ChildItem . | Remove-Item",
  ];
  for (const cmd of cases) {
    const analysis = analyzeBashPaths(cmd, ws);
    // 表达式碎片（`(Join-Path`、`x)` …）不许当成「工作区内已判过的字面路径」；
    // 表达式里的普通字面词（`sub`）会被判，但只会多拒、不会漏拒（#127）。
    const judged = analysis.targets.filter((t) => t.kind === "delete").map((t) => t.token);
    assert.ok(judged.every((raw) => !/[()]/.test(raw)), `${cmd} 不能把表达式碎片当成已判目标：${JSON.stringify(judged)}`);
    assert.ok(analysis.unverifiedDeletes.length > 0, `${cmd} 必须记成未验证`);
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, `${cmd} 口径是「未验证」，不是拒绝`);
    assert.ok(v.deleteGate, `${cmd} 必须出 [delete-gate] 提示`);
    assert.match(v.deleteGate!, /删除目标未验证/);
  }
  // 普通 PowerShell 字面目标照旧判（不因为动词而放弃）
  const literal = analyzeBashPaths('powershell -Command "Remove-Item -Recurse -Force .\\node_modules"', ws);
  assert.deepEqual(literal.unverifiedDeletes, [], "字面路径不是表达式，仍要真判");
});

test("#125 脚本类是真的完全静默：npm run clean / sh script.sh / make clean 零缺口零提示", () => {
  for (const cmd of ["npm run clean", "sh script.sh", "make clean"]) {
    const a = analyzeBashPaths(cmd, ws);
    assert.deepEqual(a.gaps, [], `${cmd} 实测就是一行都不输出（README 按此写）`);
    assert.deepEqual(a.unverifiedDeletes, [], cmd);
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, cmd);
    assert.equal(v.deleteGate, undefined, `${cmd} 不许凭空造一条未验证提示`);
  }
  // 模型可见的工具描述也要与实测一致：脚本不解析、也不出提示行。
  const desc = String(bashTool.description);
  assert.doesNotMatch(desc, /xargs and scripts are never refused/, "旧文案把 scripts 也算进「会出一条未检查提示」");
  assert.match(desc, /Scripts are never parsed/, "要写明脚本根本不解析");
  assert.match(desc, /gets no line at all/, "要写明脚本删除不产生任何提示行");
});

// ---------------------------------------------------------------------------
// #127 复核（PR127.md 五条）：逐条复现成立，一并收口
//   1. find 有多个 -exec 时只读第一个 → 遍历全部子句
//   2. PowerShell 的 rm/del/erase/rd/rmdir 别名不进表达式判定 → 按上下文纳入
//   3. 表达式命中后整条 spec 直接 return，同条命令的字面受保护目标漏判 → 逐操作数
//   4. PowerShell 逗号数组没拆（`build,node_modules` 当一个文件名） → 按数组拆
//   5. `find -L build` 的起始目录退成根 → 跳过路径前的全局选项
// ---------------------------------------------------------------------------

test("#127 find 的每个 -exec 都算：删除子句在第二个也进删除门", () => {
  const deny: Array<[string, RegExp]> = [
    ["find node_modules -exec echo {} \\; -exec rm {} +", /受保护删除目标（node_modules）/],
    ["find . -exec echo {} \\; -exec rm -rf {} +", /工作区根/],
    ["find .git -exec echo {} \\; -execdir rm {} +", /protected workspace metadata/],
  ];
  for (const [cmd, expected] of deny) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒（真正删除的是第二个 -exec）`);
    assert.match(v.deny, expected, `${cmd} → ${v.deny}`);
  }
  const ok = judgeBashCommand("find build -exec echo {} \\; -exec rm {} +", ws);
  assert.equal(ok.deny, undefined, "两个 -exec 都不碰受保护目标时照旧放行");
});

test("#127 PowerShell 删除别名（rm/del/erase/rd/rmdir）在命令串里同判表达式", () => {
  for (const verb of ["rm", "del", "erase", "rd", "rmdir"]) {
    const cmd = `powershell -Command "${verb} -Path (Join-Path (Get-Location) node_modules) -Recurse -Force"`;
    const a = analyzeBashPaths(cmd, ws);
    assert.deepEqual(a.targets.filter((t) => t.kind === "delete"), [], `${cmd} 不许把表达式碎片当已判目标`);
    assert.ok(a.unverifiedDeletes.length > 0, `${cmd} 必须记成未验证`);
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, `${cmd} 口径是「未验证」，不是拒绝`);
    assert.ok(v.deleteGate, `${cmd} 必须出 [delete-gate] 提示`);
  }
  // 同名词在 POSIX 里仍是普通删除：`(x)` 是文件名，不是表达式
  const posix = analyzeBashPaths('rm -rf "(x)"', ws);
  assert.deepEqual(posix.targets.filter((t) => t.kind === "delete").map((t) => t.path), [join(ws, "(x)")]);
  assert.deepEqual(posix.unverifiedDeletes, [], "POSIX 的 rm 不许按 PowerShell 表达式判");
  assert.equal(judgeBashCommand('rm -rf "(x)"', ws).deleteGate, undefined);
});

test("#127 表达式操作数只跳过自己：同一条命令里写明的 node_modules 仍判", () => {
  const cases = [
    'powershell -Command "Remove-Item -Recurse -Force (Join-Path \'sub\' \'x\'), node_modules"',
    'powershell -Command "Remove-Item -Recurse -Force (Join-Path \'sub\' \'x\') node_modules"',
  ];
  for (const cmd of cases) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 里写明的 node_modules 必须判`);
    assert.match(v.deny!, /受保护删除目标（node_modules）/, cmd);
    assert.ok(v.deleteGate, `${cmd} 仍要保留未验证行（表达式那部分没判过）`);
  }
});

test("#127 PowerShell 逗号数组按多个路径判，POSIX 的逗号仍是文件名", () => {
  for (const cmd of [
    'powershell -Command "Remove-Item -Recurse -Force build,node_modules"',
    'powershell -Command "rm -Recurse -Force build,node_modules"',
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 的 node_modules 不能躲在逗号数组里`);
    assert.match(v.deny!, /受保护删除目标（node_modules）/, cmd);
  }
  assert.equal(judgeBashCommand('powershell -Command "Remove-Item -Recurse -Force build,tmp"', ws).deny, undefined, "拆开后都是普通子目录就照旧放行");
  const posix = analyzeBashPaths("rm -f build,node_modules", ws);
  assert.deepEqual(posix.targets.filter((t) => t.kind === "delete").map((t) => t.path), [join(ws, "build,node_modules")], "POSIX 的逗号是文件名的一部分");
});

test("#127 find 路径前的全局选项（-L/-H/-P/-D/-O）不算起始目录", () => {
  assert.equal(judgeBashCommand("find -L build -exec rm {} +", ws).deny, undefined, "find -L build 的起始目录是 build");
  assert.ok(judgeBashCommand("find -L . -exec rm {} +", ws).deny, "起始目录仍是根时照旧拒");
  assert.equal(judgeBashCommand("find -H build -delete", ws).deny, undefined, "既有 -delete 分支的同一处误报一起修平");
  assert.ok(judgeBashCommand("find -D tree . -delete", ws).deny, "-D 的 debugopts 也不当起始目录");
  assert.equal(judgeBashCommand("find -O2 build -exec rm {} +", ws).deny, undefined, "-O2 优化级别不是起始目录");
  assert.ok(judgeBashCommand("find -O3 . -exec rm {} +", ws).deny, "-O3 之后仍是根时要拒");
});

test("#127 无空格逗号：先拆数组再判表达式，粘在同一 token 里的 node_modules 也要挑出来", () => {
  for (const cmd of [
    'powershell -Command "Remove-Item -Recurse -Force (Join-Path \'sub\' \'x\'),node_modules"',
    'powershell -Command "rm -Recurse -Force (Join-Path \'sub\' \'x\'),node_modules"',
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 的 node_modules 不能藏在同一个 token 里`);
    assert.match(v.deny!, /受保护删除目标（node_modules）/, cmd);
    assert.ok(v.deleteGate, `${cmd} 表达式那部分仍要保留未验证行`);
  }
  // 反向写法：写明的目标照判，表达式碎片只记未验证（此前会被当成字面目标）
  const rev = analyzeBashPaths('powershell -Command "Remove-Item -Recurse -Force node_modules,(Join-Path \'sub\' \'x\')"', ws);
  const revTargets = rev.targets.filter((t) => t.kind === "delete");
  assert.ok(revTargets.some((t) => t.path === join(ws, "node_modules")), "写明的 node_modules 要判");
  assert.ok(revTargets.every((t) => !/[()]/.test(t.token)), `表达式碎片不许当已判目标：${JSON.stringify(revTargets.map((t) => t.token))}`);
});

test("#127 引号里的逗号不是数组分隔符：含逗号的字面路径放行，引号外照拆", () => {
  for (const cmd of [
    'powershell -Command "Remove-Item -Recurse -Force \'logs,node_modules\'"',
    'powershell -Command "Remove-Item -Recurse -Force \\"logs,node_modules\\""',
    'powershell -Command "rm -Recurse -Force \'logs,node_modules\'"',
    'powershell -Command "Remove-Item -Recurse -Force \'logs,node_modules\',build"',
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, `${cmd} 引号内是一个路径，不该拒：${v.deny}`);
    assert.equal(v.deleteGate, undefined, `${cmd} 引号边界可读，不该报未验证`);
  }
  const quoted = analyzeBashPaths('powershell -Command "Remove-Item -Recurse -Force \'logs,node_modules\'"', ws);
  assert.deepEqual(quoted.targets.filter((t) => t.kind === "delete").map((t) => t.path), [join(ws, "logs,node_modules")], "整个引号段就是一个目标");
  const mixed = analyzeBashPaths('powershell -Command "Remove-Item -Recurse -Force \'logs,node_modules\',build"', ws);
  assert.deepEqual(mixed.targets.filter((t) => t.kind === "delete").map((t) => t.path).sort(), [join(ws, "build"), join(ws, "logs,node_modules")].sort(), "引号外的那一个逗号才是数组");
  // 引号外的 node_modules 依旧拒：引号只护住自己那段
  for (const cmd of [
    'powershell -Command "Remove-Item -Recurse -Force \'logs\',node_modules"',
    'powershell -Command "Remove-Item -Recurse -Force \'logs,node_modules\',node_modules"',
  ]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 的 node_modules 在引号外，仍要拒`);
    assert.match(v.deny!, /受保护删除目标（node_modules）/, cmd);
  }
  // 括号不配对时读不出边界：报未验证，不当成字面路径静默放行
  const broken = analyzeBashPaths('powershell -Command "Remove-Item -Recurse -Force \'a,b\',(Join-Path \'sub\' \'x\'"', ws);
  assert.ok(broken.unverifiedDeletes.length > 0, "括号不配对要留未验证行");
  assert.ok(broken.targets.filter((t) => t.kind === "delete").every((t) => !t.path.endsWith("a,b,(Join-Path")), "碎片不许当已判目标");
});

// ---------------------------------------------------------------------------
// #112 组 2（捎组 1）—— git 三分类：写门可见性 / 删除门 / 不提示。
// 本批只加提示：不 deny、不动 writeIntent、不改 classifier 正则。口径是
// 「快照只记 stat 与清单，不能恢复内容」，所以命名与文案一律是可见性。
// ---------------------------------------------------------------------------
test("#112 git 丢弃未提交改动：只出一行可见性提示，不拒绝、不动 writeIntent", () => {
  const discard = [
    "git restore .",
    "git restore src/app.ts",
    "git restore --worktree src",
    "git checkout .",
    "git checkout HEAD -- src/app.ts",
    "git checkout -f main",
    "git switch -f main",
    "git switch --discard-changes main",
    "git reset --hard",
    // 全局选项前缀变体：classifier 的 /git\s+reset\s+--hard/ 匹配不到这几种写法，
    // 门只能自己按「子命令 + --hard」读。
    "git -C . reset --hard",
    "git --no-pager reset --hard",
    "git -c core.pager=cat reset --hard",
  ];
  for (const cmd of discard) {
    const a = analyzeBashPaths(cmd, ws);
    assert.deepEqual(a.targets, [], `${cmd} 不是路径目标，只出提示`);
    assert.equal(a.gaps.length, 1, `${cmd} 要恰好一行提示：${JSON.stringify(a.gaps)}`);
    assert.match(a.gaps[0], /未提交改动/, cmd);
    assert.match(a.gaps[0], /快照只记 stat 与清单/, `${cmd} 要说明快照不是内容备份`);
    const v = judgeBashCommand(cmd, ws);
    assert.equal(v.deny, undefined, `${cmd} 只出提示，不拒绝：${v.deny}`);
    assert.equal(v.deleteGate, undefined, `${cmd} 不是删除，不该有 delete-gate 行`);
  }
  // 写门口径不变：这些命令仍是 write intent（要不要拍快照由它决定）。
  for (const cmd of ["git restore .", "git checkout .", "git reset --hard"]) {
    assert.equal(commandWriteIntent(cmd), "write", `${cmd} 的 writeIntent 本批不动`);
  }
});

test("#112 git 不提示的那批：只动索引 / 非强制 / 只读 / stash 条目", () => {
  for (const cmd of [
    "git restore --staged .",
    "git restore -S .",
    "git reset --mixed",
    "git reset --soft HEAD~1",
    "git switch main",
    "git status",
    "git checkout main",
    "git checkout -b feat",
    // stash 条目不是工作区内容：drop/clear 是用户主动清理，不算静默丢改动。
    "git stash drop",
    "git stash clear",
  ]) {
    const a = analyzeBashPaths(cmd, ws);
    assert.deepEqual(a.gaps, [], `${cmd} 不该有提示：${JSON.stringify(a.gaps)}`);
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, cmd);
  }
});

test("#112 git rm（不带 --cached）交给删除门：工作区根拒、具体路径放行", async () => {
  const atRoot = judgeBashCommand("git rm -r .", ws);
  assert.ok(atRoot.deny, "pathspec 是工作区根 → 拒");
  assert.match(atRoot.deny!, /工作区根/, String(atRoot.deny));
  assert.deepEqual(analyzeBashPaths("git rm -r .", ws).gaps, [], "这是删除判定，不是提示行");
  assert.equal(judgeBashCommand("git rm -r src/app.ts", ws).deny, undefined, "具体路径放行");
  assert.equal(judgeBashCommand("git rm -f notes.md", ws).deny, undefined, "带 -f 的强制删除同样按路径判");
  assert.equal(judgeBashCommand("git rm -r --cached .", ws).deny, undefined, "--cached 只动索引");
  assert.equal(judgeBashCommand("git -C src rm -r .", ws).deny, undefined, "-C 指的子目录才是 pathspec 的基准");
  // 真跑：根上的 git rm -r . 被拒，文件一个不少
  writeFileSync(join(ws, "git-rm-keep.txt"), "keep\n", "utf-8");
  const refused = await run("git rm -r .");
  assert.equal(refused.success, false, `git rm -r . 必须被拒：${refused.output}`);
  assert.equal(existsSync(join(ws, "git-rm-keep.txt")), true, "被拒的命令不许删掉工作区文件");
});

test("#112 git restore . / git checkout . 真跑：未提交改动确实被丢弃（只提示、不拦）", async () => {
  const repo = join(ws, "gitrepo");
  mkdirSync(repo, { recursive: true });
  const runIn = (command: string) => bashTool.execute({ command, cwd: repo, timeout: 20_000 }, {});
  const file = join(repo, "app.ts");
  // Git Bash checks out with CRLF on Windows: compare the content, not the EOLs.
  const content = () => readFileSync(file, "utf-8").replace(/\r\n/g, "\n");
  writeFileSync(file, "const a = 1;\n", "utf-8");
  const init = await runIn("git init -q && git add app.ts && git -c user.name=t -c user.email=t@example.invalid commit -qm base");
  assert.equal(init.success, true, `git init/commit 失败：${init.error || init.output}`);

  writeFileSync(file, "const a = 1; // MODIFIED\n", "utf-8");
  const restored = await runIn("git restore .");
  assert.equal(restored.success, true, `git restore . 只出提示、不该被拦：${restored.error || restored.output}`);
  assert.equal(content(), "const a = 1;\n", "未提交改动被丢弃 —— 这正是要提示的那件事");
  assert.match(String(restored.output || ""), /git restore/, `输出里要有那条提示：${restored.output}`);

  writeFileSync(file, "const a = 2; // MODIFIED\n", "utf-8");
  const checkedOut = await runIn("git checkout .");
  assert.equal(checkedOut.success, true, `git checkout . 只出提示、不该被拦：${checkedOut.error || checkedOut.output}`);
  assert.equal(content(), "const a = 1;\n", "checkout . 同样丢弃未提交改动");
  assert.match(String(checkedOut.output || ""), /git checkout/, `输出里要有那条提示：${checkedOut.output}`);

  // 具体路径的 git rm 真跑放行：文件被删且删除已暂存
  writeFileSync(join(repo, "old.ts"), "x\n", "utf-8");
  const added = await runIn("git add old.ts && git -c user.name=t -c user.email=t@example.invalid commit -qm old");
  assert.equal(added.success, true, String(added.error || added.output));
  const removed = await runIn("git rm old.ts");
  assert.equal(removed.success, true, `git rm old.ts 应放行：${removed.error || removed.output}`);
  assert.equal(existsSync(join(repo, "old.ts")), false, "放行的 git rm 真的删掉了文件");
});

// ---------------------------------------------------------------------------
// #138 评审 —— `git` 丢弃/删除的四个口径。
// 前三条都是「git 的写法与 rm 不一致」：pathspec 的通配符、pathspec 来自文件、
// checkout 的裸文件名。第四条是全局选项的基准目录。
// ---------------------------------------------------------------------------
test("#138 git rm 的通配符 pathspec 与 rm 同一套判读：根级通配符拒、受保护段拒、具体文件放行", async () => {
  const repo = join(ws, "git-rm-wildcard");
  mkdirSync(join(repo, "src"), { recursive: true });
  const runIn = (command: string) => bashTool.execute({ command, cwd: repo, timeout: 20_000 }, {});
  writeFileSync(join(repo, "keep.ts"), "keep\n", "utf-8");
  writeFileSync(join(repo, "README"), "readme\n", "utf-8");
  writeFileSync(join(repo, "src", "deep.ts"), "deep\n", "utf-8");
  const init = await runIn("git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm base");
  assert.equal(init.success, true, `git init/commit 失败：${init.error || init.output}`);

  // `./*`、`*`、`*.ts` 在根上都是「根下全部」：git 的 pathspec 通配符还跨目录
  // （`*.ts` 会连 src/deep.ts 一起删），所以一律按工作区根拒。
  for (const cmd of ["git rm -r .", "git rm -r ./*", "git rm -r '*'", "git rm -r '*.ts'", "git rm -r *"]) {
    const v = judgeBashCommand(cmd, ws);
    assert.ok(v.deny, `${cmd} 必须被拒`);
    assert.match(v.deny!, /工作区根/, `${cmd} → ${v.deny}`);
  }
  // 通配符的「匹配出来的文件不在命令行上」照样要说（判定与缺口是两件事）
  for (const cmd of ["git rm -r ./*", "git rm -r '*'", "git rm -r '*.ts'"]) {
    assert.match(analyzeBashPaths(cmd, ws).gaps.join(" "), /通配符/, `${cmd} 要有通配符缺口行`);
  }
  // 受保护段通配：按受保护名判，不是「一个通配符文件」
  assert.match(String(judgeBashCommand("git rm -r .git/*", ws).deny), /protected workspace metadata/, ".git 段受保护");
  assert.match(String(judgeBashCommand("git rm -r node_modules/*", ws).deny), /受保护删除目标（node_modules）/, "node_modules 要单独确认");
  assert.match(String(judgeBashCommand("git rm -r .env*", ws).deny), /protected workspace metadata/, ".env 前缀受保护");
  // 口径 C 同样适用：git 的 pathspec 通配符匹配点文件（`git rm -n '*.tmp'` 会列到
  // `.env.tmp`），所以收窄的通配符也可能落到 .env.* 上，需要一次单独确认。
  assert.match(String(judgeBashCommand("git rm -r src/*.tmp", ws).deny), /\.env\./, "git rm 的通配符同样会落到 .env.*");
  // 具体文件/子目录仍放行
  for (const cmd of ["git rm old.ts", "git rm -f notes.md", "git rm -r src", "git -C src rm -r ."]) {
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 是按具体路径判的，放行`);
  }
  assert.equal(judgeBashCommand("git rm -r --cached .", ws).deny, undefined, "--cached 只动索引（既有结论）");
  // `--` 之后的 pathspec 同样按 glob 读
  assert.match(String(judgeBashCommand("git rm -r -- '*.ts'", ws).deny), /工作区根/, "-- 之后的通配符 pathspec 一样判");
  // 判不出的 pathspec 走「未验证」，不是静默放行
  const unknown = judgeBashCommand('git rm -r "$DIR"', ws);
  assert.equal(unknown.deny, undefined, "运行时才知道的 pathspec 不是按路径拒");
  assert.ok(unknown.deleteGate, "判不出的 pathspec 要留 [delete-gate]");
  const dryRun = judgeBashCommand("git rm -n -r .", ws);
  assert.equal(dryRun.deny, undefined, "dry run 不删（既有结论）");
  assert.equal(dryRun.deleteGate, undefined, "dry run 也不该报未验证");

  // 真跑：根上的 `./*` 与 `*` 都被门拒，工作区文件一个不少（门在 spawn 之前就拒）
  mkdirSync(join(ws, "git-rm-sub"), { recursive: true });
  writeFileSync(join(ws, "git-rm-keep.ts"), "keep\n", "utf-8");
  writeFileSync(join(ws, "git-rm-sub", "deep.ts"), "deep\n", "utf-8");
  for (const cmd of ["git rm -r ./*", "git rm -r '*'"]) {
    const refused = await run(cmd);
    assert.equal(refused.success, false, `${cmd} 必须被拒：${refused.output}`);
    assert.equal(existsSync(join(ws, "git-rm-keep.ts")), true, `${cmd} 被拒后根下文件还在`);
    assert.equal(existsSync(join(ws, "git-rm-sub", "deep.ts")), true, `${cmd} 被拒后子目录文件还在`);
  }
  // 真跑：具体子目录的 git rm 照旧放行，并真的删掉
  const removed = await runIn("git rm -r src");
  assert.equal(removed.success, true, `git rm -r src 应放行：${removed.error || removed.output}`);
  assert.equal(existsSync(join(repo, "src", "deep.ts")), false, "放行的 git rm -r src 真的删掉了子目录里的文件");
  assert.equal(existsSync(join(repo, "keep.ts")), true, "只删了 src，仓库根下文件未受影响");
});

test("#138 git rm --pathspec-from-file：目标列表在文件里 → 至少是未验证，不是空操作", async () => {
  const repo = join(ws, "git-pathspec-file");
  mkdirSync(repo, { recursive: true });
  const runIn = (command: string) => bashTool.execute({ command, cwd: repo, timeout: 20_000 }, {});
  writeFileSync(join(repo, "listed.ts"), "listed\n", "utf-8");
  writeFileSync(join(repo, "paths.txt"), "listed.ts\n", "utf-8");
  const init = await runIn("git init -q && git add listed.ts && git -c user.name=t -c user.email=t@example.invalid commit -qm base");
  assert.equal(init.success, true, `git init/commit 失败：${init.error || init.output}`);

  for (const cmd of [
    "git rm -r --pathspec-from-file=paths.txt",
    "git rm -r --pathspec-from-file paths.txt --pathspec-file-nul",
  ]) {
    const v = judgeBashCommand(cmd, repo);
    assert.equal(v.deny, undefined, `${cmd} 不是「按路径判过所以拒」，而是「看不见所以未验证」`);
    assert.ok(v.deleteGate, `${cmd} 必须留 [delete-gate] 行`);
    assert.match(String(v.deleteGate), /--pathspec-from-file/, `${cmd} 要说清目标列表来自哪个选项`);
  }
  // 真跑：文件确实被删 —— 正因如此，静默放行才是问题
  const removed = await runIn("git rm --pathspec-from-file=paths.txt");
  assert.equal(removed.success, true, `未被拒的命令要能跑：${removed.error || removed.output}`);
  assert.equal(existsSync(join(repo, "listed.ts")), false, "pathspec 文件里的文件真的被删掉了");
  assert.match(String(removed.output), /\[delete-gate/, `输出第一行要有未验证提示：${removed.output}`);

  // restore / checkout：操作数为空，但仍要出可见性提示
  for (const cmd of ["git restore --pathspec-from-file=paths.txt", "git restore --pathspec-from-file paths.txt"]) {
    const gaps = analyzeBashPaths(cmd, ws).gaps;
    assert.equal(gaps.length, 1, `${cmd} 要恰好一行可见性提示：${JSON.stringify(gaps)}`);
    assert.match(gaps[0], /^git restore/, cmd);
  }
  for (const cmd of ["git checkout --pathspec-from-file=paths.txt", "git checkout --pathspec-from-file paths.txt"]) {
    const gaps = analyzeBashPaths(cmd, ws).gaps;
    assert.equal(gaps.length, 1, `${cmd} 要恰好一行可见性提示：${JSON.stringify(gaps)}`);
    assert.match(gaps[0], /^git checkout/, cmd);
  }
  // 既有结论不变：只动索引的 restore 仍不提示
  assert.deepEqual(analyzeBashPaths("git restore --staged --pathspec-from-file=paths.txt", ws).gaps, []);
});

test("#138 git checkout 的裸文件名路径形态：--ours/--theirs 与双操作数都算路径", async () => {
  for (const cmd of [
    "git checkout --ours README",
    "git checkout --theirs README",
    "git checkout HEAD README",
    "git checkout --ours src/README",
    "git checkout HEAD --ours README",
  ]) {
    const gaps = analyzeBashPaths(cmd, ws).gaps;
    assert.equal(gaps.length, 1, `${cmd} 是路径操作，要恰好一行提示：${JSON.stringify(gaps)}`);
    assert.match(gaps[0], /^git checkout/, cmd);
    assert.equal(judgeBashCommand(cmd, ws).deny, undefined, `${cmd} 只提示不拒`);
  }
  // 既有结论不变：单个裸词是分支，-b 的取值也是分支
  for (const cmd of ["git checkout main", "git checkout -b feat", "git checkout -B feat main"]) {
    assert.deepEqual(analyzeBashPaths(cmd, ws).gaps, [], `${cmd} 不该提示`);
  }
  // 真跑：`git checkout HEAD <裸文件名>` 确实丢弃未提交改动，提示要出现
  const repo = join(ws, "git-checkout-bare");
  mkdirSync(repo, { recursive: true });
  const runIn = (command: string) => bashTool.execute({ command, cwd: repo, timeout: 20_000 }, {});
  writeFileSync(join(repo, "README"), "base\n", "utf-8");
  const init = await runIn("git init -q && git add README && git -c user.name=t -c user.email=t@example.invalid commit -qm base");
  assert.equal(init.success, true, `git init/commit 失败：${init.error || init.output}`);
  writeFileSync(join(repo, "README"), "MODIFIED\n", "utf-8");
  const restored = await runIn("git checkout HEAD README");
  assert.equal(restored.success, true, `git checkout HEAD README 只提示、不该被拦：${restored.error || restored.output}`);
  assert.equal(readFileSync(join(repo, "README"), "utf-8").replace(/\r\n/g, "\n"), "base\n", "未提交改动被丢弃 —— 正是要提示的那件事");
  assert.match(String(restored.output), /git checkout/, `输出里要有那条提示：${restored.output}`);
});

test("#138 git 的 -C 按顺序累积、--work-tree 与 -C 同等处理", () => {
  // `git -C a -C b` 的基准是 a/b，不是 b
  assert.deepEqual(
    analyzeBashPaths("git -C a -C b rm -r .", ws).targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "a", "b")],
  );
  assert.deepEqual(
    analyzeBashPaths("git -C a -C b rm -r *", ws).targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "a", "b")],
  );
  // git clean 的基准目录同样累积
  assert.deepEqual(
    analyzeBashPaths("git -C a -C b clean -fdx", ws).targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "a", "b")],
  );
  // 累积出来落在工作区外 → 拒（只记最后一个 -C 时这里会被读成工作区内的 `b`）
  assert.match(String(judgeBashCommand("git -C .. -C .. rm -r .", ws).deny), /工作区外/);
  // --work-tree 与 -C 同等处理：相对 pathspec 读自那棵树，不再按命令自身 cwd 判
  assert.deepEqual(
    analyzeBashPaths("git --work-tree=sub rm -r src", ws).targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "sub", "src")],
  );
  assert.match(String(judgeBashCommand("git --work-tree=../../ rm -r .", ws).deny), /工作区外/);
  // 两者同时出现时按出现顺序累积
  assert.deepEqual(
    analyzeBashPaths("git -C a --work-tree=b rm -r .", ws).targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "a", "b")],
  );
  // 绝对路径替换累积结果，与 git 一致
  assert.deepEqual(
    analyzeBashPaths(`git -C a -C ${join(ws, "b").replace(/\\/g, "/")} rm -r .`, ws)
      .targets.filter((t) => t.kind === "delete").map((t) => t.path),
    [join(ws, "b")],
  );
});

// ---------------------------------------------------------------------------
// #112 组 1 —— find -exec 不再被误标成 -delete（文案级，判定不变）
// ---------------------------------------------------------------------------
test("#112 find 只有 -exec 时不再多报一条 -delete 缺口", () => {
  for (const cmd of [
    "find build -exec rm {} +",
    "find build -maxdepth 1 -exec rm {} +",
    "find build -name '*.tmp' -print -exec rm {} +",
    "find build -exec ls {} +",
  ]) {
    const gaps = analyzeBashPaths(cmd, ws).gaps;
    assert.equal(gaps.length, 1, `${cmd} 只该有一条缺口：${JSON.stringify(gaps)}`);
    assert.match(gaps[0], /^find -exec/, `${cmd} → ${gaps[0]}`);
    assert.doesNotMatch(gaps[0], /find -delete/, `${cmd} 命令行上没有 -delete，不许声称有它`);
  }
  // 真有 own -delete 的仍报两条，且 -delete 那条还在
  const both = analyzeBashPaths("find build -delete -exec rm {} +", ws).gaps;
  assert.equal(both.length, 2, JSON.stringify(both));
  assert.ok(both.some((g) => /^find -delete/.test(g)), "有 own -delete 就要报它");
  assert.ok(both.some((g) => /^find -exec/.test(g)));
  // 判定不变：-exec 删除仍按起始目录过删除门
  assert.match(String(judgeBashCommand("find node_modules -exec rm {} +", ws).deny), /受保护删除目标（node_modules）/);
});
