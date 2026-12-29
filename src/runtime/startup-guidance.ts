// =============================================================================
// Startup guidance — the three things a non-technical first-run user needs to
// see, in plain language, in the first seconds of the REPL:
//
//   1. one dim status line: `当前工作区：<path>  ·  <Provider> · <model>` — the
//      invisible workspace convention made visible, the middle of a long path
//      shortened (the last directory always stays readable).
//   2. a warning when that path is a dangerous workspace (disk root, C:\Windows,
//      Program Files, the home directory itself, anywhere inside node_modules),
//      WITHOUT blocking startup: the way out is `cd` + `orbloop`.
//   3. a reminder that input is not echoed because stdin is not a real
//      terminal (a pipe is still read — the echo is what is missing, and some
//      editor panels do not forward keystrokes at all), plus exactly one
//      「试试」line picked from what the directory actually holds.
//
// The banner itself (v1.25.14) is two lines: a wordmark with the version dimmed
// behind the brand, and the tagline. Nothing else — the first screen is banner
// (≤ 4 lines), blank, status line, 试试, blank, prompt.
//
// Rules these strings follow (enforced by tests2/startup-guidance.test.ts):
//   * what you see → cause → one next step, always in that order, and the
//     first line carries no label (no "现象：");
//   * ≤ 80 terminal columns per line (CJK counts as 2), no emoji pile-up;
//   * one wording per condition (the danger hint asks checkWorkspaceChoice()
//     which rule fired instead of re-deriving it here);
//   * the console picks its own glyph set — a legacy Windows code page or a
//     C/POSIX locale falls back to `◆` / plain-text `orbloop` automatically,
//     never through a user-set variable;
//   * never printed in engine mode (stdout there is the JSONL protocol).
// =============================================================================

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, checkWorkspaceChoice, isInsideNodeModules } from "../../bin/workspace-choice.js";
import { displayWidth } from "../util/text-width.js";
import { A } from "../tui/render.js";

/** `当前工作区：<absolute path>` — the path half of the dim status line. */
export function workspaceLine(dir: string): string {
  return `当前工作区：${canonicalPath(dir)}`;
}

// ---- glyph tiers: the console decides, the user never configures -------------

export type GlyphTier = "unicode" | "compat" | "ascii";

export interface FirstScreenGlyphs {
  /** Badge in front of the wordmark; empty in the plain-text tier. */
  badge: string;
  /** Separator inside a dim line (tagline, status line). */
  sep: string;
  /** Product name as printed. */
  brand: string;
  /** Ellipsis used when a path has to be shortened. */
  ellipsis: string;
}

const GLYPHS: Record<GlyphTier, FirstScreenGlyphs> = {
  // UTF-8 console (Windows Terminal, VS Code, CI, any UTF-8 locale): the mark
  // the product is drawn with everywhere.
  unicode: { badge: "◉", sep: "·", brand: "OrbLoop", ellipsis: "…" },
  // Legacy Windows console (936/437 code page, no UTF-8 evidence): `◉` (U+25C9)
  // is absent from those code pages, but `◆` and `·` are not.
  compat: { badge: "◆", sep: "·", brand: "OrbLoop", ellipsis: "…" },
  // Pure text: no glyph survives.
  ascii: { badge: "", sep: "|", brand: "orbloop", ellipsis: "..." },
};

/**
 * Which glyph set this console can actually print. Pure so every tier stays
 * testable on any OS:
 *   * `ORBLOOP_ASCII=1` / `TERM=dumb` → plain text;
 *   * Windows: a redirected stdout (pipe/file) is UTF-8 bytes by definition;
 *     a real console is UTF-8 when Windows Terminal / VS Code / a TERM-aware
 *     shell reports itself, otherwise it is a legacy code page → `compat`;
 *   * POSIX: a non-UTF-8, non-empty locale (C/POSIX/ISO-8859) → plain text.
 */
export function glyphTier(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): GlyphTier {
  if (env["ORBLOOP_ASCII"] === "1" || env["TERM"] === "dumb") return "ascii";
  if (platform === "win32") {
    if (!isTTY) return "unicode";
    if (env["WT_SESSION"] || env["TERM_PROGRAM"] || env["TERM"] || env["CI"]) return "unicode";
    return "compat";
  }
  const locale = env["LC_ALL"] || env["LC_CTYPE"] || env["LANG"];
  if (locale && !/utf-?8/i.test(locale)) return "ascii";
  return "unicode";
}

export function firstScreenGlyphs(tier: GlyphTier = glyphTier()): FirstScreenGlyphs {
  return GLYPHS[tier];
}

/** `ORBLOOP_NO_BANNER=1` hides the two wordmark lines; nothing else changes. */
export function bannerSuppressed(env: Record<string, string | undefined> = process.env): boolean {
  return env["ORBLOOP_NO_BANNER"] === "1";
}

/** Product positioning, shared by the banner and the README banner block. */
const TAGLINE_HEAD = "local-first coding agent";
const TAGLINE_TAIL = "terminal + desktop";
export const TAGLINE = `${TAGLINE_HEAD} · ${TAGLINE_TAIL}`;

/**
 * The banner: one wordmark line (version dimmed behind the brand) plus one
 * tagline line. Two lines, never more — the six-line ASCII art is gone.
 */
export function bannerLines(version: string, tier: GlyphTier = glyphTier()): string[] {
  const g = GLYPHS[tier];
  const mark = g.badge ? `${g.badge} ${g.brand}` : g.brand;
  return [
    `${A.m}${A.B}${mark}${A.R} ${A.D}v${version}${A.R}`,
    `${A.D}${TAGLINE_HEAD} ${g.sep} ${TAGLINE_TAIL}${A.R}`,
  ];
}

// ---- one dim status line ------------------------------------------------------

/** Below this the path stops being useful; the last directory still wins. */
const MIN_PATH_COLUMNS = 24;

/**
 * Shorten an absolute path in the MIDDLE so the last directory stays readable:
 * `D:\work\client\my-app` → `D:\…\client\my-app` (and `D:\…\my-app` if even
 * that does not fit). The full path is printed by /status.
 */
export function shortenPath(abs: string, maxWidth: number, ellipsis: string = "…"): string {
  if (displayWidth(abs) <= maxWidth) return abs;
  const root = /^([A-Za-z]:[\\/]|[\\/]{1,2})/.exec(abs)?.[1] ?? "";
  const dirs = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (dirs.length === 0) return abs;
  const sep = root.includes("\\") ? "\\" : "/";
  const candidates = [2, 1]
    .filter((n) => dirs.length >= n)
    .map((n) => `${root}${ellipsis}${sep}${dirs.slice(-n).join(sep)}`);
  for (const c of candidates) if (displayWidth(c) <= maxWidth) return c;
  // Last resort: keep the final directory visible even if it overflows the
  // budget — a path whose tail you cannot read is worse than a wide line.
  return candidates[candidates.length - 1] ?? abs;
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  azure: "Azure",
  deepseek: "DeepSeek",
  gemini: "Gemini",
  google: "Google",
  groq: "Groq",
  moonshot: "Moonshot",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  qwen: "Qwen",
  siliconflow: "SiliconFlow",
  zhipu: "Zhipu",
};

/** `deepseek` → `DeepSeek`: the supplier's own spelling on one dim line. */
export function providerLabel(name: string): string {
  const key = (name ?? "").trim();
  if (!key) return "unknown";
  return PROVIDER_LABELS[key.toLowerCase()] ?? key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * `当前工作区：<path>  ·  <Provider> · <model>` — the whole status line.
 *
 * No permission mode: ask / accept-edits / bypass belong to /status, where the
 * full workspace path is printed too. One line, dim, ≤ 80 columns.
 */
export function statusLine(
  dir: string,
  provider: string,
  model: string,
  tier: GlyphTier = glyphTier(),
  maxWidth: number = 80,
): string {
  const g = GLYPHS[tier];
  const label = "当前工作区：";
  const heavy = `  ${g.sep}  `;
  const light = ` ${g.sep} `;
  const tail = `${provider || "unknown"}${light}${model || "unknown"}`;
  const budget = Math.max(
    MIN_PATH_COLUMNS,
    maxWidth - displayWidth(label) - displayWidth(heavy) - displayWidth(tail),
  );
  return `${A.D}${label}${shortenPath(canonicalPath(dir), budget, g.ellipsis)}${heavy}${tail}${A.R}`;
}

/**
 * The cd line offered as the way out of a dangerous workspace. It is a TEMPLATE:
 * the angle brackets say out loud that the path must be replaced, because a
 * made-up path (`cd D:\我的项目`) would just fail when pasted.
 */
export function workspaceCdExample(): string {
  return "cd <换成你自己的项目目录>";
}

const DANGER_PHENOMENON: Record<string, string> = {
  "filesystem-root": "当前工作区是整块磁盘的根目录，不是项目目录",
  "home-directory": "当前工作区是你的用户目录（家目录），不是项目目录",
  "system-directory": "当前工作区是系统目录，不是项目目录",
  "windows-directory": "当前工作区在 C:\\Windows 里，这是系统目录",
  "node-modules": "当前工作区在 node_modules 里，那是第三方依赖目录",
};

const DANGER_CAUSE: Record<string, string> = {
  "filesystem-root": "工作区就是启动目录，agent 会扫描并改动整盘文件",
  "home-directory": "工作区就是启动目录，整个用户目录都会被当成一个项目",
  "system-directory": "工作区就是启动目录，这里全是系统文件，改错会坏系统",
  "windows-directory": "工作区就是启动目录，这里全是系统文件，改错会坏系统",
  "node-modules": "工作区就是启动目录，装依赖时这个目录会被删掉重写",
};

/**
 * Warning lines for a dangerous workspace; empty when the directory is fine.
 * Never blocks: the last lines are the commands that move the user elsewhere.
 *
 * The dangerous/not-dangerous judgement is `checkWorkspaceChoice()` — the same
 * rule set the desktop switch and `workspace_check` use — plus the
 * node_modules rule, which only warns here and never refuses.
 */
export function workspaceDangerHint(dir: string): string[] {
  const abs = canonicalPath(dir);
  const choice = checkWorkspaceChoice(abs);
  const code = choice.ok ? (isInsideNodeModules(abs) ? "node-modules" : "") : choice.code;
  const phenomenon = DANGER_PHENOMENON[code];
  const cause = DANGER_CAUSE[code];
  if (!phenomenon || !cause) return [];
  return [
    `  ⚠ ${phenomenon}`,
    `  · 原因：${cause}`,
    "  · 下一步：先退出，把下面这行尖括号里的内容换成你的项目目录",
    `  → ${workspaceCdExample()}`,
    "  → orbloop",
  ];
}

/**
 * stdin is a pipe / IDE output panel, not a terminal: nothing is echoed and no
 * prompt is drawn, so typing looks dead. A pipe IS still read line by line —
 * what a panel may not do is forward keystrokes — so the wording must not claim
 * that Enter is dropped. Naming the fix is the whole point: no question.
 */
export function nonInteractiveTerminalNotice(): string[] {
  return [
    "  ⚠ 输入不会回显，也没有提示符，看起来像卡住了",
    "  · 原因：这里连的不是真终端：管道、后台任务都这样，部分编辑器面板还不转发按键",
    "  · 下一步：换一个 PowerShell 窗口，重新运行",
    "  → orbloop",
  ];
}

/**
 * One thing to try, picked from what the directory actually holds. Exactly one
 * offer — three side-by-side examples made the first screen a menu.
 *
 *   * no visible files → the one example with a picture in it;
 *   * an obvious entry file → explain the project through it;
 *   * files, but no entry file → look around first.
 */
const SUGGESTION_EMPTY = "做一个单文件记账网页，双击就能打开";
const SUGGESTION_ENTRY = "解释这个项目的入口、依赖和启动方式";
const SUGGESTION_BROWSE = "先看看这个目录里都有什么";

/** Entry files we can honestly call "the way in" for a project. */
const ENTRY_FILES = new Set([
  "Cargo.toml",
  "CMakeLists.txt",
  "Dockerfile",
  "Makefile",
  "app.py",
  "build.gradle",
  "build.gradle.kts",
  "go.mod",
  "index.js",
  "index.mjs",
  "index.ts",
  "main.go",
  "main.py",
  "main.rs",
  "package.json",
  "pom.xml",
  "pyproject.toml",
  "requirements.txt",
]);

/** `empty` = nothing but dot-entries / node_modules; `entry` = has an entry file. */
export function projectShape(dir: string): "empty" | "entry" | "browse" {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // Unreadable is not empty: never promise an empty-directory example.
    return "browse";
  }
  const visible = names.filter((n) => !n.startsWith(".") && n !== "node_modules");
  if (visible.length === 0) return "empty";
  return visible.some((n) => ENTRY_FILES.has(n)) ? "entry" : "browse";
}

/** The single 「试试」 line of the first screen. */
export function trySuggestionLine(dir: string): string {
  const shape = projectShape(dir);
  const text = shape === "empty" ? SUGGESTION_EMPTY : shape === "entry" ? SUGGESTION_ENTRY : SUGGESTION_BROWSE;
  return `${A.D}试试：${text}${A.R}`;
}

/**
 * Startup gate 1: no access key at all. Says what happened, why, and exactly
 * the copyable ways to add one — including their lifetime, because `$env:` /
 * `set` only live in the current window and tomorrow's window would look
 * "still broken". The count in 下一步 matches the number of forms listed below
 * (PowerShell / CMD / setx / .env = four); a test pins the two together.
 */
export function missingApiKeyHint(keyEnv: string = "DEEPSEEK_API_KEY"): string[] {
  const env = keyEnv || "DEEPSEEK_API_KEY";
  const key = "sk-你的密钥";
  return [
    "  ✕ 还没设置访问密钥（API key），启动停在这里",
    "  · 原因：模型调用要靠它确认身份，环境变量和 .env 里都没有",
    "  · 下一步：四选一，先把 sk-你的密钥 换成你自己的密钥，设好后重新运行",
    `  → PowerShell：$env:${env}="${key}"`,
    `  → CMD：set ${env}=${key}`,
    "  · 这两条只对当前窗口有效，关掉窗口就没了",
    `  → 长期生效：setx ${env} "${key}"，然后重开窗口`,
    `  → 建 .env 写一行：${env}=${key}`,
    "  · .env 只对当前目录生效，别提交进 git（把 .env 写进 .gitignore）",
  ];
}

/**
 * Startup gate 2: a key is present but no provider survived config parsing.
 * Names the two fields that make a provider usable and the file to edit.
 *
 * The file is only opened when it already exists: `notepad .orbloop\config.yaml`
 * on a missing file just prompts "create it?", and saving that empty file
 * replaces the (already working) defaults with an empty config — worse than the
 * gate itself. When it is missing, print a minimal entry that can be pasted
 * as-is instead, and say where to save it.
 */
export function missingProviderHint(
  platform: NodeJS.Platform = process.platform,
  configFileExists: boolean = existsSync(join(process.cwd(), ".orbloop", "config.yaml")),
): string[] {
  const file = platform === "win32" ? ".orbloop\\config.yaml" : ".orbloop/config.yaml";
  const head = [
    "  ✕ 还没有可用的模型服务商，启动停在这里",
    "  · 原因：密钥有了，但 providers（服务商，例如 DeepSeek）里没有一项能用",
    "  · 格式：一项要有 name、baseUrl、models（baseUrl 就是接口地址）",
  ];
  if (configFileExists) {
    const open = platform === "win32" ? `notepad ${file}` : `nano ${file}`;
    return [
      ...head,
      `  · 下一步：在 ${file} 的 providers 里补一项再重新运行`,
      `  → ${open}`,
    ];
  }
  return [
    ...head,
    `  · 下一步：这个文件还没有，把下面这段存成 ${file} 再重新运行`,
    "  → providers:",
    "  →   - name: deepseek",
    "  →     type: openai",
    // Exactly `config.model.apiEndpoint` (src/config/defaults.ts) and the README
    // provider table: DeepSeek's OpenAI-compatible base is the bare host, and the
    // balance call is `{baseUrl}/user/balance`, so a `/v1` suffix would 404.
    "  →     baseUrl: https://api.deepseek.com",
    '  →     apiKey: ${DEEPSEEK_API_KEY}',
    "  →     models: [填服务商文档里的模型名]",
    "  · 说明：models 里的模型名每个服务商都不同，照它文档填",
  ];
}
