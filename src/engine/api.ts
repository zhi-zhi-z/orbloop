// =============================================================================
// Engine API — desktop `engine*` commands + preview helpers + EngineHandle.
// Extracted from src/repl.ts (pure move, signatures unchanged).
//
// Dependency direction: no import from ../repl.js. The repl composition root
// injects runtimeState + save/coord/sandbox closures via configureEngineApi()
// and imports only the EngineHandle TYPE from here → no runtime cycle.
// =============================================================================
import { openSync, readSync, closeSync, readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { dataPath } from "../data-home.js";
import { reportError } from "../util/error-report.js";
import * as groups from "../coordination/groups.js";
import { rebuildTaskTreeFromTranscript, overlayLive, subtaskToNode, type TaskTreeData } from "../orchestration/task-tree.js";
import { saveUserWorkflow, slugify } from "../recipes/recipe-save.js";
import { forkSession } from "../session/fork.js";
import { rewindTo } from "../session/rewind.js";
import { writeForkTranscript, archiveSessionData, saveSessionState as saveSessionStatePersist } from "../session/persist.js";
import type { ReadyRuntimeState } from "../runtime/state.js";
import type { BashSandbox } from "../virtualization/bash-sandbox.js";
import { detectCapabilities } from "../terminal/detector.js";
import { estimateTokenCount } from "../llm/token-counter.js";
import { GitIntegration } from "../project/git.js";
import type { loadConfig } from "../config/loader.js";
import { checkWorkspaceChoice, getWorkspaceRoot, setSelectedWorkspace, setSecurityPathsConfig } from "../security/paths.js";
import { listSessionFiles, resetSessionFileIndex, type SessionFileDTO } from "../session/file-index.js";
import type { MemoryCategory } from "../types/memory.js";

// ---- composition-root injected context -------------------------------------
// The repl composition root owns runtimeState and configures this context at
// module init. api.ts no longer imports repl (no runtime edge back), so it can
// be loaded independently and later moved to a per-instance EngineContext.
interface EngineApiContext {
  readonly state: ReadyRuntimeState;
  saveSessionState: () => void;
  effectiveCoordCtxWin: () => number;
  createBashSandbox: () => BashSandbox;
}
let apiContext: EngineApiContext | null = null;
export function configureEngineApi(ctx: EngineApiContext): void { apiContext = ctx; }
function engineCtx(): EngineApiContext {
  if (!apiContext) throw new Error("engine API context not configured (repl composition root must load first)");
  return apiContext;
}

/** Runtime handle handed to the desktop engine child (src/engine.ts). */
/** Full task tree for THIS engine's session: transcript-rebuilt history + live
 *  in-memory overlay. The desktop `task_tree` command (no sessionId) routes here;
 *  closed sessions are rebuilt from the shared append-only transcript by the
 *  hidden system engine instead (that path never overlays live state). */
export function engineTaskTree(): TaskTreeData {
  const st = engineCtx().state;
  const rebuilt = rebuildTaskTreeFromTranscript(dataPath("sessions", st.sessionId, "transcript.jsonl"), st.sessionId);
  // todoList is cleared once every task completes — only overlay when the live
  // lists actually hold something, or the rebuilt history would be replaced by an
  // empty live list.
  const liveTodos = st.todoList.length > 0 ? st.todoList.map((t) => ({ id: t.id, content: t.content, status: t.status })) : null;
  const liveSubtasks = st.services.subtaskRegistry && st.services.subtaskRegistry.listAll().length > 0 ? st.services.subtaskRegistry.listAll().map(subtaskToNode) : null;
  return { sessionId: st.sessionId, ...overlayLive(rebuilt, liveTodos, liveSubtasks) };
}

/** Desktop `checkpoint_create` — mirror of the /checkpoint slash command. */
export function engineCreateCheckpoint(label?: string): { ok: boolean; checkpoint?: { id: string; createdAt: number; label: string }; error?: string } {
  try {
    const c = engineCtx().state.services.checkpointManager.create({
      messages: engineCtx().state.conversationHistory.slice(),
      sharedState: {},
      budgets: {},
      label: label && label.trim() ? label.trim() : `desktop-${Date.now()}`,
      transcriptLineCount: engineCtx().state.services.transcript?.count,
    });
    return { ok: true, checkpoint: { id: c.checkpointId, createdAt: c.createdAt, label: c.label } };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `checkpoint_list` — all checkpoints for this session (newest first). */
export function engineListCheckpoints(): { ok: boolean; checkpoints?: Array<{ id: string; createdAt: number; label: string }>; error?: string } {
  try {
    return { ok: true, checkpoints: engineCtx().state.services.checkpointManager.list() };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `checkpoint_rewind` — mirror of /rewind: durable transcript boundary
 *  when the checkpoint recorded one; files are not rolled back (warning returned). */
export function engineRewind(checkpointId: string): { ok: boolean; checkpointId: string; messagesRestored: number; messages?: any[]; durable?: boolean; warning?: string; transcriptBackupPath?: string; error?: string } {
  try {
    const stateRef = { contentLines: [] as string[], sharedState: {} as Record<string, unknown>, messages: [] as any[] };
    const res = rewindTo(checkpointId, engineCtx().state.services.checkpointManager, engineCtx().state.services.bus, engineCtx().state.services.transcript, engineCtx().state.sessionId, stateRef);
    if (!res.success) return { ok: false, checkpointId, messagesRestored: 0, error: res.error || "rewind failed" };
    engineCtx().state.conversationHistory.length = 0;
    engineCtx().state.conversationHistory.push(...stateRef.messages);
    try { saveSessionStatePersist(engineCtx().state); } catch  (__orbloopErr) { reportError("engine.api", __orbloopErr); }
    return { ok: true, checkpointId, messagesRestored: res.messagesRestored, messages: stateRef.messages, durable: res.durable, ...(res.transcriptBackupPath ? { transcriptBackupPath: res.transcriptBackupPath } : {}), ...(res.warning ? { warning: res.warning } : {}) };
  } catch (e: any) {
    return { ok: false, checkpointId, messagesRestored: 0, error: e?.message ?? String(e) };
  }
}

/** Desktop `clear_history` — WeChat-style wipe of one session's chat. A live
 *  (own) session additionally clears the in-memory conversation; a foreign
 *  session (system-engine path) is handled on disk. The transcript + session-
 *  state are ARCHIVED (renamed to a dated .bak — recoverable, NOT the terminal
 *  session_delete), a fresh empty transcript is left so appends/resume continue
 *  cleanly, and the session dir / meta.json owner identity / checkpoints are
 *  kept — the agent contact never disappears, only its messages do. */
export function engineClearHistory(sid: string): { ok: boolean; live?: boolean; error?: string } {
  const target = sid && sid.trim() ? sid.trim() : engineCtx().state.sessionId;
  const own = target === engineCtx().state.sessionId;
  if (own) {
    if (engineCtx().state.mainQueryActive) return { ok: false, error: "代理正在回复中，请稍后再清空聊天记录。" };
    engineCtx().state.conversationHistory.length = 0;
    engineCtx().state.userInputs.length = 0;
    engineCtx().state.ctxUsage = 0;
    engineCtx().state.tokenRate = 0;
    engineCtx().state.globalLoopAborted = false;
    engineCtx().state.activeGoal = "";
    engineCtx().state.activeGoalSession = "";
    engineCtx().state.goalRow = null;
  }
  archiveSessionData(target);
  if (own) {
    // Rebuild the file index from the fresh (empty) transcript next time it is
    // asked for — otherwise its byte watermark still points into the archived file.
    resetSessionFileIndex(engineCtx().state.sessionId);
    try { saveSessionStatePersist(engineCtx().state); } catch  (__orbloopErr) { reportError("engine.api", __orbloopErr); }
  }
  return { ok: true, live: own };
}

/** Desktop `session_fork` — mirror of /fork + the minimal-transcript fix so the
 *  forked session resumes with its conversation intact. */
export function engineFork(): { ok: boolean; newSessionId?: string; messageCount?: number; error?: string } {
  try {
    saveSessionStatePersist(engineCtx().state);
    const fork = forkSession(engineCtx().state.services.config, detectCapabilities(), process.cwd(), engineCtx().state.conversationHistory as any, {});
    writeForkTranscript(fork.newSessionId, engineCtx().state.conversationHistory as any);
    return { ok: true, newSessionId: fork.newSessionId, messageCount: fork.messageCount };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `instances_list` — live blackboard view (self + other instances). */
export function engineListInstances(): any[] {
  try { return (engineCtx().state.services.blackboard?.list() ?? []).map((o) => o as any); } catch { return []; }
}

/** Desktop `permissions_list` — active JIT tokens. */
export function engineListJitTokens(): any[] {
  try { return engineCtx().state.services.jitPermissions.listActive().map((t) => t as any); } catch { return []; }
}

/** Desktop `permissions_revoke` — revoke a JIT token. */
export function engineRevokeJitToken(tokenId: string): { ok: boolean; error?: string } {
  try {
    return engineCtx().state.services.jitPermissions.revoke(tokenId) ? { ok: true } : { ok: false, error: "token not found" };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `memory_list` — keyword search or recent entries + tier counts. */
export function engineListMemory(keyword?: string): { entries: any[]; counts: { working: number; longterm: number } } {
  try {
    const counts = engineCtx().state.services.memoryStorage.counts();
    const entities = keyword && keyword.trim()
      ? engineCtx().state.services.memoryStorage.query(keyword.trim(), 30)
      : engineCtx().state.services.memoryStorage.recent(30);
    return {
      entries: entities.map((m: any) => ({
        id: m.id,
        content: m.fact,
        category: m.category,
        scope: m.scope,
        tier: m.scope === "global" || m.confidence === "user_confirmed" ? "longterm" : "working",
        updatedAt: new Date(m.timestamp).toISOString(),
      })),
      counts,
    };
  } catch (e: any) {
    return { entries: [], counts: { working: 0, longterm: 0 } };
  }
}

/** Desktop `memory_update` — persist a user's edit of a memory fact/category. The
 *  tier is untouched (an edit never migrates a memory across tiers). Flushes right
 *  away so every OTHER live engine picks the edit up via reloadIfChanged. */
export function engineUpdateMemory(id: string, patch: { fact?: string; category?: string }): { ok: boolean; error?: string } {
  try {
    const r = engineCtx().state.services.memoryStorage.updateMemory(id, {
      fact: patch.fact,
      ...(patch.category !== undefined ? { category: patch.category as MemoryCategory } : {}),
    });
    if (r.ok) engineCtx().state.services.memoryStorage.flushToDisk();
    return r;
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `memory_delete` — remove one memory by id (terminal for that fact). */
export function engineDeleteMemory(id: string): { ok: boolean; error?: string } {
  try {
    const r = engineCtx().state.services.memoryStorage.removeMemory(id);
    if (r.ok) engineCtx().state.services.memoryStorage.flushToDisk();
    return r;
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `workflow_list` / `recipe_list` — the shared workflow registry (recipes
 *  persist as project workflows in .orbloop/skills/workflows/, so both lists
 *  draw from the same registry). */
export function engineListWorkflows(): any[] {
  try {
    return engineCtx().state.services.workflowRegistry.listAll().map((w: any) => ({
      name: w?.definition?.name ?? w?.id ?? "",
      description: w?.definition?.description ?? "",
      triggers: [w?.definition?.trigger].filter(Boolean),
      source: w?.source ?? "project",
      path: w?.path ?? "",
    }));
  } catch { return []; }
}

/** Desktop `workflow_create` — persist a user-authored multi-step workflow as a
 *  project workflow YAML, then reload the registry so it is runnable immediately
 *  (both by live agents via run_recipe and by the desktop list via workflow_list). */
export function engineCreateWorkflow(opts: { name: string; description?: string; steps: Array<{ prompt: string; tools?: string[] }> }): { ok: boolean; error?: string; name?: string; trigger?: string; path?: string } {
  try {
    const name = String(opts?.name ?? "").trim();
    const r = saveUserWorkflow({ name, description: opts?.description, steps: opts?.steps ?? [] });
    if (!r.ok || !r.path) return { ok: false, error: r.error ?? "failed to save workflow" };
    engineCtx().state.services.workflowRegistry.reload(process.cwd());
    return { ok: true, name, trigger: `/${slugify(name)}`, path: r.path };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Desktop `workspace_get` — current write-protection root. */
export function engineGetWorkspace(): { root: string } {
  return { root: getWorkspaceRoot() };
}

/** Desktop `workspace_check` — validate a candidate workspace WITHOUT applying it.
 *  The desktop switch asks the live engine (same process, same rule set) before
 *  it restarts in the new directory. */
export function engineCheckWorkspace(dir: string): { ok: boolean; root: string; error?: string } {
  const check = checkWorkspaceChoice(dir);
  return check.ok ? { ok: true, root: check.root } : { ok: false, root: "", error: check.error };
}

/** Desktop `workspace_set` — point the write-protection root at a directory. */

export function engineSetWorkspace(dir: string): { ok: boolean; root: string; error?: string } {
  // Same rule set as workspace_check / the desktop switch: a filesystem root, the
  // home dir itself or a system dir is refused instead of silently becoming "ok".
  const check = checkWorkspaceChoice(dir);
  if (!check.ok) return { ok: false, root: getWorkspaceRoot(), error: check.error };
  try {
    setSecurityPathsConfig({ ...(engineCtx().state.services.config.security ?? {}), workspaceRoot: check.root });
    setSelectedWorkspace(check.root);
    engineCtx().state.services.bashSandbox = engineCtx().createBashSandbox();
    return { ok: true, root: check.root };
  } catch (e: any) {
    return { ok: false, root: getWorkspaceRoot(), error: e?.message ?? String(e) };
  }
}

/** Approximate current context occupancy over the in-memory conversation — used
 *  at engine boot (after a resume) so a restored desktop session shows its real
 *  usage immediately instead of the ring sitting gray until the first message. */
export function engineContextOccupancy(): { ctxUsage: number; ctxWin: number } {
  const win = engineCtx().effectiveCoordCtxWin();
  const est = engineCtx().state.conversationHistory.length > 0
    ? estimateTokenCount(engineCtx().state.conversationHistory as any)
    : 0;
  const usage = Math.min(1, est / win);
  if (est > 0) engineCtx().state.ctxUsage = usage; // keep the module status var in sync
  return { ctxUsage: usage, ctxWin: win };
}

// ---- translate: one-shot zh↔en completion (the chat right-click "翻译") -------
// Deliberately OUTSIDE queryLoop: no conversation, no history, no tools, no
// permission gating. It just asks this engine's own provider/model (the same
// default the user configures) to translate a snippet, so the desktop can offer
// 复制/翻译 without ever holding an API key. Runs concurrently with any query.

/** Translate a snippet into the other language of the zh↔en pair. */
export async function engineTranslate(
  text: string,
  target: "zh" | "en",
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const src = typeof text === "string" ? text.trim() : "";
  if (!src) return { ok: false, error: "空文本，无需翻译" };
  if (!engineCtx().state.services.provider) return { ok: false, error: "当前没有可用的模型" };
  const dir = target === "zh" ? "简体中文 (Simplified Chinese)" : "English (英文)";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  try {
    let out = "";
    const stream = engineCtx().state.services.provider.call({
      messages: [
        {
          role: "system",
          content:
            "You are a translator. Translate the user's text into " + dir + ". " +
            "Keep code, numbers and formatting as-is. If it is already in the target language, return it unchanged. " +
            "Output ONLY the translation — no explanations, no quotation marks, no preamble.",
        },
        { role: "user", content: src },
      ],
      temperature: 0.2,
      maxTokens: 2048,
      signal: ac.signal,
    });
    for await (const c of stream) {
      if (c && c.type === "text_delta") out += String((c as any).delta ?? "");
    }
    const res = out.trim();
    return res ? { ok: true, text: res } : { ok: false, error: "模型未返回翻译结果" };
  } catch (e: any) {
    if (e?.name === "AbortError") return { ok: false, error: "翻译超时" };
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Positional read of up to `len` bytes from `start` — the preview path uses it
 *  so a huge file only costs as many bytes as we actually display. */
function readRangeFs(path: string, start: number, len: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, start);
    return n > 0 ? buf.subarray(0, n) : Buffer.alloc(0);
  } finally {
    closeSync(fd);
  }
}

const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
};
/** Inline image previews cap at 1.5MB (base64 ≈ +33%); larger ones return
 *  metadata-only + a hint so the shared engine never buffers multi-MB blobs. */
const IMAGE_PREVIEW_CAP = 1536 * 1024;
/** Text previews cap at 64KB of content (truncated flag tells the desktop). */
const TEXT_PREVIEW_CAP = 64 * 1024;

/** Result of a format-aware preview. `isImage` is kept for backward compat with
 *  older desktop builds that only knew image-vs-text. */
export type FilePreviewResult = {
  path: string; name: string; size: number; isImage: boolean;
  kind: "image" | "text" | "binary" | "missing";
  preview?: string; dataUrl?: string; truncated?: boolean; mtimeMs?: number; error?: string;
};

/** Desktop `file_preview` — format-aware, bounded preview of a local file:
 *  images → inline dataUrl (≤1.5MB) / metadata+size hint (larger), text → first
 *  64KB with a truncated flag, binaries → snubbed and labelled (no content), and
 *  missing/deleted files reported explicitly so the UI can say the reference
 *  went stale. The agent still reads images with its own image tool. */
export function engineFilePreview(path: string): FilePreviewResult {
  const name = String(path || "").split(/[\\/]/).pop() || "";
  try {
    const abs = resolvePath(path || "");
    const st = statSync(abs);
    if (!st.isFile()) {
      return { path: abs, name, size: 0, isImage: false, kind: "missing", error: "not a file (directory?)" };
    }
    const mtimeMs = st.mtimeMs;
    const ext = (name.split(".").pop() || "").toLowerCase();
    const mime = IMAGE_MIME[ext];
    if (mime) {
      if (st.size > IMAGE_PREVIEW_CAP) {
        return { path: abs, name, size: st.size, isImage: true, kind: "image", mtimeMs, preview: `(image too large for inline preview: ${st.size} bytes)` };
      }
      const dataUrl = `data:${mime};base64,${readFileSync(abs).toString("base64")}`;
      return { path: abs, name, size: st.size, isImage: true, kind: "image", dataUrl, mtimeMs };
    }
    // Non-image: binary-sniff the head (a few stray control bytes are fine in UTF-8).
    if (st.size > 0) {
      const head = readRangeFs(abs, 0, Math.min(st.size, 4096));
      let nulls = 0;
      for (const b of head) if (b === 0) nulls++;
      if (nulls > 0 && nulls > head.length / 16) {
        return { path: abs, name, size: st.size, isImage: false, kind: "binary", mtimeMs, preview: `(binary file — ${st.size} bytes; not previewable)` };
      }
    }
    // Text / code: first 64KB, truncated flag when there is more.
    const truncated = st.size > TEXT_PREVIEW_CAP;
    const text = readRangeFs(abs, 0, Math.min(st.size, TEXT_PREVIEW_CAP)).toString("utf-8");
    return { path: abs, name, size: st.size, isImage: false, kind: "text", preview: text, truncated, mtimeMs };
  } catch (e: any) {
    return { path: String(path || ""), name, size: 0, isImage: false, kind: "missing", error: e?.message ?? String(e) };
  }
}

/** Desktop `session_files` — the conversation's current file index (filtered to
 *  existing, in-workspace, ≤7-day files and deduped by content). Defaults to this
 *  engine's own session; a foreign sessionId (system-engine path) is answered by
 *  rebuilding from that session's transcript on disk. */
export function engineSessionFiles(sessionIdArg?: string): SessionFileDTO[] {
  const sid = sessionIdArg && sessionIdArg.trim() ? sessionIdArg : engineCtx().state.sessionId;
  const transcriptPath = dataPath("sessions", sid, "transcript.jsonl");
  return listSessionFiles(sid, transcriptPath);
}

export interface EngineHandle {
  sessionId: string;
  config: ReturnType<typeof loadConfig>;
  query: (input: string, source?: "user" | "autonomous") => Promise<string>;
  abort: () => void;
  queryMemory: (q: string, limit?: number) => any[];
  /** Slash-command completions for the desktop input autocomplete. */
  completions: (prefix: string) => string[];
  /** Restored conversation history (non-empty after `resume <id>`). */
  history: () => Array<{ role: string; content: string; toolCallId?: string; name?: string; fqn?: string; success?: boolean; usage?: { promptTokens: number; completionTokens: number; totalTokens: number } }>;
  /** Persisted per-session token spend (meta.json) — the budget dashboard seeds
   *  its cumulative/last columns from this on resume so they survive restarts. */
  persistentUsage: () => { cumulative: { promptTokens: number; completionTokens: number; totalTokens: number } | null; last: { promptTokens: number; completionTokens: number; totalTokens: number } | null };
  /** Re-derive group membership (engine `group_sync`). Returns current membership. */
  syncGroupContext: () => groups.Membership | null;
  /** Runtime instance-name rename (engine `set_instance_name`). */
  setInstanceName: (name: string) => void;
  /** Structured git status for the desktop Git panel (lazy-init GitIntegration). */
  gitStatus: () => ReturnType<GitIntegration["getStatusStructured"]>;
  /** Raw unified diffs for one file (staged + worktree). */
  gitFileDiff: (file: string) => { staged: string; worktree: string };
  /** Stage-all + commit with a message; refreshes via a follow-up git_status. */
  gitCommit: (message: string) => { ok: boolean; hash?: string; error?: string };
  /** Push local commits to the default remote (manual — never auto-pushed). */
  gitPush: () => { ok: boolean; error?: string };
  /** `git init` in the working dir (panel's "not a repo" state). */
  gitInit: () => { ok: boolean; error?: string };
}
