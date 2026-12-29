// =============================================================================
// Startup guidance (1.25.9, first screen reworked in 1.25.14): the two-line
// banner, the single dim status line
// (`当前工作区：<path>  ·  <Provider> · <model>`), the dangerous-workspace
// warning, the non-TTY reminder and the one 「试试」 line.
//
// What these tests pin down:
//   * the status line is printed exactly once, with the canonical path, and it
//     never appears in engine mode (see engine-stdout-purity); the permission
//     mode is NOT on it (that belongs to /status);
//   * a long path is shortened in the middle and the last directory stays
//     readable, while the full path remains available (/status);
//   * a dangerous workspace WARNS without blocking — the REPL still boots and
//     saves the session, and the hint ends with a command to retype;
//   * the cd line is a template whose <…> is explained, never a made-up path;
//   * dangerous-dir classification reuses checkWorkspaceChoice() instead of a
//     second rule set (home/root/system + node_modules);
//   * the non-TTY reminder is printed when stdin is a pipe, and says what is
//     actually missing (the echo), not that Enter is dropped;
//   * exactly ONE 「试试」 line, picked from what the directory holds (empty /
//     has an entry file / neither);
//   * `◉`/`·` degrade automatically per console capability (unicode → compat →
//     plain text), never through a user-set variable;
//   * ORBLOOP_NO_BANNER=1 hides the two banner lines only;
//   * every line fits 80 terminal columns and one condition keeps one wording.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";

import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";
import { canonicalPath } from "../bin/workspace-choice.js";
import { getDefaults } from "../src/config/defaults.js";
import { VERSION } from "../src/version.js";
import { displayWidth } from "../src/util/text-width.js";
import { renderStatusBar } from "../src/tui/render.js";
import {
  TAGLINE,
  bannerLines,
  bannerSuppressed,
  firstScreenGlyphs,
  glyphTier,
  providerLabel,
  shortenPath,
  statusLine,
  projectShape,
  trySuggestionLine,
  workspaceLine,
  workspaceDangerHint,
  nonInteractiveTerminalNotice,
  missingApiKeyHint,
  missingProviderHint,
  workspaceCdExample,
} from "../src/runtime/startup-guidance.js";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const MAX_COLUMNS = 80;

/** Every guidance line must fit a plain 80-column console. */
function assertFitsTerminal(lines: string[], label: string): void {
  const tooWide = lines.filter((l) => displayWidth(l) > MAX_COLUMNS);
  assert.deepEqual(
    tooWide.map((l) => `${displayWidth(l)} cols: ${l}`),
    [],
    `${label}: every line must be ≤ ${MAX_COLUMNS} columns`,
  );
}

interface ReplRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the human REPL with stdin already closed (piped, i.e. not a TTY). */
async function runReplOnce(
  workspace: string,
  dataHome: string,
  timeoutMs = 120_000,
  envOverrides: Record<string, string | undefined> = {},
): Promise<ReplRun> {
  const child: ChildProcess = spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
    cwd: workspace,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: dataHome,
      DEEPSEEK_API_KEY: "sk-test-startup-guidance-not-a-real-key",
      NO_COLOR: "1",
      // 首屏断言的期望值都按 unicode 字形档写：把 TERM 钉住，宿主的 TERM=dumb
      // 之类就不会把 `·` 退成 `|`（纯文本档在 readme-banner.test.ts 单独验证）。
      TERM: "xterm-256color",
      ...envOverrides,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer | string) => { stdout += String(d); });
  child.stderr?.on("data", (d: Buffer | string) => { stderr += String(d); });
  // Close stdin immediately: like `echo "" | orbloop`, the REPL must reach EOF,
  // save the session and exit on its own (that is how "startup finished" is
  // proven, instead of killing the child mid-boot).
  try { child.stdin?.end(); } catch { /* already closed */ }
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      reject(new Error(`REPL did not exit in ${timeoutMs}ms\nSTDOUT:\n${stdout.slice(-2000)}\nSTDERR:\n${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (c) => { clearTimeout(timer); resolve(c); });
  });
  return { code, stdout, stderr };
}

function makeWorkspace(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  // Disable auto-learn so the exit path makes no model call; `.orbloop` is
  // skipped by the project indexer, so the directory still counts as empty.
  mkdirSync(join(dir, ".orbloop"), { recursive: true });
  writeFileSync(
    join(dir, ".orbloop", "config.yaml"),
    "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n",
    "utf-8",
  );
  return dir;
}

test("status line: `当前工作区：<path>  ·  <Provider> · <model>`, canonical path, no permission mode", () => {
  const shortDir = process.platform === "win32" ? "C:\\tmp" : "/tmp";
  const line = stripAnsi(statusLine(shortDir, "DeepSeek", "deepseek-v4-flash", "unicode"));
  assert.equal(line, `当前工作区：${canonicalPath(shortDir)}  ·  DeepSeek · deepseek-v4-flash`);
  assert.ok(line.startsWith(workspaceLine(shortDir)), "the status line builds on the workspace-line prefix");
  assert.match(line, /^当前工作区：([A-Za-z]:[\\/]|\/)/, "must be an absolute path");
  for (const mode of ["ask", "accept-edits", "bypass"]) {
    assert.equal(line.includes(mode), false, `the permission mode (${mode}) belongs to /status, not the first screen`);
  }
  // Provider · model, in that order, with the dim separator between them.
  assert.match(line, /DeepSeek · deepseek-v4-flash$/);
  // Same line, ASCII tier: the separators degrade, the facts do not.
  assert.equal(
    stripAnsi(statusLine(shortDir, "DeepSeek", "deepseek-v4-flash", "ascii")),
    `当前工作区：${canonicalPath(shortDir)}  |  DeepSeek | deepseek-v4-flash`,
  );
});

test("a long path is shortened in the middle and the last directory stays readable", () => {
  const long = process.platform === "win32"
    ? "C:\\Users\\somebody\\clients\\acme-corp\\worktrees\\my-app"
    : "/home/somebody/clients/acme-corp/worktrees/my-app";
  const short = shortenPath(long, 32);
  const sep = process.platform === "win32" ? "\\" : "/";
  assert.ok(short.endsWith(`${sep}my-app`), `the last directory must stay visible: ${short}`);
  assert.ok(short.includes("…"), `the middle must be elided: ${short}`);
  assert.ok(displayWidth(short) <= 32, `must respect the budget: ${short} (${displayWidth(short)} cols)`);
  assert.ok(short.length < long.length, "something must actually be removed");
  // A path that already fits is returned untouched (no gratuitous ellipsis).
  assert.equal(shortenPath(sep + "tmp", 40), sep + "tmp");
  // Last resort: an absurdly long final directory still keeps its own name.
  const absurd = `${sep}${"x".repeat(60)}${sep}${"y".repeat(60)}`;
  assert.ok(shortenPath(absurd, 20).endsWith("y".repeat(60)), "the final directory wins over the width budget");
  // The composed status line never hides where you are: last directory visible,
  // and the whole line fits an 80-column console.
  const line = stripAnsi(statusLine(long, "DeepSeek", "deepseek-v4-flash", "unicode", 80));
  assert.ok(line.endsWith("DeepSeek · deepseek-v4-flash"), line);
  assert.ok(line.includes("my-app"), `the workspace tail must be readable: ${line}`);
  assert.ok(displayWidth(line) <= 80, `status line must fit 80 columns: ${displayWidth(line)} - ${line}`);
});

test("banner is two lines: wordmark with the dimmed version, then the tagline", () => {
  for (const tier of ["unicode", "compat", "ascii"] as const) {
    const g = firstScreenGlyphs(tier);
    const lines = bannerLines(VERSION, tier);
    assert.equal(lines.length, 2, `${tier}: banner must never grow past two lines`);
    const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    const mark = g.badge ? `${g.badge} ${g.brand}` : g.brand;
    assert.equal(plain[0], `${mark} v${VERSION}`);
    assert.equal(plain[1], `local-first coding agent ${g.sep} terminal + desktop`);
    // The tagline is the product sentence, not a second version line.
    assert.equal(plain[1].includes("v1."), false, "the version appears once, behind the brand");
  }
  assert.equal(TAGLINE, "local-first coding agent · terminal + desktop", "the unicode tier tagline is the locked README line");
  assert.equal(bannerLines(VERSION, "unicode")[0].replace(/\x1b\[[0-9;]*m/g, ""), `◉ OrbLoop v${VERSION}`);
  assert.equal(bannerLines(VERSION, "compat")[0].replace(/\x1b\[[0-9;]*m/g, ""), `◆ OrbLoop v${VERSION}`);
  assert.equal(bannerLines(VERSION, "ascii")[0].replace(/\x1b\[[0-9;]*m/g, ""), `orbloop v${VERSION}`);
});

test("glyph tiers are chosen by the console, never by the user", () => {
  // Explicit ASCII opt-in and a dumb terminal are the only user-visible levers.
  assert.equal(glyphTier({ ORBLOOP_ASCII: "1" }, "linux", true), "ascii");
  assert.equal(glyphTier({ TERM: "dumb" }, "linux", true), "ascii");
  // POSIX: UTF-8 locales keep the glyphs, C/POSIX/ISO-8859 do not.
  assert.equal(glyphTier({ LANG: "zh_CN.UTF-8" }, "linux", true), "unicode");
  assert.equal(glyphTier({ LANG: "en_US.ISO-8859-1" }, "linux", true), "ascii");
  assert.equal(glyphTier({}, "linux", false), "unicode", "a pipe carries UTF-8 bytes");
  // Windows: redirected stdout is UTF-8 bytes; a modern terminal reports
  // itself; a bare legacy console (no UTF-8 evidence) gets ◆ but keeps ·.
  assert.equal(glyphTier({}, "win32", false), "unicode");
  assert.equal(glyphTier({ WT_SESSION: "abc" }, "win32", true), "unicode");
  assert.equal(glyphTier({ TERM_PROGRAM: "vscode" }, "win32", true), "unicode");
  assert.equal(glyphTier({ TERM: "xterm-256color" }, "win32", true), "unicode");
  assert.equal(glyphTier({}, "win32", true), "compat");
  // The compat tier is still a real glyph, not the ASCII wordmark.
  assert.equal(firstScreenGlyphs("compat").badge, "◆");
  assert.equal(firstScreenGlyphs("compat").brand, "OrbLoop");
  assert.equal(firstScreenGlyphs("ascii").badge, "");
  // No variable of ours leaks into the glyph decision.
  assert.equal(Object.keys(firstScreenGlyphs("unicode")).length, 4);
});

test("ORBLOOP_NO_BANNER=1 is the only switch that hides the banner", () => {
  assert.equal(bannerSuppressed({ ORBLOOP_NO_BANNER: "1" }), true);
  assert.equal(bannerSuppressed({ ORBLOOP_NO_BANNER: "0" }), false);
  assert.equal(bannerSuppressed({}), false, "the banner is shown on every start by default");
});

test("the update notice rides on the idle status bar, never on the prompt line", () => {
  const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
  const without = plain(renderStatusBar(0.3, 60));
  const withNotice = plain(renderStatusBar(0.3, 60, "↑ v1.25.15"));
  assert.equal(without.includes("↑"), false, "no notice until the background check answers");
  assert.ok(withNotice.endsWith("↑ v1.25.15"), withNotice);
  assert.equal(withNotice.includes("\n"), false, "one line: it can never wrap into the input row");
  assert.equal(displayWidth(without), displayWidth(withNotice), "right alignment is unchanged by the notice");
});

test("provider label keeps the supplier's own spelling", () => {  assert.equal(providerLabel("deepseek"), "DeepSeek");
  assert.equal(providerLabel("openai"), "OpenAI");
  assert.equal(providerLabel("moonshot"), "Moonshot");
  assert.equal(providerLabel("my-gateway"), "My-gateway", "unknown providers are only capitalized");
  assert.equal(providerLabel(""), "unknown");
});

test("dangerous workspaces warn (system/home/root/node_modules) but keep an exit", () => {
  const cases: Array<[string, RegExp]> = [];
  if (process.platform === "win32") {
    cases.push([parse(process.cwd()).root, /磁盘的根目录/]);
    cases.push(["C:\\Windows", /系统目录/]);
    if (existsSync("C:\\Program Files")) cases.push(["C:\\Program Files", /系统目录/]);
  } else {
    cases.push(["/", /磁盘的根目录/]);
    cases.push(["/etc", /系统目录/]);
  }
  cases.push([homedir(), /家目录/]);

  for (const [dir, expected] of cases) {
    const lines = workspaceDangerHint(dir);
    assert.ok(lines.length > 0, `${dir} must be warned about`);
    assert.match(lines.join("\n"), expected);
    assert.ok(lines.some((l) => l.includes("→ orbloop")), `${dir}: must offer a way forward`);
    assertFitsTerminal(lines, dir);
  }
});

test("a node_modules workspace warns without invoking the system-dir rule", () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-ws-nm-"));
  try {
    const nested = join(root, "proj", "node_modules", "left-pad");
    mkdirSync(nested, { recursive: true });
    const lines = workspaceDangerHint(nested);
    assert.ok(lines.length > 0, "node_modules must be warned about");
    assert.match(lines.join("\n"), /node_modules/);
    assert.ok(lines.some((l) => l.includes("→ orbloop")));
  } finally {
    cleanupTempDir(root, "startup-guidance-node-modules");
  }
});

test("an ordinary project directory prints only the workspace line", () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-ws-ok-"));
  try {
    const ws = makeWorkspace(root, "proj");
    assert.deepEqual(workspaceDangerHint(ws), []);
    // A directory that does not exist is not "dangerous" — it is just absent,
    // and checkWorkspaceChoice() already reports that differently.
    assert.deepEqual(workspaceDangerHint(join(ws, "not-created-yet")), []);
  } finally {
    cleanupTempDir(root, "startup-guidance-safe");
  }
});

test("per-condition wording exists once and fits 80 columns", () => {
  const blocks = [
    workspaceDangerHint(process.platform === "win32" ? "C:\\Windows" : "/etc"),
    workspaceDangerHint(homedir()),
    nonInteractiveTerminalNotice(),
  ];
  for (const block of blocks) {
    assert.ok(block.length > 0);
    assertFitsTerminal(block, "guidance block");
    // No "现象：" label: the first line says the thing itself.
    assert.doesNotMatch(block[0], /现象：/, `first line must not be labelled: ${block[0]}`);
  }
  // One opening line per condition — no two conditions share the same copy.
  const phenomena = blocks.map((b) => b[0]);
  assert.equal(new Set(phenomena).size, phenomena.length, "each condition keeps its own single wording");
  // The non-TTY notice says what is actually missing (the echo), and does not
  // claim that Enter never reaches the process — a pipe is still read.
  const notice = nonInteractiveTerminalNotice();
  assert.match(notice[0], /不会回显/);
  assert.match(notice.join("\n"), /不转发按键|管道|后台任务/);
  assert.doesNotMatch(notice.join("\n"), /回车也送不出去/, "stdin is still read; only the echo is missing");
  // The cd line is a template: the placeholder must be spelled out as such and
  // explained next to it, because a made-up path would fail when pasted.
  assert.match(workspaceCdExample(), /^cd <换成你自己的项目目录>$/, "no silent placeholder path");
  const danger = workspaceDangerHint(process.platform === "win32" ? "C:\\Windows" : "/etc");
  const step = danger.find((l) => l.startsWith("  · 下一步："));
  assert.ok(step, "a next step is given");
  assert.match(step, /尖括号里的内容换成你的项目目录/, "the placeholder is explained in the next step");
  assert.ok(danger.includes(`  → ${workspaceCdExample()}`), "the explained template is the line printed");
});

test("exactly one 「试试」 line, chosen from what the directory holds", () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-suggest-"));
  try {
    // Empty (only .orbloop, which is not project content): the one example with
    // a picture in it — never three examples side by side.
    const empty = makeWorkspace(root, "empty");
    assert.equal(projectShape(empty), "empty");
    const emptyLine = stripAnsi(trySuggestionLine(empty));
    assert.equal(emptyLine, "试试：做一个单文件记账网页，双击就能打开");
    assert.equal(emptyLine.split("\n").length, 1, "one offer, not a menu");

    // An obvious entry file: explain the project through it.
    const entry = makeWorkspace(root, "entry");
    writeFileSync(join(entry, "package.json"), "{}", "utf-8");
    assert.equal(projectShape(entry), "entry");
    assert.equal(stripAnsi(trySuggestionLine(entry)), "试试：解释这个项目的入口、依赖和启动方式");

    // Files but no way in: look around first.
    const loose = makeWorkspace(root, "loose");
    writeFileSync(join(loose, "notes.txt"), "hi", "utf-8");
    assert.equal(projectShape(loose), "browse");
    assert.equal(stripAnsi(trySuggestionLine(loose)), "试试：先看看这个目录里都有什么");

    // A missing directory is not "empty": it gets the neutral suggestion.
    assert.equal(projectShape(join(root, "not-there")), "browse");

    for (const dir of [empty, entry, loose]) {
      assertFitsTerminal([stripAnsi(trySuggestionLine(dir))], "试试 line");
    }
  } finally {
    cleanupTempDir(root, "startup-guidance-suggest");
  }
});

test("REPL start prints the status line + non-TTY notice + exactly one 「试试」 line, every start", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-repl-guidance-"));
  const dataHome = join(root, "data");
  try {
    const ws = makeWorkspace(root, "empty-project");
    const first = await runReplOnce(ws, dataHome);
    const firstOut = stripAnsi(first.stdout);
    assert.equal(first.code, 0, `REPL must exit cleanly\nSTDOUT:\n${first.stdout}\nSTDERR:\n${first.stderr}`);

    const wsLines = firstOut.split(/\r?\n/).filter((l) => l.startsWith("当前工作区："));
    assert.equal(wsLines.length, 1, "exactly one status line");
    // One merged line: the (middle-shortened) workspace path and the model pair,
    // with no permission mode. The full path is /status's job.
    assert.equal(wsLines[0], stripAnsi(statusLine(ws, "DeepSeek", "deepseek-v4-pro", "unicode")));
    assert.match(wsLines[0], /empty-project {2}· {2}DeepSeek · deepseek-v4-pro$/, "the last directory always stays readable");
    for (const mode of ["ask", "accept-edits", "bypass"]) {
      assert.equal(wsLines[0].includes(mode), false, `the permission mode (${mode}) stays in /status`);
    }

    assert.match(firstOut, /不是真终端/, "stdin is a pipe → the non-TTY reminder must be printed");
    // An empty directory keeps the same single offer on every start (no
    // "first run only" state to hide it, and never three examples side by side).
    const suggest = firstOut.split(/\r?\n/).filter((l) => l.startsWith("试试："));
    assert.deepEqual(suggest, ["试试：做一个单文件记账网页，双击就能打开"]);

    const second = await runReplOnce(ws, dataHome);
    const secondOut = stripAnsi(second.stdout);
    assert.equal(second.code, 0, `second start must also exit cleanly\nSTDERR:\n${second.stderr}`);
    assert.equal(secondOut.split(/\r?\n/).filter((l) => l.startsWith("当前工作区：")).length, 1, "the status line is printed on every start");
    assert.deepEqual(
      secondOut.split(/\r?\n/).filter((l) => l.startsWith("试试：")),
      ["试试：做一个单文件记账网页，双击就能打开"],
      "one 「试试」 line, every start",
    );
  } finally {
    cleanupTempDir(root, "startup-guidance-repl");
  }
});

test("a project with an entry file gets the explain-the-project suggestion", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-repl-nonempty-"));
  try {
    const ws = makeWorkspace(root, "has-files");
    writeFileSync(join(ws, "index.js"), "console.log('hi');\n", "utf-8");
    const r = await runReplOnce(ws, join(root, "data"));
    assert.equal(r.code, 0, `STDERR:\n${r.stderr}`);
    const out = stripAnsi(r.stdout);
    assert.deepEqual(
      out.split(/\r?\n/).filter((l) => l.startsWith("试试：")),
      ["试试：解释这个项目的入口、依赖和启动方式"],
      "a real project explains itself instead of offering a blank-page example",
    );
    assert.doesNotMatch(out, /做一个单文件记账网页/);
  } finally {
    cleanupTempDir(root, "startup-guidance-nonempty");
  }
});

test("missing key: Chinese three-part prompt with three copyable forms, exit code stays 1", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-no-key-"));
  try {
    const ws = join(root, "empty-project");
    mkdirSync(ws, { recursive: true });
    // isolatedProcessEnv strips the host's DEEPSEEK_API_KEY; overwrite with
    // undefined so even a developer shell with a real key hits this path.
    const child: ChildProcess = spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
      cwd: ws,
      env: isolatedProcessEnv({ ORBLOOP_DATA_HOME: join(root, "data"), DEEPSEEK_API_KEY: undefined, NO_COLOR: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer | string) => { out += String(d); });
    child.stderr?.on("data", (d: Buffer | string) => { out += String(d); });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c));
    });
    const text = stripAnsi(out);

    assert.equal(code, 1, `a missing key is still exit code 1\n${text}`);
    // The English block is gone — this is the regression the user reported.
    assert.doesNotMatch(text, /DEEPSEEK_API_KEY not set/, "no English headline");
    assert.doesNotMatch(text, /Set it via environment variable/, "no English instructions");
    // Same three-part shape as every other hint: what you see / 原因 / 下一步.
    // Slice from the ✕ line: the non-TTY notice above it uses the same markers.
    const marked = text.split(/\r?\n/).filter((l) => /^ {2}(✕|·|→)/.test(l));
    const start = marked.findIndex((l) => l.includes("还没设置访问密钥"));
    assert.notEqual(start, -1, `missing-key block not found in:\n${text}`);
    const block = marked.slice(start);
    assert.ok(block.length >= 6, `expected the full block, got:\n${block.join("\n")}`);
    assert.match(block[0], /^ {2}✕ 还没设置访问密钥/, "the first line says the thing itself");
    assert.doesNotMatch(block[0], /现象：/);
    assert.ok(block.some((l) => l.startsWith("  · 原因：")), "a cause is given");
    assert.ok(block.some((l) => l.startsWith("  · 下一步：")), "a next step is given");
    assertFitsTerminal(block, "missing key");
    // All three forms are present and copyable.
    assert.ok(block.includes('  → PowerShell：$env:DEEPSEEK_API_KEY="sk-你的密钥"'), "PowerShell form");
    assert.ok(block.includes("  → CMD：set DEEPSEEK_API_KEY=sk-你的密钥"), "CMD form");
    assert.ok(
      block.includes("  → 建 .env 写一行：DEEPSEEK_API_KEY=sk-你的密钥"),
      ".env form",
    );
    // …and .env scope / git hygiene is spelled out.
    assert.match(text, /\.env 只对当前目录生效/);
    assert.match(text, /\.gitignore/);
    // Lifetime: $env: / set die with the window — say so, and give the long-lived
    // way (setx + reopen, or .env), otherwise tomorrow looks "still broken".
    assert.ok(block.includes("  · 这两条只对当前窗口有效，关掉窗口就没了"), "temporary lifetime stated");
    assert.ok(
      block.includes('  → 长期生效：setx DEEPSEEK_API_KEY "sk-你的密钥"，然后重开窗口'),
      "long-lived setx form given",
    );
  } finally {
    cleanupTempDir(root, "startup-guidance-no-key");
  }
});

test("provider gate keeps the shared three-part shape; the editor is only offered for an existing file", () => {
  // File exists: the platform editor command, as before.
  const exists = missingProviderHint("win32", true);
  assert.ok(exists.length >= 5, `expected the full block, got:\n${exists.join("\n")}`);
  assert.match(exists[0], /^ {2}✕ 还没有可用的模型服务商/, "first line says the thing itself");
  assert.doesNotMatch(exists[0], /现象：/);
  assert.ok(exists.some((l) => l.startsWith("  · 原因：")), "a cause is given");
  assert.ok(exists.some((l) => l.startsWith("  · 下一步：")), "a next step is given");
  assert.ok(exists.some((l) => l.includes("name、baseUrl、models")), "the fields to fill are named");
  assert.ok(exists.some((l) => l.startsWith("  → ") && l.includes("config.yaml")), "an editable command is given");
  assertFitsTerminal(exists, "provider gate (file exists)");
  // Only how the file is opened differs per platform; the wording is shared.
  assert.ok(missingProviderHint("linux", true).some((l) => l.endsWith("nano .orbloop/config.yaml")));
  assert.equal(missingProviderHint("linux", true)[0], exists[0], "one wording for both platforms");

  // File missing: never print an editor on a file that does not exist —
  // notepad would offer to create it, and saving that empty file would replace
  // the (still working) defaults with an empty config. Print a pasteable
  // minimal entry and where to save it instead.
  const missing = missingProviderHint("win32", false);
  assert.equal(missing[0], exists[0], "same headline");
  assert.ok(
    !missing.some((l) => /notepad|nano/.test(l)),
    `no editor command for a missing file:\n${missing.join("\n")}`,
  );
  const body = missing.join("\n");
  assert.match(body, /- name: deepseek/, "a provider name is given");
  // The endpoint must equal the one the runtime actually uses — pinned against
  // src/config/defaults.ts instead of a second copy of the literal.
  const baseUrlLine = missing.find((l) => l.includes("baseUrl:"));
  assert.ok(baseUrlLine, "a baseUrl is given");
  assert.equal(
    baseUrlLine.trim(),
    `→     baseUrl: ${getDefaults().model.apiEndpoint}`,
    "the template baseUrl is the runtime default (a /v1 suffix would 404)",
  );
  // No concrete model id: every provider names its models differently, so a
  // copied id would be the next "照抄即错".
  const modelsLine = missing.find((l) => l.includes("models:"));
  assert.ok(modelsLine, "a models line is given");
  assert.match(modelsLine, /填服务商文档里的模型名/, "the model name is a placeholder");
  assert.doesNotMatch(body, /deepseek-v4-(flash|pro)/, "no hard-coded model id to copy");
  assert.ok(
    missing.some((l) => l.includes("照它文档填")),
    "and a sentence explains that the model name must come from the provider's docs",
  );
  assert.match(body, /\.orbloop\\config\.yaml/, "says where to save it");
  assertFitsTerminal(missing, "provider gate (file missing)");

  // The default decision asks the filesystem: the repo itself has .orbloop/config.yaml.
  assert.ok(
    missingProviderHint("win32").some((l) => l.includes("notepad")),
    "an existing .orbloop/config.yaml keeps the editor command",
  );

  // The English headline must not come back to repl.ts.
  const replSrc = readFileSync(join(REPO_ROOT, "src", "repl.ts"), "utf8");
  assert.equal(replSrc.includes("No LLM provider configured"), false, "repl.ts must not print the English provider gate");
  assert.equal(replSrc.includes("DEEPSEEK_API_KEY not set"), false, "repl.ts must not print the English key gate");
});

test("missing key: the count in 下一步 matches the forms that are actually listed", () => {
  const lines = missingApiKeyHint();
  const forms = lines.filter((l) => l.startsWith("  → "));
  assert.equal(forms.length, 4, `four forms are listed:\n${forms.join("\n")}`);
  const step = lines.find((l) => l.startsWith("  · 下一步："));
  assert.ok(step, "a next step is given");
  assert.match(step, /四选一/, "the count matches the four listed forms");
  assertFitsTerminal(lines, "missing key");
});

test("missing key hint follows the configured provider's env var, not a hard-coded DEEPSEEK_API_KEY", () => {
  const lines = missingApiKeyHint("OPENAI_API_KEY");
  assert.ok(lines.includes('  → PowerShell：$env:OPENAI_API_KEY="sk-你的密钥"'));
  assert.ok(lines.includes("  → CMD：set OPENAI_API_KEY=sk-你的密钥"));
  assert.ok(lines.includes("  → 长期生效：setx OPENAI_API_KEY \"sk-你的密钥\"，然后重开窗口"));
  assert.ok(lines.includes("  → 建 .env 写一行：OPENAI_API_KEY=sk-你的密钥"));
  assert.equal(lines.some((l) => l.includes("DEEPSEEK_API_KEY")), false, "no DeepSeek instructions for an OpenAI-only config");
  assertFitsTerminal(lines, "missing key (custom env)");
});

test("an OpenAI-only provider config boots without DEEPSEEK_API_KEY", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-openai-only-"));
  try {
    const ws = join(root, "openai-only");
    mkdirSync(join(ws, ".orbloop"), { recursive: true });
    writeFileSync(
      join(ws, ".orbloop", "config.yaml"),
      [
        "version: 1",
        "providers:",
        "  - name: openai",
        "    type: openai",
        '    apiKey: "${OPENAI_API_KEY}"',
        '    baseUrl: "https://api.openai.com/v1"',
        '    models: ["gpt-4o-mini"]',
        "model:",
        "  provider: openai",
        "  model: gpt-4o-mini",
        "recipes:",
        "  autoLearn: false",
        "  sessionAutoLearn: false",
        "",
      ].join("\n"),
      "utf-8",
    );
    // The blocker this regression test pins: DEEPSEEK_API_KEY is absent while
    // a configured OpenAI provider has its own usable key. The old early gate
    // exited 1 before resolveModel() ever looked at providers.
    const r = await runReplOnce(ws, join(root, "data"), 120_000, {
      DEEPSEEK_API_KEY: undefined,
      OPENAI_API_KEY: "sk-test-openai-only-not-a-real-key",
    });
    const text = stripAnsi(r.stdout + r.stderr);
    assert.equal(r.code, 0, `an OpenAI-only config must boot\n${text}`);
    assert.doesNotMatch(text, /还没设置访问密钥|还没有可用的模型服务商/);
    assert.match(text, /OpenAI · gpt-4o-mini/, "the configured OpenAI provider is the one in use (status line)");
    assert.match(text, /Saved · orbloop continue/, "startup continued all the way to the session save");
  } finally {
    cleanupTempDir(root, "startup-guidance-openai-only");
  }
});

test("an OpenAI-only config with a missing key names OPENAI_API_KEY in the hint", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-openai-nokey-"));
  try {
    const ws = join(root, "openai-nokey");
    mkdirSync(join(ws, ".orbloop"), { recursive: true });
    writeFileSync(
      join(ws, ".orbloop", "config.yaml"),
      [
        "version: 1",
        "providers:",
        "  - name: openai",
        "    type: openai",
        '    apiKey: "${OPENAI_API_KEY}"',
        '    baseUrl: "https://api.openai.com/v1"',
        '    models: ["gpt-4o-mini"]',
        "model:",
        "  provider: openai",
        "  model: gpt-4o-mini",
        "",
      ].join("\n"),
      "utf-8",
    );
    const r = await runReplOnce(ws, join(root, "data"), 120_000, {
      DEEPSEEK_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
    });
    const text = stripAnsi(r.stdout + r.stderr);
    assert.equal(r.code, 1, `a truly keyless provider still exits 1\n${text}`);
    assert.match(text, /还没设置访问密钥/, "missing-key hint, not the provider-config hint");
    assert.ok(text.includes('$env:OPENAI_API_KEY="sk-你的密钥"'), "names the provider's own env var");
    assert.equal(text.includes("$env:DEEPSEEK_API_KEY="), false, "does not tell an OpenAI-only user to set DeepSeek's key");
    assert.doesNotMatch(text, /Missing credentials|No LLM providers configured/);
  } finally {
    cleanupTempDir(root, "startup-guidance-openai-nokey");
  }
});

test("no usable provider: the real CLI prints the Chinese gate, not the English exception", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-no-provider-"));
  try {
    // providers: [] + a legacy key env that is NOT set: nothing can authenticate.
    // (runReplOnce strips the host's OPENAI_API_KEY and sets DEEPSEEK_API_KEY,
    // so the missing-key gate above is passed and this gate is the one that runs.)
    const ws = join(root, "no-provider");
    mkdirSync(join(ws, ".orbloop"), { recursive: true });
    writeFileSync(
      join(ws, ".orbloop", "config.yaml"),
      [
        "version: 1",
        "providers: []",
        "model:",
        "  apiKeyEnv: OPENAI_API_KEY",
        "recipes:",
        "  autoLearn: false",
        "  sessionAutoLearn: false",
        "",
      ].join("\n"),
      "utf-8",
    );
    const r = await runReplOnce(ws, join(root, "data"));
    const text = stripAnsi(r.stdout + r.stderr);

    assert.equal(r.code, 1, `the gate still exits 1\n${text}`);
    assert.match(text, /还没有可用的模型服务商/, "the Chinese gate is printed");
    assert.match(text, /· 原因：/, "a cause is given");
    assert.match(text, /· 下一步：/, "a next step is given");
    assert.match(text, /(notepad|nano) \.orbloop[\\/]config\.yaml/, "the file exists → it may be opened");
    assert.doesNotMatch(text, /Missing credentials/, "the SDK's English exception is not what the user sees");
    assert.doesNotMatch(text, /No LLM providers configured/, "nor the factory's English headline");
    assert.doesNotMatch(text, /Saved · orbloop continue/, "startup stopped at the gate");

    const marked = text.split(/\r?\n/).filter((l) => /^ {2}(✕|·|→)/.test(l));
    const start = marked.findIndex((l) => l.includes("还没有可用的模型服务商"));
    assert.notEqual(start, -1, `provider-gate block not found in:\n${text}`);
    const block = marked.slice(start);
    assert.match(block[0], /^ {2}✕ 还没有可用的模型服务商/, "the first line says the thing itself");
    assert.doesNotMatch(block[0], /现象：/);
    assertFitsTerminal(block, "provider gate (real CLI)");
  } finally {
    cleanupTempDir(root, "startup-guidance-no-provider");
  }
});

test("no usable provider without a project config: the real CLI prints a pasteable entry, never an editor", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-no-provider-nofile-"));
  try {
    // The empty providers live in the USER config, so the project file that the
    // hint would open does not exist — notepad would only offer to create it,
    // and saving that empty file would wipe the working defaults.
    const ws = join(root, "no-project-config");
    mkdirSync(ws, { recursive: true });
    const dataHome = join(root, "data");
    mkdirSync(dataHome, { recursive: true });
    writeFileSync(
      join(dataHome, "config.yaml"),
      [
        "version: 1",
        "providers: []",
        "model:",
        "  apiKeyEnv: OPENAI_API_KEY",
        "recipes:",
        "  autoLearn: false",
        "  sessionAutoLearn: false",
        "",
      ].join("\n"),
      "utf-8",
    );
    const r = await runReplOnce(ws, dataHome);
    const text = stripAnsi(r.stdout + r.stderr);

    assert.equal(r.code, 1, `the gate still exits 1\n${text}`);
    assert.match(text, /还没有可用的模型服务商/);
    assert.match(text, /- name: deepseek/, "a name is printed");
    assert.match(text, new RegExp(`baseUrl: ${getDefaults().model.apiEndpoint.replace(/[.\\/]/g, "\\$&")}`), "the runtime default baseUrl is printed");
    assert.match(text, /models: \[填服务商文档里的模型名\]/, "the model name is a placeholder, not a hard-coded id");
    assert.doesNotMatch(text, /deepseek-v4-(flash|pro)/, "no concrete model id to copy");
    assert.match(text, /\.orbloop[\\/]config\.yaml/, "and where to save it");
    assert.doesNotMatch(text, /notepad|nano /, "no editor command for a file that does not exist");
    assert.doesNotMatch(text, /Missing credentials/);
    assert.doesNotMatch(text, /No LLM providers configured/);
  } finally {
    cleanupTempDir(root, "startup-guidance-no-provider-nofile");
  }
});

test("legacy fallback still boots: providers: [] with a key is unchanged", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-legacy-provider-"));
  try {
    const ws = join(root, "legacy-key-only");
    mkdirSync(join(ws, ".orbloop"), { recursive: true });
    // No providers written at all → the legacy branch converts the model block,
    // whose key env (DEEPSEEK_API_KEY) IS set. That user must keep booting.
    writeFileSync(
      join(ws, ".orbloop", "config.yaml"),
      "version: 1\nproviders: []\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n",
      "utf-8",
    );
    const r = await runReplOnce(ws, join(root, "data"));
    const text = stripAnsi(r.stdout + r.stderr);
    assert.equal(r.code, 0, `a working legacy fallback must not become an error\n${text}`);
    assert.doesNotMatch(text, /还没有可用的模型服务商/);
    assert.match(text, /DeepSeek · deepseek-v4-/, "the legacy provider is the one in use (status line)");
    assert.match(text, /Saved · orbloop continue/, "startup continued all the way to the session save");
  } finally {
    cleanupTempDir(root, "startup-guidance-legacy-provider");
  }
});

test("a dangerous workspace warns but still boots the REPL (never blocks)", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-repl-danger-"));
  try {
    // A node_modules directory is the one dangerous case that is cheap to boot
    // in (a drive root / C:\Windows would scan the whole disk in the test).
    const ws = join(root, "proj", "node_modules", "left-pad");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(ws, ".orbloop"), { recursive: true });
    writeFileSync(join(ws, ".orbloop", "config.yaml"), "version: 1\nrecipes:\n  autoLearn: false\n  sessionAutoLearn: false\n", "utf-8");
    const r = await runReplOnce(ws, join(root, "data"));
    const out = stripAnsi(r.stdout);
    assert.equal(r.code, 0, `a dangerous workspace must not stop startup\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    const expected = workspaceDangerHint(ws);
    assert.ok(expected.length > 0);
    for (const line of expected) {
      assert.ok(out.includes(line), `the REPL must print the shared wording verbatim: ${JSON.stringify(line)}`);
    }
    assert.match(out, /Saved · orbloop continue/, "startup continued all the way to the session save");
  } finally {
    cleanupTempDir(root, "startup-guidance-danger");
  }
});
