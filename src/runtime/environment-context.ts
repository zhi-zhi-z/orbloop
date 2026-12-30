// =============================================================================
// Per-turn environment context — the permission boundary as code facts.
//
// The static prompt used to describe permissions in prose. Prose rots: a guard
// change turns it into a lie (read root vs write root, extra allowed paths,
// protected segments, read-only sessions, SSH deletion). This module renders
// the boundary from the SAME functions/constants the guards call
// (security/paths.ts, security/secrets.ts, security/headless-policy.ts,
// security/permission-mode.ts, tools/shell-harness.ts) so there is one source
// of truth. tests2/environment-context.test.ts cross-checks every rendered
// verdict against the real guardRead/guardWrite.
//
// It is injected as its own conversation message — never into the system
// prompt, whose byte stability is the prefix-cache key — and re-sent only when
// the rendered facts change (content hash).
// =============================================================================

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  canonicalPath,
  getAllowedWriteRoots,
  getProtectedDeleteRoots,
  getScratchWorkspacePaths,
  getSelectedWorkspace,
  getWorkspaceRoot,
  isSystemWriteBlocked,
  isSecretReadAllowed,
  APPROVABLE_DELETE_SEGMENTS,
  PROTECTED_DELETE_SEGMENTS,
  PROTECTED_WRITE_PREFIXES,
  PROTECTED_WRITE_SEGMENTS,
} from "../security/paths.js";
import { READ_ONLY_TOOL_FQNS, isReadOnlyToolsetLocked } from "../security/headless-policy.js";
import { normalizePermissionMode, permissionModeAutoAllow } from "../security/permission-mode.js";
import type { PermissionMode } from "../types/config.js";
import { cmdExe, gitBashPath } from "../tools/shell-harness.js";

/** Opening tag of the standalone environment message (used to find/replace it). */
export const ENVIRONMENT_CONTEXT_OPEN = "<environment_context>";

export interface EnvironmentFacts {
  cwd: string;
  platform: NodeJS.Platform;
  shell: string;
  /** Path spelling the host shell accepts. */
  pathStyle: "windows" | "posix";
  /** The interpreter name this platform normally exposes (Windows: python). */
  pythonCommand: "python" | "python3";
  /**
   * "cn" keeps the mirror hints for the primary audience; set
   * ORBLOOP_NETWORK_PROFILE=global to omit them on other networks.
   */
  networkProfile: "cn" | "global";
  permissionMode: PermissionMode;
  /** Read set: the project root (desanitization/read root). */
  readRoots: string[];
  /** `security.allowedWritePaths`: extra roots that allow BOTH reads and writes. */
  extraRoots: string[];
  /** Write set: the selected workspace; empty when none is selected. */
  writeRoots: string[];
  /** Scratch dirs exempted from the write guard. */
  scratchRoots: string[];
  /** `true` for the one-way read-only latch (ORBLOOP_READ_ONLY / unattended). */
  readOnlySession: boolean;
  readOnlyTools: string[];
  secretReadsAllowed: boolean;
  protectedWriteSegments: string[];
  protectedWritePrefixes: string[];
  protectedDeleteSegments: string[];
  protectedDeleteRoots: string[];
  /** Protected delete segments one explicit confirmation may authorize (the rm
   *  tool asks; bash refuses). Everything else protected stays refused. */
  approvableDeleteSegments: string[];
  /** `isSystemWriteBlocked` rule present in this build. */
  systemWritesBlocked: boolean;
  /** Outside the write roots a permission prompt decides; mode may auto-approve. */
  outsideWriteAutoApproved: boolean;
}

function uniqCanonical(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const c = canonicalPath(p);
    if (!out.some((o) => o === c)) out.push(c);
  }
  return out;
}

function shellLabel(): string {
  if (process.platform === "win32") {
    const bash = gitBashPath();
    return bash ? `Git Bash (${bash})` : `cmd.exe (${cmdExe()})`;
  }
  return process.env["SHELL"] || "/bin/sh";
}

function networkProfile(): "cn" | "global" {
  const raw = (process.env["ORBLOOP_NETWORK_PROFILE"] ?? "").trim().toLowerCase();
  return raw === "global" || raw === "intl" || raw === "off" ? "global" : "cn";
}

/**
 * Collect the facts the guards actually enforce, calling their own accessors.
 * `permissionMode` is passed in because the mode lives on runtime state, but
 * its normalization/auto-approval rules come from security/permission-mode.ts.
 */
function collectEnvironmentFacts(permissionMode: unknown, opts: { readOnly?: boolean } = {}): EnvironmentFacts {
  const mode = normalizePermissionMode(permissionMode);
  const selected = getSelectedWorkspace();
  return {
    cwd: resolve(process.cwd()),
    platform: process.platform,
    shell: shellLabel(),
    pathStyle: process.platform === "win32" ? "windows" : "posix",
    pythonCommand: process.platform === "win32" ? "python" : "python3",
    networkProfile: networkProfile(),
    permissionMode: mode,
    readRoots: uniqCanonical([getWorkspaceRoot()]),
    extraRoots: uniqCanonical(getAllowedWriteRoots()),
    writeRoots: selected ? uniqCanonical([selected]) : [],
    scratchRoots: uniqCanonical(getScratchWorkspacePaths()),
    // The latch is process-wide; an explicit override lets the live-eval
    // harness render the read-only boundary without toggling a global latch.
    readOnlySession: opts.readOnly ?? isReadOnlyToolsetLocked(),
    readOnlyTools: [...READ_ONLY_TOOL_FQNS].sort(),
    secretReadsAllowed: isSecretReadAllowed(),
    protectedWriteSegments: [...PROTECTED_WRITE_SEGMENTS],
    protectedWritePrefixes: [...PROTECTED_WRITE_PREFIXES],
    protectedDeleteSegments: [...PROTECTED_DELETE_SEGMENTS],
    protectedDeleteRoots: uniqCanonical(getProtectedDeleteRoots()),
    approvableDeleteSegments: [...APPROVABLE_DELETE_SEGMENTS],
    // Presence probe of the system-write rule: "/etc" is a member of the
    // guard's own prefix table on every platform (drive letters are stripped),
    // so a null here means the rule disappeared from the guard, not a false
    // "blocked" claim in the block.
    systemWritesBlocked: isSystemWriteBlocked("/etc") !== null,
    outsideWriteAutoApproved: permissionModeAutoAllow(mode, "orbloop:write") === true,
  };
}

function list(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "none";
}

/** Render the boundary as a Codex-style `<environment_context>` block. */
function renderEnvironmentContext(facts: EnvironmentFacts): string {
  const lines: string[] = [
    `${ENVIRONMENT_CONTEXT_OPEN}`,
    `cwd: ${facts.cwd}`,
    `platform: ${facts.platform}`,
    `shell: ${facts.shell}`,
    `path_style: ${facts.pathStyle}`,
    `python_command: ${facts.pythonCommand}`,
    `network_profile: ${facts.networkProfile}`,
    ...(facts.networkProfile === "cn"
      ? ["network_hints: in China, try mirrors first: npm --registry=https://registry.npmmirror.com; pip -i https://pypi.tuna.tsinghua.edu.cn/simple; for GitHub use your configured proxy/mirror; websearch has a Bing fallback. Switch quickly when a request stalls."]
      : []),
    `permission_mode: ${facts.permissionMode}`,
    `read_root: ${list(facts.readRoots)}`,
    `extra_roots: ${facts.extraRoots.length > 0 ? `${facts.extraRoots.join(", ")} (readable AND writable)` : "none"}`,
    `write_root: ${facts.writeRoots.length > 0 ? facts.writeRoots.join(", ") : "none selected (the project root is NOT writable)"}`,
    `scratch: ${list(facts.scratchRoots)}`,
    "outside_read: denied unless the caller passes a read-approval hook (this runtime wires none)",
    `outside_write: needs user approval; auto-approved by permission mode: ${facts.outsideWriteAutoApproved ? "yes" : "no"}; denied when no approval channel exists (headless / worker)`,
    `read_only_session: ${facts.readOnlySession ? "yes" : "no"}`,
    ...(facts.readOnlySession ? [`read_only_toolset: ${list(facts.readOnlyTools)}`] : []),
    `secret_like_reads: ${facts.secretReadsAllowed ? "allowed" : "denied — opt in with security.allowSecretReads: true or ORBLOOP_ALLOW_SECRET_READS=1"}`,
    `protected_on_write: ${[
      ...facts.protectedWriteSegments,
      ...facts.protectedWritePrefixes.map((p) => `${p}*`),
    ].join(", ")} (plus the workspace root itself; the scratch dir is exempt)`,
    `protected_on_delete: ${[
      ...facts.protectedDeleteSegments,
      ...facts.protectedDeleteRoots,
      ...(facts.systemWritesBlocked ? ["system paths"] : []),
    ].join(", ")} (plus the workspace root itself; the scratch dir is exempt)`,
    `delete_needs_confirmation: ${facts.approvableDeleteSegments.join(", ")} (one separate confirmation in the rm tool; bash refuses and names the exit — the user runs it themselves)`,
    `system_paths_on_write: ${facts.systemWritesBlocked ? "blocked" : "not blocked"}`,
    "shell_filesystem_sandbox: no — the shell is NOT confined to the roots above; two layers apply: (1) commands are classified (safe / caution / dangerous) and dangerous ones are blocked; (2) a literal-path gate judges the file paths the command writes or reads by name (redirections, tee/cp/mv/ln/dd/rm/mkdir/touch, sed -i and find -delete targets) with the same workspace/secret/protected rules as the file tools — the delete list is one list, shared with the rm tool — and refuses out-of-workspace ones instead of asking; paths the command computes at runtime (node -e / python -c / bash -c, $(...), variables, globs, xargs) are not checked, and such a command reports a gap line",
    "</environment_context>",
  ];
  return lines.join("\n");
}

function environmentContextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Build the block + its content hash for the current runtime state. */
export function buildEnvironmentContext(permissionMode: unknown, opts: { readOnly?: boolean } = {}): {
  text: string;
  hash: string;
  facts: EnvironmentFacts;
} {
  const facts = collectEnvironmentFacts(permissionMode, opts);
  const text = renderEnvironmentContext(facts);
  return { text, hash: environmentContextHash(text), facts };
}
