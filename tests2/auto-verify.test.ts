// =============================================================================
// auto-verify：写文件后 spawn tsc 的自修复反馈回路
//
// 用一个**临时 fixture 项目**验证：通过 / 失败 / 超时 / 输出截断 / 没得可验。
// fixture 里放一个真的会被 auto-verify spawn 的 node_modules/typescript/bin/tsc
// （JS 脚本，由 `node "<tsc>" --noEmit"` 执行），不 mock child_process。
//
// auto-verify 有 8s 记忆化防抖（模块级 lastVerifyAt）；这里用受控的 Date.now
// 推进时钟，让每个用例都能真的跑一次校验。
// =============================================================================

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { autoVerify, shouldVerify } from "../src/verify/auto-verify.js";

// ---- controlled clock for the debounce --------------------------------------

const realDateNow = Date.now;
let clock = 1_800_000_000_000;
Date.now = () => clock;
const tick = (ms = 10_000): void => { clock += ms; };

after(() => { Date.now = realDateNow; });

// ---- fixture ----------------------------------------------------------------

type TscMode = "pass" | "fail20" | "noise" | "marker" | "slow" | "none";

const SCRIPTS: Record<Exclude<TscMode, "none">, string> = {
  pass: "console.log('tsc clean'); process.exit(0);",
  fail20:
    "for (let i = 1; i <= 20; i++) { console.log('src/f' + i + '.ts(' + i + ',1): error TS2322: boom ' + i); } process.exit(1);",
  noise:
    "console.log('some warning: not a compile error');" +
    "console.log('src/a.ts(1,1): error TS1001: alpha');" +
    "console.log('note: ignore this');" +
    "console.log('src/b.ts(2,2): error TS1002: beta');" +
    "process.exit(1);",
  marker:
    "require('fs').writeFileSync('TSC-WAS-SPAWNED', 'yes'); process.exit(0);",
  // 比 auto-verify 写死的 30s 超时略长：exec 到点会杀 shell；脚本自行退出兜底，
  // 防止 Windows 上 grandchild 继续持有 stdout 导致回调迟迟不来。
  slow: "setTimeout(function () { process.exit(1); }, 31000);",
};

interface Fixture {
  dir: string;
  marker: string;
}

function makeProject(mode: TscMode): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "ouro-auto-verify-"));
  const marker = join(dir, "TSC-WAS-SPAWNED");
  if (mode !== "none") {
    const binDir = join(dir, "node_modules", "typescript", "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "tsc"), SCRIPTS[mode], "utf-8");
  }
  return { dir, marker };
}

function cleanup(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// ---- tests ------------------------------------------------------------------

test("shouldVerify: 只认源码扩展名（大小写不敏感）", () => {
  for (const f of ["a.ts", "b.tsx", "c.js", "d.jsx", "e.py", "f.rs", "g.go", "h.kt", "i.java", "J.TS"]) {
    assert.strictEqual(shouldVerify(f), true, f);
  }
  for (const f of ["README.md", "package.json", "x.yaml", "noext", "a.ts.bak"]) {
    assert.strictEqual(shouldVerify(f), false, f);
  }
});

test("没有源码文件 → 不跑校验、不 spawn tsc", async () => {
  const f = makeProject("marker");
  tick();
  try {
    const r = await autoVerify(f.dir, ["README.md", "config.yaml"]);
    assert.deepStrictEqual(r, { ran: false, pass: true, summary: "", errors: [] });
    assert.strictEqual(existsSync(f.marker), false, "没有源码就不该启动校验器");
  } finally {
    cleanup(f.dir);
  }
});

test("防抖：8s 内重复调用直接跳过；过了窗口才会再跑", async () => {
  const f = makeProject("pass");
  try {
    tick();
    const first = await autoVerify(f.dir, ["src/a.ts"]);
    assert.strictEqual(first.ran, true);
    assert.strictEqual(first.pass, true);

    // 时钟不动 → 仍在防抖窗口
    const skipped = await autoVerify(f.dir, ["src/b.ts"]);
    assert.deepStrictEqual(skipped, { ran: false, pass: true, summary: "", errors: [] });

    tick(8_001);
    const again = await autoVerify(f.dir, ["src/c.ts"]);
    assert.strictEqual(again.ran, true);
    assert.strictEqual(again.pass, true);
  } finally {
    cleanup(f.dir);
  }
});

test("通过路径：tsc 退出 0 → ran/pass 且摘要带编辑文件数", async () => {
  const f = makeProject("pass");
  tick();
  try {
    const r = await autoVerify(f.dir, ["src/a.ts", "src/b.tsx", "notes.md"]);
    assert.strictEqual(r.ran, true);
    assert.strictEqual(r.pass, true);
    assert.match(r.summary, /TypeScript compiles clean/);
    assert.match(r.summary, /2 file\(s\) edited/);
    assert.deepStrictEqual(r.errors, []);
  } finally {
    cleanup(f.dir);
  }
});

test("失败路径 + 输出截断：只留前 15 条 `error TSxxxx`，摘要点名出错文件", async () => {
  const f = makeProject("fail20");
  tick();
  try {
    const r = await autoVerify(f.dir, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
    assert.strictEqual(r.ran, true);
    assert.strictEqual(r.pass, false);
    assert.match(r.summary, /TypeScript check FAILED/);
    assert.match(r.summary, /src\/a\.ts, src\/b\.ts, src\/c\.ts/);
    assert.strictEqual(r.errors.length, 15, "错误行必须截断到 15 条");
    for (const e of r.errors) assert.match(e, /error TS\d+/);
    assert.ok(!r.errors.join("\n").includes("f16.ts"), "第 16 条起应被截掉");
  } finally {
    cleanup(f.dir);
  }
});

test("失败路径：非 TS 错误噪声被过滤，只回传真正的编译错误行", async () => {
  const f = makeProject("noise");
  tick();
  try {
    const r = await autoVerify(f.dir, ["src/a.ts"]);
    assert.strictEqual(r.ran, true);
    assert.strictEqual(r.pass, false);
    assert.deepStrictEqual(r.errors, [
      "src/a.ts(1,1): error TS1001: alpha",
      "src/b.ts(2,2): error TS1002: beta",
    ]);
  } finally {
    cleanup(f.dir);
  }
});

test("没有 tsc 时回退到 package.json 的 lint 脚本（失败也要报 pass=false）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-auto-lint-"));
  tick();
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "lint-fixture", version: "1.0.0", scripts: { lint: "node lint.js" } }),
      "utf-8",
    );
    writeFileSync(
      join(dir, "lint.js"),
      "console.log('lint error: bad thing'); console.log('warning: something else'); process.exit(1);",
      "utf-8",
    );

    const r = await autoVerify(dir, ["src/a.ts"]);
    assert.strictEqual(r.ran, true);
    assert.strictEqual(r.pass, false);
    assert.match(r.summary, /lint FAILED/);
    assert.ok(r.errors.some((e) => /lint error: bad thing/.test(e)), `实际 errors=${JSON.stringify(r.errors)}`);
  } finally {
    cleanup(dir);
  }
});

test("既没有 tsc 也没有 lint → ran=false（校验器缺席不等于代码有错）", async () => {
  const f = makeProject("none");
  tick();
  try {
    const r = await autoVerify(f.dir, ["src/a.ts"]);
    assert.deepStrictEqual(r, { ran: false, pass: true, summary: "", errors: [] });
  } finally {
    cleanup(f.dir);
  }
});

// 真实的 30s 超时路径：auto-verify 的 runCheck 写死 30_000ms，fixture 的 tsc
// 故意挂到 31s。这条用例会占用一次真实的 ~30s，但它是唯一能证明“校验器挂死
// 不会被当成通过、也不会把超时崩成异常”的方式。
test("超时路径：tsc 挂死 → 30s 后按失败返回（不是 pass，也不抛异常）", { timeout: 120_000 }, async () => {
  const f = makeProject("slow");
  tick();
  const started = performance.now();
  try {
    const r = await autoVerify(f.dir, ["src/a.ts"]);
    const elapsed = performance.now() - started;
    assert.strictEqual(r.ran, true, "确实启动了校验器");
    assert.strictEqual(r.pass, false, "超时不能算通过");
    assert.match(r.summary, /TypeScript check FAILED/);
    assert.ok(Array.isArray(r.errors));
    assert.ok(elapsed >= 29_000, `exec 的 30s 超时应该触发，实际只用了 ${Math.round(elapsed)}ms`);
    assert.ok(elapsed <= 90_000, `超时后退出的耗时异常：${Math.round(elapsed)}ms`);
  } finally {
    cleanup(f.dir);
  }
});
