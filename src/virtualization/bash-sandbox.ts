// =============================================================================
// Bash Sandbox — Command classification + execution isolation (Phase 5)
// =============================================================================

import { execSync } from "node:child_process";
import { buildShellEnv, cmdExe } from "../tools/shell-harness.js";
import { analyzeCommandActions } from "../security/command-actions.js";
import { scrubProxyEnv } from "../security/proxy-env.js";

export type CommandClass = "safe" | "caution" | "dangerous";

export interface SandboxResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  classification: CommandClass;
  blocked: boolean;
  blockReason?: string;
}

const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /rm\s+(?:-[rRf]+\s+)*\/(?=\s|$|\*)/, reason: "Recursive delete on root" },
  { pattern: /sudo\s+/, reason: "Privilege escalation" },
  { pattern: /chmod\s+777/, reason: "World-writable permissions" },
  { pattern: /curl\s+.*\|\s*(ba)?sh/, reason: "Pipe from network to shell" },
  { pattern: />\s*\/etc\//, reason: "Writing to system config" },
  { pattern: /mkfs\./, reason: "Filesystem format" },
  { pattern: /dd\s+if=/, reason: "Raw device access" },
  { pattern: />\s*~\/\.ssh\//, reason: "Writing to SSH config" },
  { pattern: />\s*~\/\.bashrc/, reason: "Writing to shell config" },
  { pattern: /git\s+push\s+--force/, reason: "Force push" },
  { pattern: /git\s+reset\s+--hard/, reason: "Hard reset" },
  // ---- Windows / PowerShell / cmd destructive commands (apply on every host) ----
  // Generic recursive deletes are path-classified by security/command-actions.ts
  // (inside workspace = caution; home/outside/system/sensitive = dangerous).
  // Only path-independent destructive targets stay as regex hard rules here.
  { pattern: /\b(?:del|erase)\b[^\r\n]*\/[fsq][^\r\n]*(?:[a-z]:\\?(?=\s|$)|%systemroot%|%userprofile%|%windir%)/i, reason: "cmd force delete on drive/user root" },
  { pattern: /\b(?:remove-item|ri|rd|rmdir|del|erase)\b[^\r\n]*(?:[a-z]:\\|%systemroot%|%userprofile%|%windir%|\\windows\\|\\users\\|\/etc\b|\/usr\b|\/boot\b|\/dev\b|\/proc\b|\/sys\b)/i, reason: "Destructive Windows command targeting system/user directory" },
  { pattern: /\bchmod\b[^\r\n]*(?:\s|^)(?:0?777|a\+rwx|ugo\+rwx)\b/i, reason: "World-writable permissions" },
  { pattern: /\b(?:mv|move|move-item|cp|copy|copy-item|scp|robocopy)\b[^\r\n]*(?:~[\\/]\.ssh|\.ssh[\\/]|id_rsa\b|id_ed25519\b|\.aws[\\/]credentials|\.npmrc\b|\.netrc\b)/i, reason: "Moves or copies credentials/SSH keys" },
  { pattern: /\bicacls\b[^\r\n]*(?:\/grant\b|\/deny\b|\/setowner\b|\/inheritance\b|\/reset\b)/i, reason: "Changes Windows ACL permissions" },
  { pattern: /\b(?:takeown|attrib)\b[^\r\n]*(?:\/f\b|\/r\b|\/s\b|\/grant\b|\+[rhsa])/i, reason: "Changes Windows file ownership/attributes" },
  { pattern: /\bbase64\b[^\r\n]*(?:-d|--decode|-D)\b[^\r\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i, reason: "Base64-decoded payload piped to shell" },
  { pattern: /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\r\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i, reason: "Network download piped to shell" },
  { pattern: /\b(?:irm|iwr|invoke-webrequest|invoke-restmethod|downloadstring)\b[^\r\n]*\|\s*(?:iex|invoke-expression)\b/i, reason: "Downloaded payload piped to Invoke-Expression" },
  { pattern: /\binvoke-expression\b|\biex\s*\(/i, reason: "Dynamic PowerShell execution (Invoke-Expression)" },
  { pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n]*\s-(?:encodedcommand|enc|ec|e)\b/i, reason: "Encoded PowerShell command" },
  { pattern: /\bfrombase64string\b[^\r\n]*(?:iex|invoke-expression|downloadstring)\b/i, reason: "Decoded PowerShell payload execution" },
];

const CAUTION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:npm|yarn|pnpm)\s+(?:publish|unpublish|deprecate)/i, reason: "Package registry modification" },
  { pattern: /docker\s+(?:rm|rmi|prune|system\s+prune)/i, reason: "Container/image deletion" },
  { pattern: /rm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*\b/i, reason: "Recursive delete" },
  { pattern: /git\s+clean\s+-[a-zA-Z]*f/i, reason: "Git clean deletes untracked files" },
  { pattern: /git\s+branch\s+(?:-D|--delete)/, reason: "Force-deletes a git branch" },
  { pattern: /\b(?:remove-item|ri|rd|rmdir|del|erase)\b[^\r\n]*(?:-recurse\b|\/s\b)/i, reason: "Recursive delete" },
];

export class BashSandbox {
  private workspaceRoot: string;
  private extraPatterns: Array<{ pattern: RegExp; reason: string }>;

  constructor(workspaceRoot: string, extraDangerousPatterns?: Array<{ pattern: RegExp; reason: string }>) {
    this.workspaceRoot = workspaceRoot;
    this.extraPatterns = extraDangerousPatterns ?? [];
  }

  /** Number of dangerous rules in effect (for /sandbox display). */
  dangerousRuleCount(): number {
    return DANGEROUS_PATTERNS.length + this.extraPatterns.length;
  }

  /** Classify a command as safe, caution, or dangerous */
  classifyCommand(command: string, cwd?: string): { class: CommandClass; reason?: string } {
    for (const { pattern, reason } of DANGEROUS_PATTERNS) {
      if (pattern.test(command)) {
        return { class: "dangerous", reason };
      }
    }

    for (const { pattern, reason } of this.extraPatterns) {
      if (pattern.test(command)) {
        return { class: "dangerous", reason };
      }
    }

    // Semantic action table: recursive delete targeting home/outside workspace/
    // sensitive/system paths → dangerous. Regex results are never downgraded.
    const action = analyzeCommandActions(command, { cwd: cwd ?? this.workspaceRoot, workspaceRoot: this.workspaceRoot });
    if (action.dangerous) {
      return { class: "dangerous", reason: action.dangerous };
    }

    for (const { pattern, reason } of CAUTION_PATTERNS) {
      if (pattern.test(command)) {
        return { class: "caution", reason };
      }
    }

    if (action.caution) return { class: "caution", reason: action.caution };
    return { class: "safe" };
  }

  /** Execute a command in sandboxed environment */
  execute(
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number },
  ): SandboxResult {
    const classification = this.classifyCommand(command);

    if (classification.class === "dangerous") {
      return {
        success: false,
        stdout: "",
        stderr: `Command blocked by sandbox: ${classification.reason}`,
        exitCode: 1,
        classification: classification.class,
        blocked: true,
        blockReason: classification.reason,
      };
    }

    try {
      const output = execSync(command, {
        cwd: this.workspaceRoot,
        encoding: "utf-8",
        timeout: options?.timeoutMs ?? 30000,
        maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
        env: scrubProxyEnv(buildShellEnv(this.filterEnv())),
        shell: process.platform === "win32" ? cmdExe() : "/bin/bash",
      });

      return {
        success: true,
        stdout: output,
        stderr: "",
        exitCode: 0,
        classification: classification.class,
        blocked: false,
      };
    } catch (err: any) {
      return {
        success: false,
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? String(err),
        exitCode: err.status ?? 1,
        classification: classification.class,
        blocked: false,
      };
    }
  }

  /** Filter environment variables to remove secrets */
  private filterEnv(): Record<string, string | undefined> {
    const filtered: Record<string, string | undefined> = {};
    const sensitiveKeys = [
      "AWS_SECRET", "AWS_ACCESS_KEY", "GITHUB_TOKEN", "NPM_TOKEN",
      "DOCKER_PASSWORD", "DATABASE_URL", "REDIS_URL", "API_KEY",
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY",
    ];

    for (const [key, value] of Object.entries(process.env)) {
      const isSensitive = sensitiveKeys.some((sk) =>
        key.toUpperCase().includes(sk.toUpperCase()),
      );
      filtered[key] = isSensitive ? "[REDACTED]" : value;
    }

    return filtered;
  }
}
