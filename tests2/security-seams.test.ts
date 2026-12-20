// Security-seam regression tests: transcript user events, workspace realpath
// guards, protected metadata, git/search/grep/find argv safety, secret redaction.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const HOME = mkdtempSync(join(tmpdir(), "ouro-secseam-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
const { builtinTools, safeDecode } = await import("../src/tools/builtin-tools.js");
const { TranscriptWriter } = await import("../src/session/transcript.js");
const { _resetSecurityPathsConfigForTest, setSecurityPathsConfig, setSelectedWorkspace } = await import("../src/security/paths.js");

const tool = (fqn: string) => builtinTools.find((t: any) => t.fqn === fqn);

test("one USER_INPUT transcript event per turn (duplicate regression)", async () => {
  const path = join(HOME, "user-input.jsonl");
  const tw = new TranscriptWriter(path);
  seam.setTranscript(tw);
  seam.resetHistory();
  seam.setSessionId("user-input-test");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  const provider = { call: () => (async function* () { yield { type: "text_delta", delta: "ok" }; })() };
  seam.setDeps({
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
  await seam.queryLoop("first input");
  await seam.queryLoop("second input");
  tw.close();
  seam.setTranscript(null as any);
  const events = readFileSync(path, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const users = events.filter((e) => e.type === "USER_INPUT");
  assert.equal(users.length, 2, "one USER_INPUT per turn");
  assert.deepEqual(users.map((e) => e.payload?.text ?? e.text), ["first input", "second input"]);
});

test("workspace guard resolves junctions/symlinks and protects metadata", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-fsguard-"));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  mkdirSync(ws); mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET", "utf-8");
  let linked = false;
  try {
    if (process.platform === "win32") {
      execSync(`cmd /c mklink /J "${join(ws, "link")}" "${outside}"`, { stdio: "ignore" });
    } else {
      symlinkSync(outside, join(ws, "link"), "dir");
    }
    linked = true;
  } catch { /* junction/symlink unavailable in this environment */ }
  try {
    _resetSecurityPathsConfigForTest();
    setSecurityPathsConfig({ workspaceRoot: ws });
    setSelectedWorkspace(ws);
    const read = tool("ouroboros:read");
    const write = tool("ouroboros:write");
    const rm = tool("ouroboros:rm");
    const mkdir = tool("ouroboros:mkdir");

    if (linked) {
      const r1: any = await read.execute({ path: join(ws, "link", "secret.txt") }, {});
      assert.equal(r1.success, false, "read through junction must be denied");
      const r2: any = await write.execute({ path: join(ws, "link", "escaped.txt"), content: "ESCAPED" }, {});
      assert.equal(r2.success, false, "write through junction must be denied");
      assert.equal(existsSync(join(outside, "escaped.txt")), false);
    }

    for (const p of [join(ws, ".git", "config"), join(ws, ".ouroboros", "config.yaml"), join(ws, ".env"), join(ws, ".claude", "skills", "x", "SKILL.md")]) {
      mkdirSync(join(p, ".."), { recursive: true });
      const r: any = await write.execute({ path: p, content: "MUTATED" }, {});
      assert.equal(r.success, false, `protected write must be denied: ${p}`);
    }
    const scratch: any = await write.execute({ path: join(ws, ".ouroboros", "workspace", "ok.txt"), content: "scratch ok" }, {});
    assert.equal(scratch.success, true, ".ouroboros/workspace remains scratch-writable");

    mkdirSync(join(ws, ".git"), { recursive: true });
    const rCase: any = await rm.execute({ path: join(ws, ".GIT"), recursive: true }, {});
    assert.equal(rCase.success, false, "case-variant .GIT must be protected");
    const rRoot: any = await rm.execute({ path: ws, recursive: true }, {});
    assert.equal(rRoot.success, false, "workspace root must not be rm'd");
    const rTmp: any = await write.execute({ path: join(ws, "normal.txt"), content: "ok" }, {});
    assert.equal(rTmp.success, true, "normal workspace write still works");
  } finally {
    _resetSecurityPathsConfigForTest();
    try { if (linked) execSync(`cmd /c rmdir "${join(ws, "link")}"`, { stdio: "ignore" }); } catch {}
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("git/search/grep/find never execute shell metacharacters", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-inject-"));
  const marker = join(base, "PWNED.txt");
  writeFileSync(join(base, "sample.txt"), "alpha\nbeta\n", "utf-8");
  _resetSecurityPathsConfigForTest(); setSecurityPathsConfig({ workspaceRoot: base }); setSelectedWorkspace(base);
  try {
    const git = tool("ouroboros:git");
    const gitR: any = await git.execute({ subcommand: "status", args: `--short & echo PWNED > "${marker}"` }, {});
    assert.equal(existsSync(marker), false, "git args must not reach a shell");
    assert.equal(gitR.success, false, "git injection payload is not a valid read-only flag/path");

    for (const bad of [{ subcommand: "branch", args: "-D main" }, { subcommand: "config", args: "--global user.name x" }, { subcommand: "show", args: `--output="${marker}" HEAD` }]) {
      const r: any = await git.execute(bad, {});
      assert.equal(r.success, false, `git must reject ${bad.subcommand} ${bad.args}`);
    }
    const gitSafe: any = await git.execute({ subcommand: "status", args: "--short" }, {});
    assert.equal(gitSafe.success, true, "read-only git still works");

    const search = tool("ouroboros:search");
    const grep = tool("ouroboros:grep");
    const find = tool("ouroboros:find");
    const payload = `" & echo PWNED > "${marker}" & "`;
    await search.execute({ pattern: payload, path: base }, {});
    await grep.execute({ pattern: payload, path: join(base, "sample.txt") }, {});
    await find.execute({ path: base, name: payload }, {});
    assert.equal(existsSync(marker), false, "search/grep/find must not execute shell metacharacters");
    const s: any = await search.execute({ pattern: "alpha", path: base }, {});
    assert.equal(s.success, true);
    assert.ok(s.output.includes("sample.txt"), "pure-Node search still finds matches");
    const g: any = await grep.execute({ pattern: "alpha", path: join(base, "sample.txt") }, {});
    assert.equal(g.success, true);
    assert.ok(g.output.includes("alpha"), "pure-Node grep still finds matches");
    const f: any = await find.execute({ path: base, name: "*.txt" }, {});
    assert.equal(f.success, true);
    assert.ok(f.output.includes("sample.txt"), "pure-Node find still works");
  } finally { _resetSecurityPathsConfigForTest(); try { rmSync(base, { recursive: true, force: true }); } catch {} }
});

test("secret material is redacted/scrubbed from tool paths", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-redact-"));
  const envFile = join(base, ".env");
  writeFileSync(envFile, "DEEPSEEK_API_KEY=sk-1234567890abcdefghijklmnopqrstuvwx\n", "utf-8");
  const notesFile = join(base, "notes.txt");
  writeFileSync(notesFile, "DEEPSEEK_API_KEY=sk-1234567890abcdefghijklmnopqrstuvwx\n", "utf-8");
  const exampleFile = join(base, ".env.example");
  writeFileSync(exampleFile, "DEEPSEEK_API_KEY=change-me\n", "utf-8");
  writeFileSync(join(base, "private.pem"), "-----BEGIN PRIVATE KEY-----\nsecret\n", "utf-8");
  _resetSecurityPathsConfigForTest(); setSecurityPathsConfig({ workspaceRoot: base }); setSelectedWorkspace(base);
  const old = process.env.TEST_PROVIDER_API_KEY;
  const oldAllow = process.env.OUROBOROS_ALLOW_SECRET_READS;
  process.env.TEST_PROVIDER_API_KEY = "super-secret-value-123";
  delete process.env.OUROBOROS_ALLOW_SECRET_READS;
  try {
    const grep = tool("ouroboros:grep");
    const read = tool("ouroboros:read");
    const r: any = await grep.execute({ pattern: "DEEPSEEK", path: notesFile }, {});
    assert.equal(r.success, true);
    assert.ok(!r.output.includes("sk-1234"), "grep output must be redacted");

    const denied: any = await grep.execute({ pattern: "DEEPSEEK", path: envFile }, {});
    assert.equal(denied.success, false, "secret .env read denied by default");
    assert.match(denied.error || "", /secret-like file/);
    assert.equal((await read.execute({ path: envFile }, {})).success, false);
    assert.equal((await read.execute({ path: join(base, "private.pem") }, {})).success, false);
    assert.equal((await read.execute({ path: exampleFile }, {})).success, true, ".env.example is safe");

    process.env.OUROBOROS_ALLOW_SECRET_READS = "1";
    _resetSecurityPathsConfigForTest(); setSecurityPathsConfig({ workspaceRoot: base, allowSecretReads: true }); setSelectedWorkspace(base);
    const allowed: any = await grep.execute({ pattern: "DEEPSEEK", path: envFile }, {});
    assert.equal(allowed.success, true, "explicit opt-in allows secret read");
    assert.ok(!allowed.output.includes("sk-1234"), "opted-in secret read is still redacted");

    const bash = tool("ouroboros:bash");
    const envOut: any = await bash.execute({ command: "echo \"key=$TEST_PROVIDER_API_KEY\"", timeout: 15000 }, {});
    assert.ok(!String(envOut.output || "").includes("super-secret-value"), "child bash must not inherit *_API_KEY env");
  } finally {
    _resetSecurityPathsConfigForTest();
    if (oldAllow === undefined) delete process.env.OUROBOROS_ALLOW_SECRET_READS; else process.env.OUROBOROS_ALLOW_SECRET_READS = oldAllow;
    if (old === undefined) delete process.env.TEST_PROVIDER_API_KEY; else process.env.TEST_PROVIDER_API_KEY = old;
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("GBK decoding uses built-in TextDecoder (no ESM require/iconv-lite)", () => {
  // 0xD6 0xD0 0xCE 0xC4 = "中文" in GBK; invalid UTF-8 triggers the fallback.
  assert.equal(safeDecode(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])), "\u4e2d\u6587");
  assert.equal(safeDecode(Buffer.from("plain utf8", "utf-8")), "plain utf8");
});
