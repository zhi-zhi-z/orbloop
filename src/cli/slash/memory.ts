// /memory, /skills, /install — memory & skill commands.
import { createHash } from "node:crypto";
import { exec } from "node:child_process";
import { join } from "node:path";
import { dataPath } from "../../data-home.js";
import { existsSync as fexists } from "node:fs";
import { scrubProxyEnv } from "../../security/proxy-env.js";
import type { SlashContext } from "./context.js";

export async function handleMemory(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  const sub = parsed.args[0] || "list";
  if (sub === "open" || sub === "edit") {
    const tier = parsed.args[1] || "working";
    const projectHash = createHash("md5").update(process.cwd()).digest("hex").slice(0, 16);
    const memDir = tier === "longterm" ? dataPath("memory", "global") : dataPath("memory", "projects", projectHash);
    const memPath = join(memDir, `${tier === "longterm" ? "longterm" : "working"}.jsonl`);
    if (!fexists(memPath)) { ln(`  ${A.D}Memory file not found: ${memPath}${A.R}`); return true; }
    const cmd = process.platform === "win32" ? `start "" "${memPath}"` : process.platform === "darwin" ? `open "${memPath}"` : `xdg-open "${memPath}"`;
    exec(cmd, { env: scrubProxyEnv() });
    ln(`  ${A.g}✓ Opened ${tier}.jsonl in editor${A.R}`);
    return true;
  }
  if (sub === "migrate") {
    if (parsed.args.includes("--rollback")) {
      const backup = parsed.args.find((a: string) => a !== "--rollback");
      const r = state.services.memoryStorage.rollbackLegacyMigration(backup);
      if (r.restored) {
        ln(`  ${A.g}✓ Rolled back memory migration${A.R}`);
        ln(`  ${A.D}backup restored: ${r.backupPath} | removed session facts: ${r.removedSessionFacts} | cleared tombstones: ${r.clearedTombstones}${A.R}`);
      } else {
        ln(`  ${A.r}✕ Rollback failed: ${r.error || "unknown error"}${A.R}`);
      }
      return true;
    }
    const apply = parsed.args.includes("--apply");
    const r = state.services.memoryStorage.migrateLegacy(apply);
    ln(`  ${A.w}Memory migration${apply ? "" : " (dry-run)"}${A.R}`);
    ln(`  ${A.D}legacy facts: ${r.legacyFacts} | shared/skipped: ${r.skippedShared} | migrated: ${r.migrated} | already: ${r.alreadyMigrated}${A.R}`);
    const sessions = Object.entries(r.bySession);
    if (sessions.length > 0) {
      ln(`  ${A.D}by session:${A.R}`);
      for (const [sid, n] of sessions) ln(`  ${A.D}  ${sid}: ${n}${A.R}`);
    }
    if (r.backupPath) ln(`  ${A.D}backup: ${r.backupPath}${A.R}`);
    if (!apply) ln(`  ${A.y}dry-run only — add --apply to write per-session files${A.R}`);
    return true;
  }
  if (sub === "list" || sub === "recent") {
    const memories = state.services.memoryStorage.query((parsed.args[1] || ""), 10);
    if (memories.length === 0) { ln(`  ${A.D}No memories${A.R}`); return true; }
    ln(`  ${A.w}Recent memories:${A.R}`);
    for (const m of memories.slice(0, 15)) {
      const cat = m.category || "general";
      const conf = m.confidence?.replace(/_/g, " ") || "";
      ln(`  ${A.D}[${cat}]${A.R} ${A.dim}(${conf})${A.R} ${m.fact}`);
    }
    return true;
  }
  if (sub === "count" || sub === "stats") {
    const c = state.services.memoryStorage.counts();
    const memPath = dataPath("memory");
    ln(`  ${A.D}Working: ${c.working} | Long-term: ${c.longterm} | Path: ${memPath}${A.R}`);
    ln(`  ${A.D}Usage: /memory open [working|longterm]   /memory list [keyword]   /memory count   /memory migrate [--apply|--rollback]${A.R}`);
    return true;
  }
  // Default: show counts + hint
  const c = state.services.memoryStorage.counts();
  ln(`  ${A.D}Working: ${c.working} | Long-term: ${c.longterm}${A.R}`);
  ln(`  ${A.D}/memory open [working|longterm] — edit in text editor${A.R}`);
  ln(`  ${A.D}/memory list [keyword] — show recent memories${A.R}`);
  ln(`  ${A.D}/memory migrate [--apply] — split legacy shared facts into per-session files${A.R}`);
  ln(`  ${A.D}/memory migrate --rollback [backup] — restore legacy file and undo migrated session facts${A.R}`);
  return true;
}

export async function handleSkills(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/install" && parsed.args[0]) {
    const name = parsed.args[0];
    ln(`  ${A.y}Installing: ${name}...${A.R}`);
    const meta = state.services.skillInstaller.installFromGitHub(name);
    if (meta) ln(`  ${A.g}✓ ${meta.name} — ${meta.description.slice(0, 60)}${A.R}`);
    else ln(`  ${A.r}✕ Failed. Check: https://github.com/anthropics/skills${A.R}`);
    return true;
  }
  if (parsed.command === "/skills") {
    const report = state.services.skillInstaller.loadReport();
    ln(`  ${A.D}Skills (${report.installed.length}):${A.R}`);
    for (const s of report.installed) ln(`  ${A.D}  - ${s.name}: ${s.description.slice(0, 60)}${A.R}`);
    if (report.invalid.length > 0) {
      ln(`  ${A.y}⚠ ${report.invalid.length} invalid skill director${report.invalid.length === 1 ? "y" : "ies"}:${A.R}`);
      for (const b of report.invalid) ln(`  ${A.r}  - ${b.name}: ${b.reason}${A.R} ${A.D}${b.path}${A.R}`);
    }
    return true;
  }
  return false;
}
