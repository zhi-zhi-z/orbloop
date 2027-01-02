import { reportError } from "../util/error-report.js";

// =============================================================================
// Skill Installer — Downloads Claude Code / OpenClaw / MCP skills (Phase 6+)
// =============================================================================

import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { execFileSync } from "node:child_process";
import { scrubProxyEnv } from "../security/proxy-env.js";
import yaml from "js-yaml";

export interface SkillMeta {
  name: string;
  description: string;
  source: string;       // "claude-code", "openclaw", "mcp"
  installedAt: number;
  path: string;
  fullPromptPath?: string;  // Path to full SKILL.md content
}

/** One HTTP fetch. Injectable so installer failure/retry paths are testable without network. */
export type SkillFetcher = (url: string, opts?: { accept?: string; timeoutMs?: number }) => string | null;

/** Skill names become directory names and GitHub path segments: strict allowlist. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SKILL_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export function isValidSkillName(name: unknown): name is string {
  return typeof name === "string" && SKILL_NAME_RE.test(name) && !name.includes("..");
}

/** Default fetcher: curl via execFileSync (no shell; works on Windows without 2>/dev/null). */
function defaultSkillFetcher(url: string, opts: { accept?: string; timeoutMs?: number } = {}): string | null {
  const args = ["-sL", ...(opts.accept ? ["-H", `Accept: ${opts.accept}`] : []), "--connect-timeout", "5", url];
  try {
    const result = execFileSync("curl", args, {
      encoding: "utf-8",
      timeout: opts.timeoutMs ?? 10000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      // Proxy credentials stay in this process; see security/proxy-env.ts.
      env: scrubProxyEnv(),
    }).trim();
    return result || null;
  } catch {
    return null;
  }
}

export interface SkillLoadReport {
  installed: SkillMeta[];
  invalid: Array<{ name: string; path: string; reason: string }>;
}

export class SkillInstaller {
  private installDir: string;
  private fetcher: SkillFetcher;

  constructor(customDir?: string, fetcher?: SkillFetcher) {
    // Install to both locations: user-level cache + project-level .claude/skills/
    this.installDir = customDir ?? dataPath("skills", "claude-code");
    // Also ensure .claude/skills/ exists for ClaudeCodeAdapter auto-discovery
    const projectSkillsDir = join(process.cwd(), ".claude", "skills");
    if (!existsSync(projectSkillsDir)) mkdirSync(projectSkillsDir, { recursive: true });
    if (!existsSync(this.installDir)) mkdirSync(this.installDir, { recursive: true });
    this.fetcher = fetcher ?? defaultSkillFetcher;
  }

  /** Install a skill from a GitHub repo path */
  installFromGitHub(skillName: string, repo: string = "anthropics/skills"): SkillMeta | null {
    if (!isValidSkillName(skillName) || !SKILL_REPO_RE.test(repo) || repo.includes("..")) return null;
    const skillDir = join(this.installDir, skillName);
    if (existsSync(skillDir)) {
      const existing = this.loadMeta(skillName);
      if (existing) return existing; // Already installed
      // A previous failed install left an empty dir — clean it and retry.
      try { rmSync(skillDir, { recursive: true, force: true }); } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* best-effort */ }
    }

    mkdirSync(skillDir, { recursive: true });

    let mdContent = "";
    const isUsable = (s: string, reject404 = false): boolean =>
      s.length > 50 && !s.startsWith("{") && !s.startsWith("<!DOCTYPE") && !s.startsWith("<") && !(reject404 && s.startsWith("404"));

    // Download via GitHub API (works when raw.githubusercontent.com is blocked).
    // The default fetcher uses execFileSync(curl, args) with no shell: `2>/dev/null`
    // is a POSIX idiom cmd.exe rejects, which silently broke Windows installs.
    const apiUrl = `https://api.github.com/repos/${repo}/contents/skills/${skillName}/SKILL.md?ref=main`;
    const apiResult = this.fetcher(apiUrl, { accept: "application/vnd.github.v3.raw", timeoutMs: 10000 });
    if (apiResult && isUsable(apiResult)) mdContent = apiResult;

    // Fallback: try raw.githubusercontent.com
    if (!mdContent) {
      const baseUrl = `https://raw.githubusercontent.com/${repo}/main/skills/${skillName}`;
      for (const file of ["SKILL.md", "skill.md", "skill.yaml"]) {
        const result = this.fetcher(`${baseUrl}/${file}`, { timeoutMs: 10000 });
        if (result && isUsable(result, true)) { mdContent = result; break; }
      }
    }

    // Never fabricate a stub: a failed download must surface as a failed
    // install, not as a "skill" whose body is four lines.
    if (!mdContent) {
      try { rmSync(skillDir, { recursive: true, force: true }); } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* best-effort */ }
      return null;
    }
    writeFileSync(join(skillDir, "SKILL.md"), mdContent, "utf-8");
    return this.loadMeta(skillName);
  }

  /** Install from a local directory */
  installFromLocal(sourcePath: string, skillName: string): SkillMeta | null {
    if (!isValidSkillName(skillName)) return null;
    const skillDir = join(this.installDir, skillName);
    if (!existsSync(sourcePath)) return null;

    mkdirSync(skillDir, { recursive: true });

    // Copy skill files
    try {
      const filesToCopy = ["skill.yaml", "skill.yml", "SKILL.md", "skill.md"];
      for (const file of filesToCopy) {
        const src = join(sourcePath, file);
        if (existsSync(src)) {
          writeFileSync(join(skillDir, file), readFileSync(src, "utf-8"), "utf-8");
        }
      }
    } catch { return null; }

    return this.loadMeta(skillName);
  }

  /** Load only metadata (name + description) — NOT the full skill content */
  private _skillDirs(): string[] {
    return [
      this.installDir,
      join(process.cwd(), ".orbloop", "skills", "claude-code"),
      join(process.cwd(), ".orbloop", "skills", "github"),
      join(process.cwd(), ".claude", "skills"),
    ];
  }

  loadMeta(skillName: string): SkillMeta | null {
    if (!isValidSkillName(skillName)) return null;
    for (const baseDir of this._skillDirs()) {
      const skillDir = join(baseDir, skillName);
      if (!existsSync(skillDir)) continue;

      const mdPath = join(skillDir, "SKILL.md");
      if (existsSync(mdPath)) {
        try {
          const md = readFileSync(mdPath, "utf-8");
          const frontmatter = this.parseFrontmatter(md);
          const name = frontmatter?.name ?? skillName;
          const desc = frontmatter?.description ?? `${skillName} skill`;
          return { name, description: desc, source: "claude-code", installedAt: Date.now(), path: skillDir, fullPromptPath: mdPath };
        } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* */ }
      }

      const ymlPath = join(skillDir, "skill.yaml");
      if (existsSync(ymlPath)) {
        try {
          const rawYaml = readFileSync(ymlPath, "utf-8");
          const parsed = yaml.load(rawYaml) as any;
          return { name: parsed?.name ?? skillName, description: parsed?.description ?? `${skillName} skill`, source: "claude-code", installedAt: Date.now(), path: skillDir, fullPromptPath: ymlPath };
        } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* */ }
      }
    }
    return null;
  }

  private parseFrontmatter(md: string): Record<string, any> | null {
    const match = md.match(/^---\s*\n([\s\S]*?)\n---/);
    if (!match) return null;
    try { return yaml.load(match[1]) as Record<string, any>; } catch { return null; }
  }

  /** Load the FULL skill content (for when the model requests it) */
  loadFullContent(skillName: string): string | null {
    if (!isValidSkillName(skillName)) return null;
    // Check both home dir and project dir
    const dirs = [
      join(this.installDir, skillName),
      join(process.cwd(), ".orbloop", "skills", "claude-code", skillName),
      join(process.cwd(), ".orbloop", "skills", "github", skillName),
      join(process.cwd(), ".claude", "skills", skillName),
    ];
    for (const skillDir of dirs) {
      if (!existsSync(skillDir)) continue;
      const mdPath = join(skillDir, "SKILL.md");
      if (existsSync(mdPath)) {
        try { return readFileSync(mdPath, "utf-8"); } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* */ }
      }
      const ymlPath = join(skillDir, "skill.yaml");
      if (existsSync(ymlPath)) {
        try { return readFileSync(ymlPath, "utf-8"); } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* */ }
      }
    }
    return null;
  }

  /** Remove a skill from the USER install dirs (~/.orbloop/skills/claude-code or
   *  <project>/.orbloop/skills/claude-code). The project .claude/skills dir is
   *  reserved for hand-authored skills and is never touched. */
  uninstall(skillName: string): { ok: boolean; error?: string } {
    if (!isValidSkillName(skillName)) return { ok: false, error: "Invalid skill name" };
    const projectSkills = join(process.cwd(), ".claude", "skills");
    for (const dir of this._skillDirs()) {
      if (dir === projectSkills) continue; // never remove hand-authored project skills
      const skillDir = join(dir, skillName);
      if (existsSync(skillDir)) {
        try {
          rmSync(skillDir, { recursive: true, force: true });
          return { ok: true };
        } catch (e: any) {
          return { ok: false, error: String(e?.message ?? e) };
        }
      }
    }
    return { ok: false, error: `${skillName} 未安装，或仅存在于项目 .claude/skills（不可卸载）` };
  }

  /** Re-download a skill, overwriting the installed copy (removes user-dir copies
   *  first so a stale SKILL.md is replaced; project .claude/skills is untouched). */
  update(skillName: string, repo: string = "anthropics/skills"): { ok: boolean; error?: string } {
    if (!isValidSkillName(skillName) || !SKILL_REPO_RE.test(repo) || repo.includes("..")) return { ok: false, error: "Invalid skill name or repo" };
    const projectSkills = join(process.cwd(), ".claude", "skills");
    for (const dir of this._skillDirs()) {
      if (dir === projectSkills) continue;
      const skillDir = join(dir, skillName);
      if (existsSync(skillDir)) {
        try { rmSync(skillDir, { recursive: true, force: true }); } catch  (__orbloopErr) { reportError("cli.skill-installer", __orbloopErr);  /* best-effort */ }
      }
    }
    const meta = this.installFromGitHub(skillName, repo);
    return meta ? { ok: true } : { ok: false, error: `安装失败：${skillName}` };
  }

  /** Load report: valid installed skills plus directories that exist but cannot be loaded.
   *  `/skills` shows both, so a broken install is visible instead of silently absent. */
  loadReport(): SkillLoadReport {
    const installed: SkillMeta[] = [];
    const invalid: Array<{ name: string; path: string; reason: string }> = [];
    const loaded = new Set<string>();
    const bad = new Map<string, { name: string; path: string; reason: string }>();
    for (const dir of this._skillDirs()) {
      if (!existsSync(dir)) continue;
      let entries: any[] = [];
      try { entries = readdirSync(dir, { withFileTypes: true }) as any[]; } catch { continue; }
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        const name = String(d.name);
        const meta = this.loadMeta(name);
        if (meta) {
          if (!loaded.has(name)) { loaded.add(name); installed.push(meta); }
          bad.delete(name);
        } else if (!loaded.has(name) && !bad.has(name)) {
          bad.set(name, { name, path: join(dir, name), reason: "missing or unreadable SKILL.md / skill.yaml" });
        }
      }
    }
    invalid.push(...bad.values());
    return { installed, invalid };
  }

  /** List all installed skills (metadata only). Checks home + project dirs. */
  listInstalled(): SkillMeta[] {
    return this.loadReport().installed;
  }

  /** Build lightweight skill index for system prompt (~200 tokens) */
  buildSkillIndex(): string {
    const skills = this.listInstalled();
    if (skills.length === 0) return "";
    const lines = ["\n## Available Skills"];
    for (const s of skills) {
      lines.push(`- ${s.name}: ${s.description.slice(0, 80)}`);
    }
    lines.push("\nTo use a skill, call the `orbloop:load_skill` tool with the skill name.");
    return lines.join("\n");
  }

  private createStubYaml(skillName: string): string {
    return `name: ${skillName}
description: "${skillName} skill — downloaded from Claude Code ecosystem"
source: claude-code
tools:
  - Read
  - Bash
model: deepseek-v4-flash
systemPrompt: |
  You are a ${skillName} specialist.
  Use available tools to complete ${skillName}-related tasks.
  Follow the standard Claude Code skill conventions.
`;
  }
}

// ---- Helpers ----

function extractYamlField(yaml: string, field: string): string | null {
  const regex = new RegExp(`^${field}\\s*:\\s*(.+)$`, "m");
  const match = regex.exec(yaml);
  return match?.[1]?.trim()?.replace(/^["']|["']$/g, "") ?? null;
}
