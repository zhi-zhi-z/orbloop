// =============================================================================
// Startup guidance — the three things a non-technical first-run user needs to
// see, in plain language, in the first seconds of the REPL:
//
//   1. `当前工作区：<abs path>` — the invisible convention made visible.
//   2. a warning when that path is a dangerous workspace (disk root, C:\Windows,
//      Program Files, the home directory itself, anywhere inside node_modules),
//      WITHOUT blocking startup: the way out is `cd` + `orbloop`.
//   3. a reminder that input is not echoed because stdin is not a real
//      terminal (a pipe is still read — the echo is what is missing, and some
//      editor panels do not forward keystrokes at all), plus a first-run
//      example set for a project directory that has no files yet.
//
// Rules these strings follow (enforced by tests2/startup-guidance.test.ts):
//   * what you see → cause → one next step, always in that order, and the
//     first line carries no label (no "现象：");
//   * ≤ 80 terminal columns per line (CJK counts as 2), no emoji pile-up;
//   * one wording per condition (the danger hint asks checkWorkspaceChoice()
//     which rule fired instead of re-deriving it here);
//   * never printed in engine mode (stdout there is the JSONL protocol).
// =============================================================================

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, checkWorkspaceChoice, isInsideNodeModules } from "../../bin/workspace-choice.js";
import { sessionBelongsToWorkspace } from "../session/workspace-scope.js";

/** `当前工作区：<absolute path>` — one line, printed by every non-engine start. */
export function workspaceLine(dir: string): string {
  return `当前工作区：${canonicalPath(dir)}`;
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

/** First-run examples for a project directory that contains no files yet. */
export function emptyProjectHint(): string[] {
  return [
    "  · 这个目录还没有项目文件，可以直接照着问：",
    '    "做一个记账网页，双击就能打开，不用装任何东西"',
    '    "帮我用 Node.js 写一个 hello world，并运行它"',
    '    "初始化一个 git 仓库，加一个 README 文件"',
  ];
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

/**
 * True when `workspace` has never run a session before — i.e. this boot is the
 * first session in this directory. Derived from the existing session records
 * (`~/.orbloop/sessions/<id>/meta.json`, scoped by workDir) so no new state file
 * is introduced; the current session is excluded because initSession() already
 * created it.
 */
export function isFirstWorkspaceSession(
  sessionsDir: string,
  workspace: string,
  currentSessionId: string,
): boolean {
  let ids: string[];
  try {
    ids = readdirSync(sessionsDir);
  } catch {
    return true; // no sessions directory yet → definitely the first one
  }
  for (const id of ids) {
    if (id === currentSessionId) continue;
    if (sessionBelongsToWorkspace(join(sessionsDir, id), workspace)) return false;
  }
  return true;
}
