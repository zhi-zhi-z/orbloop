import { reportError } from "../util/error-report.js";

// =============================================================================
// Memory Storage — JSONL-backed 3-tier memory persistence
// Working Memory: ~/.ouroboros/memory/projects/{hash}/working.jsonl
// Long-term Memory: ~/.ouroboros/memory/global/longterm.jsonl
// =============================================================================

import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, statSync, copyFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { dataPath } from "../data-home.js";
import { createHash } from "node:crypto";
import { withFileLock } from "../coordination/file-lock.js";
import type { MemoryEntity, MemoryCategory, MemoryScope, ConfidenceLevel, MemoryQueryResult } from "../types/memory.js";

export interface MigrationReport {
  applied: boolean;
  legacyFacts: number;
  bySession: Record<string, number>;
  skippedShared: number;
  alreadyMigrated: number;
  migrated: number;
  backupPath?: string;
}

export class MemoryStorage {
  /** Retention caps for session digests (archive lines / memory entities). */
  static readonly DIGEST_ARCHIVE_MAX = 200;
  static readonly DIGEST_ENTITY_MAX = 50;

  private static safeSessionId(sessionId: string): string {
    return sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
  }

  /** The raw project directory this instance was created for (digests archive lives here). */
  readonly projectDir: string;
  private workingPath: string;
  private longtermPath: string;
  /** Pre-migration shared working file; read-only fallback for old data. */
  private legacyWorkingPath = "";
  private legacyTombstonesPath = "";
  private workingCache: MemoryEntity[] = [];
  private longtermCache: MemoryEntity[] = [];
  private legacyCache: MemoryEntity[] = [];
  private dirty = false;
  /** Entity ids removed via forget/decay — must stay deleted across the disk-merge. */
  private tombstoned = new Set<string>();
  private legacyTombstoned = new Set<string>();
  private globalMemDir = "";
  /** Set when THIS instance holds unflushed user edits/deletes (updateMemory /
   *  removeMemory). Unlike access-count dirt these are NOT yet on disk, so a
   *  reload-if-changed must flush them before re-reading. */
  private hasLocalChanges = false;
  /** Last seen mtimes of the tier files — change = another process wrote. */
  private diskMtimes: { working: number; longterm: number; legacy: number } = { working: -1, longterm: -1, legacy: -1 };
  /** Owner session. When set, read paths hide facts owned by other sessions. */
  readonly sessionId: string;

  constructor(projectDir: string, sessionId: string = "") {
    this.projectDir = projectDir;
    this.sessionId = sessionId;
    const projectHash = createHash("md5").update(projectDir).digest("hex").slice(0, 16);
    const projectMemDir = dataPath("memory", "projects", projectHash);
    this.globalMemDir = dataPath("memory", "global");

    // New writes go to a per-session file: two agents in the same cwd must not
    // share a working file. The old shared file stays as a read-only fallback
    // (filtered by owner) so pre-migration facts are not lost.
    const safeSession = MemoryStorage.safeSessionId(sessionId);
    const workingDir = sessionId ? join(projectMemDir, "sessions", safeSession) : projectMemDir;
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(this.globalMemDir, { recursive: true });

    this.workingPath = join(workingDir, "working.jsonl");
    this.legacyWorkingPath = sessionId ? join(projectMemDir, "working.jsonl") : "";
    this.legacyTombstonesPath = sessionId ? join(projectMemDir, "legacy-tombstones.jsonl") : "";
    this.longtermPath = join(this.globalMemDir, "longterm.jsonl");

    this.loadAll();
    this.diskMtimes = this.snapshotMtimes();
  }

  private snapshotMtimes(): { working: number; longterm: number; legacy: number } {
    const mt = (p: string): number => {
      try { return statSync(p).mtimeMs; } catch { return 0; }
    };
    return {
      working: mt(this.workingPath),
      longterm: mt(this.longtermPath),
      legacy: this.legacyWorkingPath ? mt(this.legacyWorkingPath) : 0,
    };
  }

  /**
   * Read-side ownership guard. Global (and bare "project") facts stay shared by
   * design; session/project facts owned by another session are hidden. No
   * sessionId = legacy/unscoped behavior (tests and non-agent callers).
   */
  private visible(m: MemoryEntity): boolean {
    if (!this.sessionId) return true;
    const scope = String(m.scope ?? "");
    if (scope === "global" || scope === "project") return true;
    if (scope === `session:${this.sessionId}`) return true;
    if (scope === `project:${this.sessionId}`) return true;
    if (scope.startsWith("session:") || scope.startsWith("project:")) return false;
    return true;
  }

  /** All entities this store may read: per-session + long-term + legacy shared. */
  private allMemories(): MemoryEntity[] {
    return [...this.longtermCache, ...this.workingCache, ...this.legacyCache].filter((m) => this.visible(m));
  }

  private loadIds(path: string): Set<string> {
    const ids = new Set<string>();
    if (!path || !existsSync(path)) return ids;
    try {
      for (const line of readFileSync(path, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const id = typeof parsed === "string" ? parsed : parsed?.id;
          if (typeof id === "string" && id) ids.add(id);
        } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* skip corrupt line */ }
      }
    } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* unreadable tombstone file */ }
    return ids;
  }

  private writeIds(path: string, ids: Set<string>): void {
    if (!path) return;
    const body = [...ids].map((id) => JSON.stringify({ id })).join("\n") + (ids.size ? "\n" : "");
    // Tombstones must persist: silently dropping them resurrects deleted
    // memories after restart. Failures surface to the caller/flush.
    writeFileSync(path, body, "utf-8");
  }

  private markLegacyTombstone(id: string): void {
    this.legacyTombstoned.add(id);
  }

  /**
   * Cross-process freshness check — call at the top of every read path. Another
   * process (the system engine applying a user's memory edit, or a peer agent
   * auto-storing a fact) may rewrite the tier files behind this instance; if so,
   * reload the caches so THIS agent sees the change immediately — no restart and
   * no desktop broadcast needed. Pending local edits/deletes are flushed first so
   * they can never be clobbered by the reload.
   */
  reloadIfChanged(): void {
    try {
      if (this.dirty && this.hasLocalChanges) this.flushToDisk();
      const m = this.snapshotMtimes();
      if (m.working !== this.diskMtimes.working || m.longterm !== this.diskMtimes.longterm || m.legacy !== this.diskMtimes.legacy) {
        this.loadAll();
        this.diskMtimes = m;
      }
    } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* a read must never throw over a stale cache */ }
  }

  /** Write a memory fact to the appropriate tier */
  write(params: {
    fact: string;
    category: MemoryCategory;
    scope: MemoryScope;
    source: MemoryEntity["source"];
    confidence: ConfidenceLevel;
    ttl?: number;
    conflicts?: string[]; // negativeFacts: patterns of old memories this contradicts
  }): MemoryEntity {
    const entity: MemoryEntity = {
      id: `mem-${randomUUID().slice(0, 8)}`,
      fact: params.fact,
      category: params.category,
      scope: params.scope,
      source: params.source,
      confidence: params.confidence,
      timestamp: Date.now(),
      accessCount: 0,
      lastAccessed: Date.now(),
      ttl: params.ttl,
      negativeFacts: params.conflicts,
    };

    // If this corrects old memories, mark them as deprecated
    if (params.conflicts && params.conflicts.length > 0) {
      for (const pattern of params.conflicts) {
        const regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        for (const cache of [this.workingCache, this.longtermCache]) {
          for (const m of cache) {
            if (!m.negativeFacts) m.negativeFacts = [];
            if (regex.test(m.fact) && !m.negativeFacts.includes(entity.id)) {
              m.negativeFacts.push(entity.id);
            }
          }
        }
      }
      this.dirty = true;
    }

    const isLongTerm = params.confidence === "user_confirmed" || params.scope === "global";
    const targetPath = isLongTerm ? this.longtermPath : this.workingPath;
    const targetCache = isLongTerm ? this.longtermCache : this.workingCache;

    targetCache.push(entity);
    appendFileSync(targetPath, JSON.stringify(entity) + "\n", "utf-8");
    this.dirty = true;

    return entity;
  }

  /**
   * Persist a session digest:
   *  1. append-only `digests.jsonl` in the project dir — one line per session,
   *     newest digest replaces the old one for that session, capped oldest-out;
   *  2. one queryable `session_digest` memory entity per session (replaces the
   *     previous one), so the ordinary keyword query surfaces it.
   */
  writeSessionDigest(input: { sessionId: string; summary: string; openTasks: string[] }): void {
    const sessionId = String(input.sessionId ?? "");
    const summary = String(input.summary ?? "");
    const openTasks = Array.isArray(input.openTasks) ? input.openTasks.map((t) => String(t)) : [];

    // 1) archive
    const digestPath = join(this.projectDir, "digests.jsonl");
    let records: Array<Record<string, unknown>> = [];
    try {
      if (existsSync(digestPath)) {
        records = readFileSync(digestPath, "utf-8")
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => {
            try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; }
          })
          .filter((r): r is Record<string, unknown> => r !== null);
      }
    } catch { records = []; }
    records = records.filter((r) => r.sessionId !== sessionId);
    records.push({ sessionId, summary, openTasks, writtenAt: Date.now() });
    if (records.length > MemoryStorage.DIGEST_ARCHIVE_MAX) {
      records = records.slice(records.length - MemoryStorage.DIGEST_ARCHIVE_MAX);
    }
    try {
      mkdirSync(this.projectDir, { recursive: true });
      writeFileSync(digestPath, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""), "utf-8");
    } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* best-effort archive */ }

    // 2) one memory entity per session (old one tombstoned, never accumulated)
    const isMine = (m: MemoryEntity): boolean =>
      m.category === "session_digest" && m.source?.sessionId === sessionId;
    for (const m of [...this.workingCache, ...this.longtermCache]) {
      if (isMine(m)) this.tombstoned.add(m.id);
    }
    for (const m of this.legacyCache) {
      if (isMine(m)) this.markLegacyTombstone(m.id);
    }
    this.workingCache = this.workingCache.filter((m) => !isMine(m));
    this.longtermCache = this.longtermCache.filter((m) => !isMine(m));
    this.legacyCache = this.legacyCache.filter((m) => !isMine(m));

    const fact = `会话摘要（${sessionId}）：${summary}` +
      (openTasks.length > 0 ? `\n未完成任务：${openTasks.join("；")}` : "");
    this.write({
      fact,
      category: "session_digest",
      scope: `session:${sessionId}`,
      source: { agentId: "system", sessionId },
      confidence: "auto_high",
    });

    // 3) retention — keep only the newest DIGEST_ENTITY_MAX digest entities
    const digests = [...this.workingCache, ...this.longtermCache, ...this.legacyCache]
      .filter((m) => m.category === "session_digest")
      .sort((a, b) => a.timestamp - b.timestamp);
    if (digests.length > MemoryStorage.DIGEST_ENTITY_MAX) {
      const drop = new Set(digests.slice(0, digests.length - MemoryStorage.DIGEST_ENTITY_MAX).map((m) => m.id));
      for (const id of drop) {
        this.tombstoned.add(id);
        this.markLegacyTombstone(id);
      }
      this.workingCache = this.workingCache.filter((m) => !drop.has(m.id));
      this.longtermCache = this.longtermCache.filter((m) => !drop.has(m.id));
      this.legacyCache = this.legacyCache.filter((m) => !drop.has(m.id));
    }

    this.hasLocalChanges = true;
    this.dirty = true;
    this.flushToDisk();
  }

  /** Which session owns this fact? Empty = shared (global / bare project). */
  private ownerSession(m: MemoryEntity): string {
    const scope = String(m.scope ?? "");
    // Scope is the ownership declaration; source.sessionId only identifies who
    // wrote it (a global fact can be written by s1 and still belong to all).
    if (scope === "global" || scope === "project") return "";
    if (scope.startsWith("session:")) return scope.slice("session:".length);
    if (scope.startsWith("project:")) return scope.slice("project:".length);
    return String(m.source?.sessionId ?? "");
  }

  /**
   * Split the pre-migration shared `working.jsonl` by owner into per-session
   * files. Dry-run by default; `apply` backs up the legacy file, writes the
   * per-session files, and tombstones migrated ids (idempotent). Global/bare
   * project facts are shared by design and stay in the legacy file.
   */
  migrateLegacy(apply: boolean = false): MigrationReport {
    const report: MigrationReport = {
      applied: apply,
      legacyFacts: 0,
      bySession: {},
      skippedShared: 0,
      alreadyMigrated: 0,
      migrated: 0,
    };
    if (!this.legacyWorkingPath || !existsSync(this.legacyWorkingPath)) return report;

    const legacy = this.loadFile(this.legacyWorkingPath);
    report.legacyFacts = legacy.length;
    const tombstones = this.loadIds(this.legacyTombstonesPath);
    const groups = new Map<string, MemoryEntity[]>();

    for (const m of legacy) {
      if (tombstones.has(m.id)) {
        report.alreadyMigrated++;
        continue;
      }
      const owner = this.ownerSession(m);
      if (!owner) {
        report.skippedShared++;
        continue;
      }
      const list = groups.get(owner) ?? [];
      list.push(m);
      groups.set(owner, list);
    }
    for (const [sid, list] of groups) report.bySession[sid] = list.length;

    if (!apply || groups.size === 0) return report;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${this.legacyWorkingPath}.bak-${stamp}`;
    try {
      copyFileSync(this.legacyWorkingPath, backup);
      report.backupPath = backup;
    } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* migration can proceed without a backup; report omits the path */ }

    const projectMemDir = dirname(this.legacyWorkingPath);
    withFileLock(this.legacyWorkingPath, () => {
      // Two agents may run migrate --apply concurrently: the second waiter must
      // re-read tombstones written by the first, or its stale in-memory set would
      // overwrite the file and make the first agent's facts reappear.
      const diskTombs = this.loadIds(this.legacyTombstonesPath);
      for (const id of diskTombs) this.legacyTombstoned.add(id);
      for (const [sid, list] of groups) {
        const dir = join(projectMemDir, "sessions", MemoryStorage.safeSessionId(sid));
        mkdirSync(dir, { recursive: true });
        const target = join(dir, "working.jsonl");
        // Serialize with normal per-session flushes while we merge.
        withFileLock(target, () => {
          const existing = this.loadFile(target);
          const byId = new Map(existing.map((m) => [m.id, m]));
          for (const m of list) {
            if (diskTombs.has(m.id) || byId.has(m.id)) {
              // Already migrated (or pre-existing in the target): make sure the
              // legacy copy is tombstoned so it cannot resurface as a duplicate.
              report.alreadyMigrated++;
              this.markLegacyTombstone(m.id);
              continue;
            }
            byId.set(m.id, m);
            report.migrated++;
            this.markLegacyTombstone(m.id);
          }
          const body = [...byId.values()].map((m) => JSON.stringify(m)).join("\n") + (byId.size ? "\n" : "");
          const tmp = `${target}.tmp`;
          writeFileSync(tmp, body, "utf-8");
          renameSync(tmp, target);
        });
      }
      this.writeIds(this.legacyTombstonesPath, this.legacyTombstoned);
    });

    this.loadAll();
    this.diskMtimes = this.snapshotMtimes();
    return report;
  }

  /**
   * Roll back the last legacy migration: restore `working.jsonl` from its backup,
   * remove migrated ids from per-session files (using the tombstones), and clear
   * tombstones. Intended for the operator who ran `--apply` and wants the old
   * shared view back; per-session facts that existed before migration still stay
   * (only ids recorded in tombstones are removed).
   */
  rollbackLegacyMigration(backupPath?: string): {
    restored: boolean;
    backupPath?: string;
    removedSessionFacts: number;
    clearedTombstones: number;
    error?: string;
  } {
    const empty = { restored: false, removedSessionFacts: 0, clearedTombstones: 0 };
    if (!this.legacyWorkingPath) return { ...empty, error: "No legacy working file for this session." };
    const projectMemDir = dirname(this.legacyWorkingPath);
    let backup = backupPath;
    if (!backup) {
      try {
        const files = readdirSync(projectMemDir).filter((f) => f.startsWith("working.jsonl.bak-")).sort();
        backup = files.length ? join(projectMemDir, files[files.length - 1]) : undefined;
      } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr);  /* no backup dir */ }
    }
    if (!backup || !existsSync(backup)) return { ...empty, error: "No migration backup found to roll back to." };

    return withFileLock(this.legacyWorkingPath, () => {
      const tombstones = this.loadIds(this.legacyTombstonesPath);
      let removed = 0;
      const sessionsDir = join(projectMemDir, "sessions");
      if (existsSync(sessionsDir)) {
        for (const d of readdirSync(sessionsDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const target = join(sessionsDir, d.name, "working.jsonl");
          if (!existsSync(target)) continue;
          withFileLock(target, () => {
            const existing = this.loadFile(target);
            const keep = existing.filter((m) => !tombstones.has(m.id));
            if (keep.length === existing.length) return;
            removed += existing.length - keep.length;
            const tmp = `${target}.rollback-tmp`;
            writeFileSync(tmp, keep.map((m) => JSON.stringify(m)).join("\n") + (keep.length ? "\n" : ""), "utf-8");
            renameSync(tmp, target);
          });
        }
      }
      const tmpBackup = `${this.legacyWorkingPath}.rollback-tmp`;
      copyFileSync(backup, tmpBackup);
      renameSync(tmpBackup, this.legacyWorkingPath);
      this.writeIds(this.legacyTombstonesPath, new Set());
      this.legacyTombstoned.clear();
      this.loadAll();
      this.diskMtimes = this.snapshotMtimes();
      return { restored: true, backupPath: backup, removedSessionFacts: removed, clearedTombstones: tombstones.size };
    });
  }

  /** Extract keywords: Chinese bigrams + English words */
  private tokenize(text: string): string[] {
    const tokens: string[] = [];
    // English words
    const words = text.toLowerCase().match(/[a-z0-9_]+/g) || [];
    tokens.push(...words.filter(w => w.length > 1));
    // Chinese characters (CJK Unified + Ext A + Compat) → bigrams
    const cjk = /[一-鿿㐀-䶿豈-﫿]/g;
    const chinese = text.match(cjk)?.join("") || "";
    for(let i=0; i<chinese.length-1; i++) tokens.push(chinese.slice(i, i+2));
    // Single chars for short queries
    if(tokens.length===0) for(const c of chinese) tokens.push(c);
    return [...new Set(tokens)];
  }

  /** Query memories by keyword matching across both tiers */
  query(
    searchText: string,
    topK: number = 10,
    categories?: MemoryCategory[],
  ): MemoryEntity[] {
    this.reloadIfChanged();
    const keywords = this.tokenize(searchText);
    if (keywords.length === 0) return [];

    const allMemories = this.allMemories()
      .filter((m) => !categories || categories.includes(m.category))
      .filter((m) => {
        if (m.ttl && Date.now() - m.timestamp > m.ttl) return false;
        return true;
      });

    // Score: keyword match + category boost + confidence + recency.
    // `matched` counts only real fact hits: recency/confidence must not turn an
    // unrelated memory into a top-K filler for every query.
    const now = Date.now();
    const scored = allMemories.map((m) => {
      let score = 0;
      let matched = 0;
      const factLower = m.fact.toLowerCase();
      for (const kw of keywords) {
        if (factLower.includes(kw)) { score += 10; matched++; }
        if (m.category.includes(kw)) score += 8; // category match boosted
        if (m.scope.includes(kw)) score += 3;
      }
      // Recency boost (newer = higher)
      const ageHours = (Date.now() - m.timestamp) / (1000 * 60 * 60);
      score += Math.max(0, 5 - ageHours * 0.1);
      // Confidence boost
      if (m.confidence === "user_confirmed") score += 20;
      if (m.confidence === "auto_high") score += 10;
      // Access count boost
      score += Math.min(m.accessCount, 5);
      return { entity: m, score, matched };
    }).filter((s) => s.matched > 0);

    scored.sort((a, b) => b.score - a.score);

    // Mark accessed
    for (const s of scored.slice(0, topK)) {
      s.entity.accessCount++;
      s.entity.lastAccessed = Date.now();
    }

    this.dirty = true;
    return scored.slice(0, topK).map((s) => s.entity);
  }

  /** Most recent non-expired memories across both tiers, newest first. */
  recent(limit: number = 10): MemoryEntity[] {
    this.reloadIfChanged();
    return this.allMemories()
      .filter((m) => !(m.ttl && Date.now() - m.timestamp > m.ttl))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  /** Explicitly forget a memory by pattern match (only facts this store owns). */
  forget(pattern: string): number {
    const regex = new RegExp(pattern, "i");
    let removed = 0;

    this.workingCache = this.workingCache.filter((m) => {
      if (regex.test(m.fact) && this.visible(m)) { removed++; this.tombstoned.add(m.id); return false; }
      return true;
    });
    this.longtermCache = this.longtermCache.filter((m) => {
      if (regex.test(m.fact) && this.visible(m)) { removed++; this.tombstoned.add(m.id); return false; }
      return true;
    });
    this.legacyCache = this.legacyCache.filter((m) => {
      if (regex.test(m.fact) && this.visible(m)) { removed++; this.markLegacyTombstone(m.id); return false; }
      return true;
    });

    if (removed > 0) {
      this.flushToDisk();
    }
    return removed;
  }

  /** In-place edit of one memory's fact / category. The entity stays in whatever
   *  tier it currently lives in — edits never migrate tiers (only write() re-tiers). */
  updateMemory(id: string, patch: { fact?: string; category?: MemoryCategory }): { ok: boolean; error?: string } {
    const found = this.workingCache.find((m) => m.id === id && this.visible(m)) ?? this.longtermCache.find((m) => m.id === id && this.visible(m));
    if (!found) {
      // Legacy fact: adopt it into this session's file so the edit persists.
      const legacy = this.legacyCache.find((m) => m.id === id && this.visible(m));
      if (!legacy) return { ok: false, error: "memory not found" };
      this.legacyCache = this.legacyCache.filter((m) => m.id !== id);
      this.markLegacyTombstone(id);
      const adopted: MemoryEntity = { ...legacy, ...patch, timestamp: Date.now(), lastAccessed: Date.now() };
      this.workingCache.push(adopted);
      this.hasLocalChanges = true;
      this.dirty = true;
      return { ok: true };
    }
    if (patch.fact !== undefined) found.fact = patch.fact;
    if (patch.category !== undefined) found.category = patch.category;
    this.hasLocalChanges = true;
    this.dirty = true;
    return { ok: true };
  }

  /** Delete one memory by id. Tombstoned so the removal survives the disk-merge —
   *  deleting a memory is terminal for that fact (mirrors forget()). */
  removeMemory(id: string): { ok: boolean; error?: string } {
    const before = this.workingCache.length + this.longtermCache.length + this.legacyCache.length;
    this.workingCache = this.workingCache.filter((m) => m.id !== id || !this.visible(m));
    this.longtermCache = this.longtermCache.filter((m) => m.id !== id || !this.visible(m));
    this.legacyCache = this.legacyCache.filter((m) => {
      if (m.id === id && this.visible(m)) { this.markLegacyTombstone(id); return false; }
      return true;
    });
    if (this.workingCache.length + this.longtermCache.length + this.legacyCache.length === before) {
      return { ok: false, error: "memory not found" };
    }
    this.tombstoned.add(id);
    this.hasLocalChanges = true;
    this.dirty = true;
    return { ok: true };
  }

  private get archivePath(): string {
    return join(this.globalMemDir, "..", "archive.jsonl");
  }

  /** Decay old working memories → archive tier instead of deleting */
  decay(maxAgeDays: number = 30): number {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const keep: MemoryEntity[] = [];
    const archived: MemoryEntity[] = [];
    for (const m of this.workingCache) {
      if (m.lastAccessed > cutoff) keep.push(m);
      else archived.push(m);
    }
    this.workingCache = keep;
    if (archived.length > 0) {
      // Append to archive
      for (const m of archived) {
        this.tombstoned.add(m.id); // remove from working tier across the disk-merge
        appendFileSync(this.archivePath, JSON.stringify(m) + "\n", "utf-8");
      }
      this.flushToDisk();
    }
    return archived.length;
  }

  /** Query archive (for /memory archive) */
  queryArchive(query: string, limit: number = 10): MemoryQueryResult[] {
    const keywords = this.tokenize(query);
    if (keywords.length === 0) return [];
    const results: MemoryQueryResult[] = [];
    try {
      const raw = readFileSync(this.archivePath, "utf-8");
      const archived = raw.split("\n").filter(Boolean).map(l => JSON.parse(l) as MemoryEntity);
      for (const m of archived) {
        let score = 0;
        for (const kw of keywords) {
          if (m.fact.includes(kw)) score += 8;
        }
        if (score > 0) {
          results.push({
            entity: m,
            score,
            source: "archive" as any,
            conflictingEntities: (m.negativeFacts || []).map(id => archived.find(a => a.id === id)).filter(Boolean) as MemoryEntity[],
          });
        }
      }
      results.sort((a, b) => b.score - a.score);
    } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr); }
    return results.slice(0, limit);
  }

  /** Count of memories in each tier */
  counts(): { working: number; longterm: number; archive?: number } {
    this.reloadIfChanged();
    let archiveCount = 0;
    try { archiveCount = readFileSync(this.archivePath, "utf-8").split("\n").filter(Boolean).length; } catch  (__ouroborosErr) { reportError("memory.storage", __ouroborosErr); }
    return {
      working: [...this.workingCache, ...this.legacyCache].filter((m) => this.visible(m)).length,
      longterm: this.longtermCache.filter((m) => this.visible(m)).length,
      archive: archiveCount,
    };
  }

  /** Consolidate similar memories within same category. Returns merged facts. Call periodically (daily/weekly). */
  consolidate(): string[] {
    const merged: string[] = [];
    // Group by category
    const byCategory = new Map<string, MemoryEntity[]>();
    for (const m of this.allMemories()) {
      const list = byCategory.get(m.category) || [];
      list.push(m);
      byCategory.set(m.category, list);
    }
    for (const [cat, mems] of byCategory) {
      if (mems.length < 5) continue; // need at least 5 for consolidation
      // Find memories with overlapping keywords
      const processed = new Set<string>();
      for (let i = 0; i < mems.length; i++) {
        if (processed.has(mems[i].id)) continue;
        const similar: MemoryEntity[] = [mems[i]];
        for (let j = i + 1; j < mems.length; j++) {
          if (processed.has(mems[j].id)) continue;
          // Simple overlap: >50% shared bigrams
          const a = new Set(this.tokenize(mems[i].fact));
          const b = new Set(this.tokenize(mems[j].fact));
          const intersection = new Set([...a].filter(x => b.has(x)));
          const union = new Set([...a, ...b]);
          if (union.size > 0 && intersection.size / union.size > 0.5) {
            similar.push(mems[j]);
            processed.add(mems[j].id);
          }
        }
        if (similar.length >= 3) {
          processed.add(mems[i].id);
          // Merge: take the newest fact as primary, append older ones as context
          similar.sort((a, b) => b.timestamp - a.timestamp);
          const primary = similar[0].fact;
          const context = similar.slice(1).map(m => m.fact.slice(0, 60)).join("; ");
          merged.push(`[${cat}] ${primary} (also: ${context})`);
        }
      }
    }
    return merged;
  }

  /**
   * Save dirty state to disk. Multiple instances share the same memory files
   * (same cwd → same project hash), so a naive full-file rewrite would clobber
   * another instance's appended entities. Instead we lock each tier file and
   * merge what's on disk with our cache (keyed by entity id, cache wins),
   * then write atomically (tmp + rename). Tombstones from forget/decay are
   * applied so removals survive the merge.
   */
  flushToDisk(): void {
    if (!this.dirty) return;
    withFileLock(this.workingPath, () => {
      const disk = this.loadFile(this.workingPath);
      const merged = this.mergeByEntityId(disk, this.workingCache);
      this.workingCache = this.writeEntities(this.workingPath, merged);
    });
    withFileLock(this.longtermPath, () => {
      const disk = this.loadFile(this.longtermPath);
      const merged = this.mergeByEntityId(disk, this.longtermCache);
      this.longtermCache = this.writeEntities(this.longtermPath, merged);
    });
    if (this.legacyTombstonesPath) this.writeIds(this.legacyTombstonesPath, this.legacyTombstoned);
    this.tombstoned.clear();
    this.hasLocalChanges = false;
    this.dirty = false;
    this.diskMtimes = this.snapshotMtimes();
  }

  /** disk entities ∪ cache entities, keyed by id (cache is fresher, wins collisions). */
  private mergeByEntityId(disk: MemoryEntity[], cache: MemoryEntity[]): MemoryEntity[] {
    const byId = new Map<string, MemoryEntity>();
    for (const m of disk) byId.set(m.id, m);
    for (const m of cache) byId.set(m.id, m);
    return [...byId.values()];
  }

  /** Atomically rewrite a tier file (applying tombstones); returns the persisted list. */
  private writeEntities(path: string, entities: MemoryEntity[]): MemoryEntity[] {
    const filtered = entities.filter((m) => !this.tombstoned.has(m.id));
    const content = filtered.map((m) => JSON.stringify(m)).join("\n") + (filtered.length > 0 ? "\n" : "");
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, content, "utf-8");
      renameSync(tmp, path);
    } catch (primaryErr) {
      // Fallback: direct write (e.g. tmp rename fails) — still correct enough.
      try { writeFileSync(path, content, "utf-8"); } catch (fallbackErr: any) {
        throw new Error(`MemoryStorage: failed to persist ${path}: ${fallbackErr?.message ?? primaryErr}`);
      }
    }
    return filtered;
  }

  private loadAll(): void {
    this.workingCache = this.loadFile(this.workingPath);
    this.longtermCache = this.loadFile(this.longtermPath);
    this.legacyTombstoned = this.loadIds(this.legacyTombstonesPath);
    this.legacyCache = this.legacyWorkingPath && this.legacyWorkingPath !== this.workingPath
      ? this.loadFile(this.legacyWorkingPath).filter((m) => !this.legacyTombstoned.has(m.id))
      : [];
  }

  private loadFile(path: string): MemoryEntity[] {
    if (!existsSync(path)) return [];
    try {
      const raw = readFileSync(path, "utf-8");
      return raw
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try { return JSON.parse(line) as MemoryEntity; } catch { return null; }
        })
        .filter((m): m is MemoryEntity => m !== null);
    } catch {
      return [];
    }
  }
}
