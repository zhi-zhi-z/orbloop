// Semantic command action table: path-aware recursive-delete risk + precise
// write-intent gate for snapshots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeCommandActions, commandWriteIntent, commandSnapshotMode, readFindDelete, scanDeleteTargets } from "../src/security/command-actions.js";
import { BashSandbox } from "../src/virtualization/bash-sandbox.js";
import { commandMayWrite } from "../src/session/file-index.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig } from "../src/security/paths.js";

const base = mkdtempSync(join(tmpdir(), "ouro-actions-"));
const ws = join(base, "ws");
const home = join(base, "home");
const allowed = join(base, "allowed");
const outside = join(base, "outside");
for (const d of [ws, home, allowed, outside, join(ws, "src")]) mkdirSync(d, { recursive: true });
_resetSecurityPathsConfigForTest();
setSecurityPathsConfig({ workspaceRoot: ws, allowedWritePaths: [allowed] });
const ctx = { workspaceRoot: ws, cwd: ws, home };
const cls = (cmd: string, cwd = ws) => analyzeCommandActions(cmd, { ...ctx, cwd });

test("recursive delete path risk: inside workspace/allowed = caution; home/outside/system/sensitive = dangerous", () => {
  for (const cmd of ["rm -rf build", "rm -rf ./build", "rm -rf .", "Remove-Item -Recurse -Force .\\tmp", "ri -r -fo .\\tmp", "rd /s /q .\\tmp", "del /f /s /q .\\tmp", "find . -name x -delete"]) {
    const r = cls(cmd);
    assert.equal(r.dangerous, undefined, `should not be dangerous: ${cmd} (${r.dangerous})`);
    assert.ok(r.caution, `should be caution: ${cmd}`);
  }
  for (const cmd of [
    "rm -rf ~/foo", `rm -rf "${home}/foo"`, "rm -rf ../outside/x", `rm -rf "${outside}/x"`,
    'rm -rf "$UNKNOWN/x"', "Remove-Item -Recurse -Force $env:USERPROFILE", "find ~ -delete",
    "echo x | xargs rm -rf", "bash -c 'rm -rf ~/foo'", "powershell -Command \"Remove-Item -Recurse -Force C:\\Users\"",
    "rm -rf /", "rm -rf /etc/foo",
  ]) {
    assert.ok(cls(cmd).dangerous, `should be dangerous: ${cmd}`);
  }
  // Explicit allowed write root keeps caution semantics.
  const allowedRisk = cls(`rm -rf "${allowed}/cache"`);
  assert.equal(allowedRisk.dangerous, undefined);
  assert.ok(allowedRisk.caution);
});

test("recursive delete follows cd/cwd and wrapper chains; benign commands stay safe", () => {
  assert.ok(cls("cd .. && rm -rf outside/x").dangerous, "cd to parent then relative delete escapes workspace");
  assert.equal(cls("cd src && rm -rf build").dangerous, undefined, "cd inside workspace stays inside");
  assert.ok(cls("cd src && rm -rf build").caution);
  const sb = new BashSandbox(ws);
  assert.equal(sb.classifyCommand("rm -rf target", ws).class, "caution");
  assert.equal(sb.classifyCommand("rm -rf target", join(base, "outside")).class, "dangerous", "cwd outside workspace must escalate");
  for (const cmd of ["echo hi", 'echo "a > b"', "ls 2>&1", "git status", "npm test", "Remove-Item .\\tmp.txt"]) {
    assert.equal(cls(cmd).dangerous, undefined, cmd);
    assert.equal(cls(cmd).caution, undefined, cmd);
  }
});

test("write-intent gate: read-only scripts/tests skip snapshots; builds/interpreters/git writes scan", () => {
  const skip = ["npm test", "npm run test", "npm run lint", "npm run typecheck", "tsc --noEmit", "git status", "git diff", "ls -la", "echo hi", 'echo "a > b"', "cat a.txt", "ffprobe x.mp4", "node --version", "python --version", "sed -n 1p f.txt"];
  for (const cmd of skip) {
    assert.equal(commandWriteIntent(cmd), "none", cmd);
    assert.equal(commandMayWrite(cmd), false, cmd);
  }
  const scan = ["echo hi > out.txt", "npm run build", "npm install", "npm ci", "git checkout main", "git restore .", "git mv a b", "mv a b", "Move-Item a b", "ren a b", "rename a b", "Rename-Item a b", 'node -e "console.log(1)"', "python gen.py out.png", "ffmpeg -i in.png out.webp", "cp a b", "touch x", "tsc", "curl -o x https://example.invalid", "npm run custom-script", "mkdir tmp", "rm x", "rm -rf build", "chmod 600 f", "find . -name x -delete"];
  for (const cmd of scan) {
    assert.notEqual(commandWriteIntent(cmd), "none", cmd);
    assert.equal(commandMayWrite(cmd), true, cmd);
  }
});

test("snapshot mode: known outputs skip scan, opaque writers post-only, mtime-preserving before/after", () => {
  assert.equal(commandSnapshotMode("echo hi > out.txt"), "none", "redirect target is registered by registerBashCommand");
  assert.equal(commandSnapshotMode("cp a b"), "none");
  assert.equal(commandSnapshotMode("mv a b"), "before-after", "moving removes the source path — post-only cannot see deletes");
  assert.equal(commandSnapshotMode("Move-Item a b"), "before-after");
  assert.equal(commandSnapshotMode("ren a b"), "before-after");
  assert.equal(commandSnapshotMode("rename a b"), "before-after");
  assert.equal(commandSnapshotMode("Rename-Item a b"), "before-after");
  assert.equal(commandSnapshotMode("git mv a b"), "before-after");
  assert.equal(commandSnapshotMode("touch x"), "none");
  assert.equal(commandSnapshotMode("ffmpeg -i in.png out.webp"), "none");
  assert.equal(commandSnapshotMode("npm test"), "none");
  assert.equal(commandSnapshotMode("rm -rf build"), "before-after", "deletes need a pre-snapshot to see removed files");
  assert.equal(commandSnapshotMode("rm x"), "before-after");
  assert.equal(commandSnapshotMode("chmod 600 f"), "post-only");
  assert.equal(commandSnapshotMode("mkdir tmp"), "post-only");
  assert.equal(commandSnapshotMode("find . -name x -delete"), "before-after");
  assert.equal(commandSnapshotMode("node gen.js"), "post-only");
  assert.equal(commandSnapshotMode("python gen.py"), "post-only");
  assert.equal(commandSnapshotMode("npm run build"), "post-only");
  assert.equal(commandSnapshotMode("git checkout main"), "before-after", "checkout can remove/replace tracked files");
  assert.equal(commandSnapshotMode("sed -i s/a/b/ f"), "post-only");
  assert.equal(commandSnapshotMode("cp *.txt dir"), "post-only");
  assert.equal(commandSnapshotMode("tar -x -f a.tar"), "before-after");
  assert.equal(commandSnapshotMode("unzip a.zip"), "before-after");
  assert.equal(commandSnapshotMode("cp -p *.txt dir"), "before-after");
  assert.equal(commandSnapshotMode("echo $(date) > out"), "before-after");
});

test("#112 delete-target scan: 通配符前缀 / git clean / 非递归删除都抽得到", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  assert.deepEqual(scan("rm -rf node_modules/*").targets.map((t) => [t.path, t.glob, t.matchesAll]), [
    [join(ws, "node_modules"), true, true],
  ]);
  assert.deepEqual(scan("rm -rf *").targets.map((t) => [t.path, t.matchesAll]), [[ws, true]], "放开型通配符指向工作区根");
  assert.deepEqual(scan("rm -rf */").targets.map((t) => t.path), [ws], "目录级通配符同样指向根，不能跳过");
  assert.deepEqual(scan("rm -rf *modules").targets.map((t) => t.path), [join(ws, "node_modules")], "前导 * 能落到受保护名");
  assert.deepEqual(scan("rm -rf [a-z]*").targets.map((t) => t.path), [join(ws, "node_modules")], "字符类也能落到受保护名");
  assert.deepEqual(scan("rm -rf packages/*/node_modules").targets.map((t) => t.path), [join(ws, "packages", "node_modules")], "受保护名不在最后一段也算");
  assert.deepEqual(scan("rm -f *.log").targets, [], "根下收窄型通配符没有要判的删除目标");
  assert.deepEqual(scan("rm -rf dist/*").targets.map((t) => [t.path, t.matchesAll]), [[join(ws, "dist"), true]]);
  assert.deepEqual(scan("rm -rf .env*").targets.map((t) => t.path), [join(ws, ".env")], "按可能匹配的受保护名判");
  assert.deepEqual(scan("git clean -fdx").targets.map((t) => [t.verb, t.path, t.recursive]), [["git clean", ws, true]]);
  assert.deepEqual(scan("git clean -nd").targets, [], "dry-run 不算删除");
  assert.deepEqual(scan("git clean -fd src").targets.map((t) => t.path), [join(ws, "src")]);
  // 非递归删除同样是删除（风险表不升级，删除门要判）
  assert.deepEqual(scan("rm .env").targets.map((t) => [t.path, t.recursive]), [[join(ws, ".env"), false]]);
  assert.equal(cls("rm .env").dangerous, undefined);
  // 运行时才产生的目标只报「未验证」，不进目标清单
  const unknown = scan('rm -rf "$UNKNOWN/x"');
  assert.deepEqual(unknown.targets, []);
  assert.equal(unknown.unverified.length, 1);
});

test("#138 git rm 的 pathspec 走同一份删除账本：通配符与受保护名都按 rm 判", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // `./*`、`*` 在根上就是「根下全部」：字面读法把它们当成叫 `*` 的文件，绕过了根拒绝
  assert.deepEqual(scan("git rm -r ./*").targets.map((t) => [t.verb, t.path, t.matchesAll]), [["git rm", ws, true]]);
  assert.deepEqual(scan("git rm -r '*'").targets.map((t) => [t.path, t.matchesAll]), [[ws, true]]);
  // git 的 pathspec 通配符跨目录（`*.ts` 连 src/deep.ts 一起删），所以根级「收窄」不算收窄
  assert.deepEqual(scan("git rm -r '*.ts'").targets.map((t) => t.path), [ws], "一个段的 pattern 不是根下自己的文件");
  assert.deepEqual(scan("git rm -r *modules").targets.map((t) => t.path), [join(ws, "node_modules")], "受保护名同 rm");
  assert.deepEqual(scan("git rm -r .git/*").targets.map((t) => t.path), [join(ws, ".git")]);
  assert.deepEqual(scan("git rm -r .env*").targets.map((t) => t.path), [join(ws, ".env")]);
  // 具体文件/子目录仍按路径判，非递归
  assert.deepEqual(scan("git rm old.ts").targets.map((t) => [t.path, t.recursive]), [[join(ws, "old.ts"), false]]);
  assert.deepEqual(scan("git rm -r src").targets.map((t) => [t.path, t.recursive]), [[join(ws, "src"), true]]);
  assert.deepEqual(scan("git rm -f src").targets.map((t) => t.path), [join(ws, "src")], "-f 只是跳过索引检查");
  // 既有结论不变：--cached 只动索引，-n/--dry-run 什么都不删，无 pathspec 等于 git 自己报错
  assert.deepEqual(scan("git rm --cached .").targets, []);
  assert.deepEqual(scan("git rm -n -r .").targets, []);
  assert.deepEqual(scan("git rm").targets, []);
  // --pathspec-from-file：目标列表在文件里，命令行上什么都没有 → 未验证，而不是 0 目标 0 缺口
  const fromFile = scan("git rm -r --pathspec-from-file=paths.txt");
  assert.deepEqual(fromFile.targets, []);
  assert.equal(fromFile.unverified.length, 1, "至少留一条未验证");
  assert.match(fromFile.unverified[0], /--pathspec-from-file/);
  assert.equal(scan("git rm -r --pathspec-from-file paths.txt --pathspec-file-nul").unverified.length, 1);
  // 风险表吃同一份 spec：递归的 git rm 与 `rm -r` 同一档，具体文件不升级
  assert.ok(cls("git rm -r src").caution, "递归删除仍进风险表");
  assert.equal(cls("git rm src/app.ts").caution, undefined);
  assert.ok(cls("git rm -r ../outside").dangerous, "工作区外仍是 dangerous");
});

test("#125 find -exec 删除：操作数进抽取，classifier 仍只管递归删除", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // 非递归的内层 rm 也当删除：起始目录是命令行上唯一可判的事实。
  assert.deepEqual(scan("find node_modules -exec rm {} +").targets.map((t) => [t.verb, t.path, t.recursive]), [
    ["find", join(ws, "node_modules"), false],
  ]);
  assert.deepEqual(scan("find build -exec rm {} +").targets.map((t) => t.path), [join(ws, "build")]);
  assert.deepEqual(scan("find -L build -exec rm {} +").targets.map((t) => t.path), [join(ws, "build")], "#127：全局选项不是起始目录");
  assert.deepEqual(scan("find node_modules -exec echo {} \\; -exec rm {} +").targets.map((t) => t.path), [join(ws, "node_modules")], "#127：第二个 -exec 才是删除子句");
  assert.deepEqual(scan("find . -exec rm {} +").targets.map((t) => t.path), [ws], "起始目录是工作区根时同样要判");
  // -exec 里不是删除动词的，一条删除目标都不该有
  assert.deepEqual(scan("find src -type f -exec grep -l todo {} \\;").targets, []);
  assert.deepEqual(scan("find src -type f -exec cp {} /tmp \\;").targets, []);

  // classifier 的职责没变：非递归 find -exec 不是 dangerous/caution（否则等于新增审批）
  for (const cmd of ["find build -exec rm {} +", "find . -exec rm {} +", 'find . -name "*.tmp" -exec rm {} +']) {
    const r = cls(cmd);
    assert.equal(r.dangerous, undefined, `${cmd} 不许升级成 dangerous`);
    assert.equal(r.caution, undefined, `${cmd} 不许升级成 caution`);
    assert.notEqual(r.writeIntent, "none", `${cmd} 仍然是写意图（快照口径不变）`);
  }
  // 递归内层维持原判：危险判定来自 classifier，不是删除门
  for (const cmd of ["find build -exec rm -rf {} +", "find . -exec rm -r {} +"]) {
    assert.match(String(cls(cmd).dangerous || ""), /recursive delete \(find\)/, cmd);
  }
});

// #112 组 1：PowerShell 表达式操作数的 caution 文案不再打印表达式碎片。
// 只改文案 —— 判定仍是 caution（不升 dangerous），表达式那部分照旧由删除门
// 报「未验证」。
test("#112 表达式删除的 caution 不再打印 `(Join-Path` / `(Get-Location)` / `dist` 碎片", () => {
  const expr = 'powershell -Command "Remove-Item -Path (Join-Path (Get-Location) dist) -Recurse -Force"';
  const r = cls(expr);
  assert.equal(r.dangerous, undefined, "本批不改判定：仍是 caution");
  assert.ok(r.caution, "仍是 caution");
  assert.doesNotMatch(String(r.caution), /Join-Path|Get-Location|dist/, `不许把碎片写成已判路径：${r.caution}`);
  assert.match(String(r.caution), /recursive delete \(remove-item\) inside workspace/, "保留哪一类删除哪一档");
  // 字面操作数照旧逐个列出（不是把所有 PowerShell 删除都变成一句话）
  assert.match(String(cls('powershell -Command "Remove-Item -Recurse -Force dist"').caution), new RegExp(`inside workspace: .*dist`));
  // 逗号数组里混着表达式时同样不打印碎片
  const mixed = cls('powershell -Command "Remove-Item -Recurse -Force (Join-Path \'sub\' \'x\'),node_modules"');
  assert.doesNotMatch(String(mixed.caution || mixed.dangerous), /Join-Path|x\)/, `${mixed.caution || mixed.dangerous}`);
});

test("#125 第二步 find 的 -name/-iname 只在 -maxdepth 1 + 纯合取时按 <起始目录>/<模式> 当操作数", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // scoped：表达式把选择范围限制为起始目录的直接子项，模式就是那个词。
  // 口径 C：`*.tmp` 能命中 `.env.tmp` → 仍抽出来，但带上 envWildcard（需确认）
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.tmp" -delete').targets.map((t) => [t.raw, t.envWildcard, t.prefixOnly]), [
    ["./*.tmp", ".env.tmp", true],
  ], "根下收窄型模式不再是静默放行：能落到 .env.* 的转需确认");
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.tmp" -exec rm {} +').targets.map((t) => t.envWildcard), [".env.tmp"]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "report-*" -delete').targets, [], "碰不到 .env. 的收窄型模式仍没有要判的操作数");
  assert.deepEqual(scan('find . -maxdepth 1 -iname ".ENV*" -delete').targets.map((t) => t.path), [join(ws, ".env")], "-iname 大小写不敏感");
  assert.deepEqual(scan('find . -maxdepth 1 -name "*" -delete').targets.map((t) => [t.path, t.matchesAll]), [[ws, true]], "放开型模式仍指向根");
  assert.deepEqual(scan("find ./ ./ -maxdepth 1 -name '.env*' -delete").targets.map((t) => t.raw), ["./.env*"], "同一个起始目录/模式只留一个操作数");
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.tmp" -delete').globs, [], "一个构造一条缺口，通配符不再重复记一笔");
  // 模式能落到受保护名上时照样抽得到（评审保留项）
  assert.deepEqual(scan('find . -name ".env*" -delete').targets.map((t) => [t.verb, t.raw, t.path, t.glob]), [
    ["find", "./.env*", join(ws, ".env"), true],
    ["find", ".", ws, false],
  ], "没有 -maxdepth 1：模式仍先判（精确拒绝），起始目录一起判");
  assert.deepEqual(scan("find . -name node_modules -delete").targets.map((t) => t.raw), ["./node_modules", "."]);
  // 模式读法不成立 → 起始目录也进操作数（`-name` 匹配任意深度）
  assert.deepEqual(scan('find src -name "*.tmp" -delete').targets.map((t) => [t.raw, t.path, t.glob, t.matchesAll]), [
    ["src/*.tmp", join(ws, "src"), true, false],
    ["src", join(ws, "src"), false, false],
  ], "子目录起始：模式 + 起始目录都判");
  for (const cmd of ["find . ! -name '*.keep' -delete", "find . -name '*.tmp' -o -delete", "find . -name '*.tmp' -path './node_modules/*' -delete"]) {
    // 表达式不纯 → 退回判起始目录；口径 C 下能落到 `.env.*` 的模式也会一起抽出来
    assert.ok(scan(cmd).targets.map((t) => t.raw).includes("."), `${cmd} 要判起始目录`);
  }
  assert.deepEqual(scan("find . -delete").targets.map((t) => t.path), [ws], "没写模式时仍是起始目录");
  // `-exec` 内层的 `-name` 不是 find 的谓词：整棵树都被删，只剩起始目录可判
  assert.deepEqual(scan("find . -exec echo -name '*.tmp' \\; -delete").targets.map((t) => t.raw), ["."]);
  assert.deepEqual(scan("find . -delete -exec echo -name '*.tmp' \\;").targets.map((t) => t.raw), ["."]);
  const dyn = scan('find . -name "$PAT" -delete');
  assert.deepEqual(dyn.targets, [], "读不出的模式不猜");
  assert.equal(dyn.unverified.length, 1);
  assert.match(dyn.unverified[0], /运行时/);
});

// PR #130 评审第二轮：① `-maxdepth` 取最后一个生效值（GNU find 的口径），先前
// 「出现过 1 就永远 scoped」让 `-maxdepth 1 -maxdepth 3` 被当成一级通配符；
// ② `.env.*` / `*.local` / `[.]env.local` / `?env.local` 落在 `deleteVerdict()`
// 保护的 `.env.` 前缀上，却一个都匹配不到裸的 `.env` —— 根因在 `guardedNameFor()`
// 这个共享读法（与 #112 同根），find 与 rm 一起收口。
test("#130 评审 重复 -maxdepth 与 `.env.` 前缀通配符：读法同 rm、同起始目录", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // ① 最后一个 -maxdepth 不是 1 → 退回判起始目录（模式那条不算 scoped 的词）；
  //    口径 C 下能落到 `.env.*` 的模式也会跟着抽出来（宽范围读法本来就有它）
  assert.deepEqual(scan("find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete").targets.map((t) => [t.raw, t.path]), [
    ["./*.yaml", ws],
    [".", ws],
  ], "生效值 3：按起始目录判（模式按口径 C 也抽出来）");
  assert.deepEqual(scan("find . -maxdepth 1 -name '*.yaml' -delete -maxdepth 5").targets.map((t) => t.raw), ["./*.yaml", "."]);
  assert.deepEqual(scan("find . -maxdepth 1 -maxdepth 3 -name '*.yaml' -delete").globs, [], "find 的缺口由自己那条承担");
  // 最后一个就是 1 → 仍是 scoped，但 `*.tmp` 能命中 `.env.tmp` → 需确认
  assert.deepEqual(scan("find . -maxdepth 3 -maxdepth 1 -name '*.tmp' -delete").targets.map((t) => [t.raw, t.envWildcard]), [
    ["./*.tmp", ".env.tmp"],
  ]);
  assert.deepEqual(scan("find . -maxdepth 01 -name '*.yaml' -delete").targets.map((t) => t.raw), ["./*.yaml", "."],
    "-maxdepth 01 不是那个词：不放宽");

  // ② `.env.` 前缀保护从模式侧也可见：按可能落到的受保护名判
  assert.deepEqual(scan('find . -maxdepth 1 -name ".env.*" -delete').targets.map((t) => [t.verb, t.raw, t.path]), [
    ["find", "./.env.*", join(ws, ".env")],
  ]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.local" -delete').targets.map((t) => t.path), [join(ws, ".env.local")]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "[.]env.local" -delete').targets.map((t) => t.path), [join(ws, ".env.local")]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "?env.local" -delete').targets.map((t) => t.path), [join(ws, ".env.local")]);
  assert.deepEqual(scan('find . -maxdepth 1 -iname "*.PRODUCTION" -delete').targets.map((t) => t.path), [join(ws, ".env.production")]);
  assert.deepEqual(scan("rm -f ./.env.*").targets.map((t) => [t.verb, t.raw, t.path, t.glob]), [
    ["rm", "./.env.*", join(ws, ".env"), true],
  ], "与 find 同一条读法：rm 也是受保护目标");
  // 普通清理不受影响（bash 的 `*` 不匹配点文件）
  assert.deepEqual(scan("rm -f *.log").targets, []);
  assert.deepEqual(scan("rm -f *.tmp").targets, [], "bash 的 `*` 不匹配点开头文件：仍没有要判的目标");
  assert.deepEqual(scan("rm -rf build/*").targets.map((t) => [t.path, t.matchesAll]), [[join(ws, "build"), true]]);
  // 口径 C：能落到 `.env.` 的 find 通配符抽成 envWildcard（需确认），`report-*` 不算
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.tmp" -delete').targets.map((t) => [t.raw, t.envWildcard, t.prefixOnly]), [
    ["./*.tmp", ".env.tmp", true],
  ]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.bak" -delete').targets.map((t) => t.envWildcard), [".env.bak"]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "*.old" -delete').targets.map((t) => t.envWildcard), [".env.old"]);
  assert.deepEqual(scan('find . -maxdepth 1 -name "report-*" -delete').targets, [], "`report-*` 碰不到 .env.*");
  assert.deepEqual(scan('powershell -Command "Remove-Item -Force *.bak"').targets.map((t) => [t.verb, t.envWildcard]), [
    ["remove-item", ".env.bak"],
  ], "PowerShell 通配符同样匹配点文件");
});

// PR #130 评审第三轮：`findExpressionWords()` 现在认「带一个参数的谓词」。`-name
// '-exec'` 是模式值（GNU find 允许，匹配名为 `-exec` 的文件），不是 exec 操作符；
// 旧读法把后半截表达式当内层 argv 吞掉，`scanDeleteTargets` 于是返回 targets: []。
test("#130 评审 模式值为 -exec/-execdir/-ok/-okdir 时删除目标照旧抽取", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  const cases: Array<[string, string]> = [
    ["find . -maxdepth 1 -name '-exec' -o -name '.env*' -delete", "./-exec"],
    ["find . -maxdepth 1 -iname '-execdir' -o -name '.env*' -delete", "./-execdir"],
    ["find . -maxdepth 1 -name '-ok' -o -name '.env*' -delete", "./-ok"],
    ["find . -maxdepth 1 -name '-okdir' -o -name '.env*' -delete", "./-okdir"],
  ];
  for (const [cmd, raw] of cases) {
    const t = scan(cmd).targets;
    assert.ok(t.some((x) => x.raw === raw), `${cmd} → ${JSON.stringify(t.map((x) => x.raw))}`);
    assert.ok(t.some((x) => x.path === join(ws, ".env")), `${cmd} 的 .env* 模式要抽出来`);
  }
  // `-delete` 本身也被认出来：scoped 读法下模式 `./-exec` 就是那个词
  assert.deepEqual(scan("find . -maxdepth 1 -name '-exec' -delete").targets.map((t) => [t.verb, t.raw]), [
    ["find", "./-exec"],
  ]);
  // 反向确认：`-o` 另一支的通配符不会被吞；表达式不纯 → 退回判起始目录
  // （口径 C 之下 `*.tmp` 自己也是要判的词，所以它排在最前）
  assert.deepEqual(scan("find . -maxdepth 1 -name '-ok' -o -name '*.tmp' -delete").targets.map((t) => [t.raw, t.envWildcard]),
    [["./-ok", undefined], ["./*.tmp", ".env.tmp"], [".", undefined]]);
  // `-exec` 处在操作符位置时口径不变：子句内容是内层命令的
  assert.deepEqual(scan("find build -exec rm {} +").targets.map((t) => t.raw), ["build"]);
});

// PR #130 评审第四轮：同一张元数表的另一半 —— `-fprint`/`-fprint0`/`-fls` 的参数是
// 「写到哪个文件」，`-fprintf` 是两个（FILE、FORMAT）。文件名写 `-exec` 完全合法
// （find 会写一个叫 `-exec` 的文件），旧表没有它们，后面的 `-delete` 又被当内层 argv
// 吞掉：门侧 targets: []，而 `find . -maxdepth 1 -fprint -exec -delete` 真跑会删掉
// `.env` 与 `a.txt`。
test("#130 评审 find 的文件输出动作先吃文件名，`-fprint -exec -delete` 不再吞掉 -delete", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // 与门里一致：readFindDelete() 吃的是起始目录之后的表达式词
  const read = (cmd: string) => readFindDelete(cmd.split(" ").slice(2));
  for (const cmd of [
    "find . -maxdepth 1 -fprint -exec -delete",
    "find . -fprint -exec -delete",
    "find . -maxdepth 1 -fprint0 -exec -delete",
    "find . -maxdepth 1 -fls -exec -delete",
    "find . -fprintf out -exec -delete",
  ]) {
    assert.equal(read(cmd).deletes, true, `${cmd} 的 -delete 要被识别`);
    assert.equal(read(cmd).exec, false, `${cmd} 里没有操作符位置的 -exec`);
    assert.ok(scan(cmd).targets.length > 0, `${cmd} 要有要判的目标`);
  }
  // `-fprintf` 一次吃两个词：FILE、FORMAT；两个位置上的 `-exec` 都是数据
  assert.equal(read("find . -maxdepth 1 -fprintf -exec out -delete").deletes, true, "FILE 位是 -exec，FORMAT 是 out");
  assert.equal(read("find . -maxdepth 1 -fprintf out -exec").deletes, false, "FORMAT 位的 -exec 不是操作符");
  assert.equal(read("find . -maxdepth 1 -fprintf -exec").exec, false, "FILE 位的 -exec 也不是");
  // 模式 + 文件输出动作：模式照旧读得到（`-fls` 不把模式带走），`-delete` 仍在
  assert.deepEqual(scan("find . -maxdepth 1 -name '*.tmp' -fls -exec -delete").targets.map((t) => [t.raw, t.envWildcard]), [
    ["./*.tmp", ".env.tmp"],
  ]);
  assert.deepEqual(scan("find . -maxdepth 1 -name '*.tmp' -fprint out -delete").targets.map((t) => [t.raw, t.envWildcard]), [
    ["./*.tmp", ".env.tmp"],
  ]);
  // 值就是 `-delete` 时那是文件名，find 不删 —— 门侧也不该凭空多一个删除
  assert.equal(read("find . -maxdepth 1 -fprint -delete").deletes, false);
  // `-newerXY` 的参照词（文件型 Y）同理，`-maxdepth` 的值也不再当操作符
  assert.equal(read("find . -maxdepth 1 -neweram -exec -delete").deletes, true);
  assert.equal(read("find . -maxdepth 1 -neweram -exec -delete").exec, false);
  assert.equal(read("find . -maxdepth 1 -fprintf out -delete").deletes, false, "FORMAT 位是 -delete：那是格式串");
});

test("#127 逗号拆分认引号：引号里是一个路径，引号外的顶层逗号才拆", () => {
  const scan = (cmd: string) => scanDeleteTargets(cmd, ctx);
  // 引号内的逗号是文件名字符：`'logs,node_modules'` 是一个目标，不再被拆开误拒
  const quoted = scan(`powershell -Command "Remove-Item -Recurse -Force 'logs,node_modules'"`);
  assert.deepEqual(quoted.targets.map((t) => [t.verb, t.raw, t.path]), [
    ["remove-item", "logs,node_modules", join(ws, "logs,node_modules")],
  ], "引号里是一个含逗号的字面路径");
  assert.deepEqual(quoted.unverified, [], "引号边界可读，不算未验证");
  assert.equal(cls(`powershell -Command "Remove-Item -Recurse -Force 'logs,node_modules'"`).dangerous, undefined);
  // 外层双引号（`\"…\"`）与 PowerShell 别名同判
  for (const cmd of [
    `powershell -Command "Remove-Item -Recurse -Force \\"logs,node_modules\\""`,
    `powershell -Command "rm -Recurse -Force 'logs,node_modules'"`,
  ]) {
    assert.deepEqual(scan(cmd).targets.map((t) => t.raw), ["logs,node_modules"], cmd);
  }
  // 引号外的顶层逗号仍是数组分隔符；引号里的那段原样留给路径判定
  assert.deepEqual(scan(`powershell -Command "Remove-Item -Recurse -Force 'logs,node_modules',build"`).targets.map((t) => t.raw), ["logs,node_modules", "build"]);
  assert.deepEqual(scan(`powershell -Command "Remove-Item -Recurse -Force build,node_modules"`).targets.map((t) => t.raw), ["build", "node_modules"], "无空格数组照旧拆");
  assert.deepEqual(scan(`powershell -Command "Remove-Item -Recurse -Force 'logs',node_modules"`).targets.map((t) => t.raw), ["logs", "node_modules"], "引号只护住自己那段");
  assert.deepEqual(scan(`powershell -Command "Remove-Item -Recurse -Force node_modules,'logs,node_modules'"`).targets.map((t) => t.raw), ["node_modules", "logs,node_modules"]);
  // 同一个词既带引号又裸写：引号边界复现不出来，按 fail-closed 照拆
  const ambiguous = scan(`powershell -Command "Remove-Item -Recurse -Force 'logs,node_modules' logs,node_modules"`);
  assert.ok(ambiguous.targets.some((t) => t.raw === "node_modules"), "拿不准时宁可照拆，不许静默放行");
});

test.after(() => {
  _resetSecurityPathsConfigForTest();
  try { rmSync(base, { recursive: true, force: true }); } catch {}
});
