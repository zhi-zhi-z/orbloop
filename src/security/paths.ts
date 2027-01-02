// =============================================================================
// Workspace path constraints (P1)
// Tool-level enforcement of "only write inside the workspace". The prompt alone
// is not enough — models forget it mid-task — so write/edit/mkdir/rm tools gate
// paths through here, and out-of-workspace writes trigger a permission prompt.
// =============================================================================

import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { secretReadsAllowed, isSecretPath } from "./secrets.js";
import {
  canonicalPath,
  normalizeCanonicalPath,
  sameWorkspacePath,
  isSystemWriteBlockedNormalized,
  checkWorkspaceChoice,
} from "../../bin/workspace-choice.js";

export { canonicalPath, normalizeCanonicalPath, sameWorkspacePath, isSystemWriteBlockedNormalized, checkWorkspaceChoice };

export interface SecurityPathsConfig {
  workspaceRoot?: string;
  allowedWritePaths?: string[];
  /** Persisted "workspace the user selected" (desktop/CLI). */
  selectedWorkspace?: string;
  /** Opt-in for reading secret-like files (.env, keys, credentials); default deny. */
  allowSecretReads?: boolean;
}

let config: SecurityPathsConfig = {};
/** The workspace the user explicitly selected. null = none selected → writes denied. */
let selectedWorkspace: string | null = null;

/** Called once at startup with the merged security config (see config/defaults.ts). */
export function setSecurityPathsConfig(cfg: SecurityPathsConfig): void {
  config = cfg ?? {};
  if (typeof cfg?.selectedWorkspace === "string" && cfg.selectedWorkspace.trim()) {
    selectedWorkspace = resolve(cfg.selectedWorkspace.trim());
  }
}

/**
 * Select (or clear, with null/"") the workspace writes are allowed in.
 * The project root (`workspaceRoot`) is the READ set / desanitization root; it
 * is NOT writable by default anymore. Callers must select a workspace — the CLI
 * selects its project root at startup so the default flow keeps working, while a
 * worker with no selection gets a clear "outside workspace" denial.
 */
export function setSelectedWorkspace(dir: string | null | undefined): void {
  selectedWorkspace = dir && String(dir).trim() ? resolve(String(dir).trim()) : null;
}

/** Currently selected workspace, or null when none is selected. */
export function getSelectedWorkspace(): string | null {
  return selectedWorkspace;
}

/** True only when env/config explicitly opts into secret-file reads. */
export function isSecretReadAllowed(): boolean {
  return secretReadsAllowed(config.allowSecretReads);
}

/** True if `path` lives inside the selected workspace (false when none selected). */
function isInsideSelectedWorkspace(path: string): boolean {
  if (!selectedWorkspace) return false;
  const root = norm(selectedWorkspace);
  const target = norm(path);
  return target === root || target.startsWith(root + "/");
}

/** Canonical scratch roots (`<root>/.orbloop/workspace`) for the project root and
 *  the selected workspace. Exported so the per-turn environment block reports the
 *  same directories the write guard exempts, instead of a second copy. */
export function getScratchWorkspacePaths(): string[] {
  const roots = [getWorkspaceRoot(), ...(selectedWorkspace ? [selectedWorkspace] : [])];
  return roots.map((root) => norm(join(root, ".orbloop", "workspace")));
}

/** `.orbloop/workspace/` under the project root (or selected workspace) is a
 *  task-scratch area and never needs a permission prompt. */
function isScratchWorkspacePath(path: string): boolean {
  const target = norm(path);
  for (const scratch of getScratchWorkspacePaths()) {
    if (target === scratch || target.startsWith(scratch + "/")) return true;
  }
  return false;
}

/** Workspace root — config `security.workspaceRoot` ?? cwd. */
export function getWorkspaceRoot(): string {
  return resolve(config.workspaceRoot || process.cwd());
}

function norm(p: string): string {
  return normalizeCanonicalPath(p);
}

/** True if `path` equals the workspace root or lives underneath it. */
export function isInsideWorkspace(path: string): boolean {
  const root = norm(getWorkspaceRoot());
  const target = norm(path);
  return target === root || target.startsWith(root + "/");
}

/** True if `path` matches one of config `security.allowedWritePaths` (prefix match). */
export function isAllowedOutsideWrite(path: string): boolean {
  const target = norm(path);
  for (const allowed of config.allowedWritePaths ?? []) {
    const a = norm(allowed);
    if (target === a || target.startsWith(a + "/")) return true;
  }
  return false;
}

/** Raw configured write-allow roots (for hot loops that canonicalize once). */
export function getAllowedWriteRoots(): string[] {
  return [...(config.allowedWritePaths ?? [])];
}

/** Hard system-path block: returns a reason string, or null if the path is not system-protected. */
export function isSystemWriteBlocked(path: string): string | null {
  return isSystemWriteBlockedNormalized(norm(path));
}

// Workspace metadata / agent-control files that write/edit/rm may never touch
// through the file tools. `.orbloop/workspace` is the explicit scratch exception.
export const PROTECTED_WRITE_SEGMENTS: ReadonlySet<string> = new Set([".git", ".orbloop", ".claude", ".env"]);
/** Filename prefixes treated like PROTECTED_WRITE_SEGMENTS (`.env.local`, ...). */
export const PROTECTED_WRITE_PREFIXES: readonly string[] = [".env."];

// Path segments whose deletion is protected by the delete guard, even outside
// the workspace. Membership alone does not decide the outcome — the tier does:
// everything here is refused outright except what APPROVABLE_DELETE_SEGMENTS
// lists (issue #76: bash and the rm tool used to have two different lists).
export const PROTECTED_DELETE_SEGMENTS: ReadonlySet<string> = new Set([".git", ".orbloop", "node_modules"]);

/** Segments a single explicit, target-named confirmation may authorize: a
 *  regenerable dependency tree. Everything else in PROTECTED_DELETE_SEGMENTS is
 *  refused in every entry point, with no approval channel. */
export const APPROVABLE_DELETE_SEGMENTS: ReadonlySet<string> = new Set(["node_modules"]);

/** Roots outside the workspace whose deletion is always refused (SSH config). */
export function getProtectedDeleteRoots(): string[] {
  return [norm(join(homedir(), ".ssh"))];
}

/** The protected workspace-metadata segment a path sits under, or null. */
function protectedSegmentIn(path: string): string | null {
  if (isScratchWorkspacePath(path)) return null;
  const target = norm(path);
  const roots = [norm(getWorkspaceRoot()), ...(selectedWorkspace ? [norm(selectedWorkspace)] : [])];
  for (const root of roots) {
    if (!target.startsWith(root + "/")) continue;
    const rel = target.slice(root.length + 1);
    for (const seg of rel.split("/")) {
      if (PROTECTED_WRITE_SEGMENTS.has(seg) || PROTECTED_WRITE_PREFIXES.some((p) => seg.startsWith(p))) return seg;
    }
  }
  return null;
}

/** True when the path IS a workspace root (the tree itself, not a file in it). */
function isWorkspaceRootTarget(path: string): boolean {
  const target = norm(path);
  for (const root of [norm(getWorkspaceRoot()), ...(selectedWorkspace ? [norm(selectedWorkspace)] : [])]) {
    if (target === root) return true;
  }
  return false;
}

/**
 * What the user can do instead of the refused write/delete. A refusal that only
 * says "no" leaves the task stuck; every protected-segment denial names an exit.
 */
function metadataExitHint(seg: string): string {
  if (seg === ".env" || seg.startsWith(".env.")) {
    return "密钥文件由用户自己创建：write/edit 工具同样不会写它 —— 请手工创建/编辑，或把值放进环境变量或密钥存储";
  }
  if (seg === ".git") return "仓库状态请用 git 命令本身修改（git config / git add …），不要直接写或删 .git 内部文件";
  if (seg === ".orbloop") return "运行时状态由程序自己维护；任务临时文件请写 .orbloop/workspace/";
  if (seg === ".claude") return "这是外部工具的配置目录，确认后请手动修改";
  return "确认后请手动修改";
}

/** What a delete refusal can offer instead (never just "no"). */
function deleteApprovalExit(seg: string): string {
  return `${seg} 是可重建的依赖目录：确需清理时只能用 rm 工具（recursive: true，执行前单独确认一次），或由用户自己在终端执行；bash 的命令审批不构成删除授权`;
}

export type DeleteVerdict =
  | { kind: "allow" }
  /** No approval channel exists: every tool refuses this delete. */
  | { kind: "deny"; reason: string }
  /** One explicit, target-named confirmation may authorize it; `exit` says how. */
  | { kind: "needs-approval"; reason: string; exit: string };

/**
 * What to do instead of deleting the workspace root. The exit has to be a
 * substitute the caller can copy for THIS command, not a general suggestion:
 * `git clean -fdx` has no sub-path to narrow to, so "delete the contents first"
 * sent it looking for a rewritten command instead (issue #112 review). Its own
 * pair — preview, then per-directory — is the exit that actually works.
 */
function rootDeleteExit(command?: string): string {
  if (command === "git clean") {
    return "先 `git clean -fdxn` 看一眼会清掉哪些文件（dry run 不算删除），再 `git clean -fdx <path>` 按目录删；根上不带 pathspec 等于清空工作区，bash 与 rm 工具都不接受「删掉工作区根」这个目标";
  }
  return "要清空工作区就删里面的具体内容（先删子目录/文件，或用 find 指定子路径）；bash 与 rm 工具都不接受「删掉工作区根」这个目标";
}

/**
 * THE delete judgment — the single list every entry point shares (issue #76).
 *
 * Before this, bash (`judgeBashDeletePath`) and the rm tool
 * (`protectedDeleteReason`) each carried their own list, so `rm -rf
 * node_modules` and `rm -rf .` passed in bash and were refused by the rm tool:
 * the stricter tool was decorative, one `orbloop:bash` call away.
 *
 *   deny            system paths, workspace metadata (.git / .orbloop /
 *                   .claude / .env*), ~/.ssh, and the workspace root itself
 *                   — no approval deletes these.
 *   needs-approval  node_modules — the rm tool asks for one separate
 *                   confirmation; bash refuses and names the exit.
 *
 * `command` is the deleting command as written (`rm`, `git clean`, `find` …);
 * it only picks the exit wording, so the same target gets an exit its own
 * command line can follow.
 */
export function deleteVerdict(path: string, command?: string): DeleteVerdict {
  const target = norm(path);
  const sys = isSystemWriteBlocked(path);
  if (sys) return { kind: "deny", reason: `Blocked: cannot delete ${sys}: ${path}` };
  const meta = protectedSegmentIn(path);
  if (meta) {
    return {
      kind: "deny",
      reason: `Blocked: protected workspace metadata (${meta}): ${path}\n出口：${metadataExitHint(meta)}`,
    };
  }
  // The workspace root itself is never a delete target (issue #76 review): an
  // approval could not carry it anyway — `orbloop:rm` still runs guardWrite,
  // which refuses the root — and on Windows removing a process's own cwd fails
  // on open handles. Deleting the CONTENTS is the real request; do that.
  if (isWorkspaceRootTarget(path)) {
    return {
      kind: "deny",
      reason: `Blocked: 工作区根本身不能删除: ${path}\n出口：${rootDeleteExit(command)}`,
    };
  }
  // `.orbloop/workspace` scratch is exempt from every delete rule (same order as
  // the write guard: the scratch exemption wins before the segment scan).
  if (!isScratchWorkspacePath(path)) {
    for (const seg of target.split("/")) {
      if (!PROTECTED_DELETE_SEGMENTS.has(seg)) continue;
      if (APPROVABLE_DELETE_SEGMENTS.has(seg)) {
        return { kind: "needs-approval", reason: `受保护删除目标（${seg}）: ${path}`, exit: deleteApprovalExit(seg) };
      }
      return { kind: "deny", reason: `Blocked: protected path (${seg}): ${path}\n出口：${metadataExitHint(seg)}` };
    }
  }
  for (const root of getProtectedDeleteRoots()) {
    if (target === root || target.startsWith(root + "/")) {
      return {
        kind: "deny",
        reason: `Blocked: SSH config: ${path}\n出口：密钥目录不通过工具删除，确认后请手动处理`,
      };
    }
  }
  return { kind: "allow" };
}

// -----------------------------------------------------------------------------
// Pure judgments (no prompt, no I/O) — shared by the file tools and by bash.
//
// guardWrite()/guardRead() below answer "may this tool touch this path", and for
// an out-of-workspace target they ASK THE USER. A caller that already has its own
// approval step (orbloop:bash does: the whole command is approved before it runs)
// must not trigger a second prompt — it needs the decision without the prompt.
// These three verdicts are that shared decision; a "needs-approval" verdict is
// exactly the point where the file tools prompt and bash must not.
// -----------------------------------------------------------------------------
export type PathVerdict =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "needs-approval"; reason: string };

/** Judgment for a write/edit target: system paths and workspace metadata are a
 *  hard deny; anything inside the write set is allowed; the rest needs approval. */
export function judgeWritePath(path: string): PathVerdict {
  const sys = isSystemWriteBlocked(path);
  if (sys) return { kind: "deny", reason: `Blocked: cannot write to ${sys}: ${path}` };
  const seg = protectedSegmentIn(path);
  if (seg) {
    return {
      kind: "deny",
      reason: `Blocked: protected workspace metadata (${seg}): ${path}\n出口：${metadataExitHint(seg)}`,
    };
  }
  if (isWorkspaceRootTarget(path)) {
    return { kind: "deny", reason: `Blocked: workspace root: ${path}\n出口：工作区根不能整体改写，请在其中的具体文件上操作` };
  }
  // Task scratch space never prompts.
  if (isScratchWorkspacePath(path)) return { kind: "allow" };
  if (isInsideSelectedWorkspace(path) || isAllowedOutsideWrite(path)) return { kind: "allow" };
  return outsideWorkspaceVerdict(path);
}

/** The "outside the workspace" verdict: the coordinators prompt here, workers
 *  (no hook) and bash get it as a refusal. */
function outsideWorkspaceVerdict(path: string): { kind: "needs-approval"; reason: string } {
  const selected = getSelectedWorkspace();
  return {
    kind: "needs-approval",
    reason: selected
      ? `Denied: outside workspace — ${path}`
      : `Denied: outside workspace — no workspace selected (project root ${getWorkspaceRoot()} is read-only for writes by default); select a workspace first: ${path}`,
  };
}

/** Judgment for a read target: secret-like files are a deny unless opted in,
 *  the project root + allowed roots are readable, the rest needs approval. */
export function judgeReadPath(path: string): PathVerdict {
  if (isSecretPath(path) && !isSecretReadAllowed()) {
    return {
      kind: "deny",
      reason: `Blocked: secret-like file (${path}) requires explicit opt-in — set security.allowSecretReads=true or ORBLOOP_ALLOW_SECRET_READS=1 for redacted reads`,
    };
  }
  if (isInsideWorkspace(path) || isAllowedOutsideWrite(path)) return { kind: "allow" };
  return { kind: "needs-approval", reason: `需要用户授权：路径在工作区外，未获授权 — ${path}` };
}

/** What the bash gate can say about a delete target: allowed, refused outright,
 *  or refused here because only another tool can obtain the authorization. */
export type BashDeleteVerdict =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "needs-approval"; reason: string; via: "protected" | "outside"; exit?: string };

/**
 * Delete judgment for shell commands — `deleteVerdict` plus the one question
 * bash alone owns: is the target inside the writable set at all? A needs-approval
 * verdict is a REFUSAL here; bash's single approval ("may this command run?") is
 * not a delete authorization, so `via` says which tool could grant one.
 * `command` is the deleting command as written (`rm`, `git clean` …) and only
 * selects the exit wording.
 */
export function judgeBashDeletePath(path: string, command?: string): BashDeleteVerdict {
  const verdict = deleteVerdict(path, command);
  if (verdict.kind === "deny") return verdict;
  if (verdict.kind === "needs-approval") return { ...verdict, via: "protected" };
  if (isScratchWorkspacePath(path) || isInsideSelectedWorkspace(path) || isAllowedOutsideWrite(path)) {
    return { kind: "allow" };
  }
  return { kind: "needs-approval", reason: outsideWorkspaceVerdict(path).reason, via: "outside" };
}

/**
 * The narrowing exit BOTH `.env.` wildcard tiers print (#137): 口径 C's
 * needs-approval answer and the hard denial a wildcard earns when it lands on a
 * guarded `.env`/`.env.<x>` name ask the same question — "which cleanup did you
 * actually mean?". The literal-name exit (`metadataExitHint()`) answers a
 * different one ("who writes the secret file") and used to be the only line a
 * `rm -f *.local` refusal had, so the cleanup had no executable way forward.
 */
export const ENV_WILDCARD_EXIT = "要清普通文件就把通配符收窄到不会落到 .env.*（如 report-*），或逐个写具体文件名；受保护的 .env.* 请用户自己创建/清理";

/**
 * 口径 C: what a delete WILDCARD that can match a `.env.<x>` name deserves.
 *
 * `deleteVerdict()` refuses every literal segment starting with `.env.`, but a
 * wildcard is a maybe: `*.tmp` also deletes ordinary `notes.tmp`. Commands whose
 * `*` matches dot-files (`find -name`, PowerShell, cmd) can therefore reach
 * `.env.tmp` — a name that is refused when written literally — so the verdict is
 * one explicit confirmation, not a hard refusal, and not the silent allow a
 * finite suffix list (`GLOB_PREFIX_GUARDED_NAMES`) used to give it.
 *
 * `name` is the example the pattern can land on (`*.tmp` → `.env.tmp`).
 */
export function envWildcardDeleteVerdict(name: string, raw: string): { kind: "needs-approval"; reason: string; exit: string } {
  return {
    kind: "needs-approval",
    reason: `这条通配符会命中 .env.*（如 ${name}）—— .env.* 单独写是硬拒的，通配符不能把它变成不用确认的删除（${raw}）`,
    exit: ENV_WILDCARD_EXIT,
  };
}

/** Cross-platform test hook (unit tests). */
export function _resetSecurityPathsConfigForTest(): void {
  config = {};
  selectedWorkspace = null;
}
