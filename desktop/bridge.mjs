// EngineBridge: one desktop session -> one src/engine.ts JSONL child.
// Node built-ins only. Used by desktop/server.mjs and Electron main.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpawnOptions, engineEntryPath, tsxCliPath } from "../bin/launch.js";
import { checkWorkspaceChoice, sameWorkspacePath } from "../bin/workspace-choice.js";
import { isValidSessionId } from "../bin/session-id.js";
import { describeEngineExit, describeEngineFailure } from "./engine-error.mjs";

export const DESKTOP_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
export const REPO_ROOT = resolve(DESKTOP_DIR, "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolve the selected workspace and prove it can BE the engine's cwd.
 *
 * The engine derives its workspace from process.cwd() (getWorkspaceRoot() in
 * src/security/paths.ts), so the selected workspace is passed as the child cwd
 * — there is no second channel. A bad selection (missing path, a file) is a hard
 * error: silently falling back to the launcher's directory is exactly what made
 * `--workspace` a lie (the UI label pointed at one directory while the engine
 * read and wrote in another).
 */
export function resolveEngineWorkspace(dir) {
  const raw = dir === undefined ? process.cwd() : String(dir ?? "");
  // Same rules as the engine's workspace_check: existence, directory, not a
  // filesystem root, not the home dir itself, not a system dir. Applied at
  // startup too (and when no engine child is alive), not just on switch.
  const check = checkWorkspaceChoice(raw);
  if (!check.ok) throw new Error(check.error);
  return check.root;
}

/**
 * Spawn spec for one engine child.
 *
 * Same rule as the `orbloop` bin shim (see bin/launch.js): the scripts are
 * ABSOLUTE (package root) while `cwd` is the SELECTED WORKSPACE (default: the
 * directory the desktop was launched from). Absolute script paths are what make
 * a foreign cwd safe; cwd is what makes the selection real.
 * Exported so tests can assert the spec without spawning.
 */
export function buildEngineSpawn(input = {}) {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const cwd = resolveEngineWorkspace(input.workspace ?? process.cwd());
  const env = {
    ...process.env,
    ...(input.env ?? {}),
    ORBLOOP_ENGINE: "1",
    // Desktop selection is the child cwd; repl.ts makes it win over any
    // project/user security.workspaceRoot config.
    ORBLOOP_DESKTOP_WORKSPACE_CWD: "1",
  };
  // Never inherit the host's pinned identity for a fresh/session-switched
  // engine. A switch pins the selected session explicitly.
  delete env.ORBLOOP_SESSION_ID;
  delete env.ORBLOOP_AGENT_ID;
  if (input.sessionId) env.ORBLOOP_SESSION_ID = String(input.sessionId);
  // Electron can host Node children via its bundled Node runtime.
  if (process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const base = buildSpawnOptions({ projectRoot: repoRoot, baseEnv: env, stdio: ["pipe", "pipe", "pipe"] });
  return {
    command: process.execPath,
    args: [tsxCliPath(repoRoot), engineEntryPath(repoRoot), ...(input.args ?? [])],
    cwd,
    options: { ...base, cwd, windowsHide: true },
  };
}

export class EngineBridge extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.repoRoot = opts.repoRoot ?? REPO_ROOT;
    // The selected workspace IS the engine child's cwd (see buildEngineSpawn).
    // Validated up front so a bad `--workspace` fails at startup, not silently.
    this.workspace = resolveEngineWorkspace(opts.workspace ?? process.env.ORBLOOP_DESKTOP_WORKSPACE ?? process.cwd());
    this.env = opts.env ?? {};
    this.child = null;
    this.events = [];
    this.history = [];
    this.sessions = [];
    this.files = [];
    this.status = null;
    this.sessionId = null;
    this.busy = false;
    this.switching = false;
    this._mutationKind = null;
    this.queryId = null;
    this.pendingPermissions = new Map();
    this.pendingAsks = new Map();
    this.stderrLog = "";
    this._closing = false;
    // Last engine failure (startup gate or runtime exit), already redacted.
    // { code, message, hint, stderrTail, keyEnv?, exitCode?, signal? } | null
    this.engineError = null;
    this.lastExit = null;
    // Incremented per spawned child; late events from an older child are ignored.
    this._generation = 0;
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      history: this.history,
      sessions: this.sessions,
      files: this.files,
      status: this.status,
      busy: this.busy,
      queryId: this.queryId,
      pendingPermissions: [...this.pendingPermissions.values()],
      pendingAsks: [...this.pendingAsks.values()],
      engineAlive: !!this.child,
      engineError: this.engineError,
    };
  }

  send(cmd) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) throw new Error("engine is not running");
    this.child.stdin.write(JSON.stringify(cmd) + "\n");
  }

  async waitFor(predicate, { from = 0, timeoutMs = 20_000, label = "event" } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = this.events.slice(from).find(predicate);
      if (hit) return hit;
      if (!this.child) {
        const late = this.events.slice(from).find(predicate);
        if (late) return late;
        throw new Error(`engine exited while waiting for ${label}`);
      }
      await sleep(25);
    }
    throw new Error(`timeout waiting for ${label}; recent=${JSON.stringify(this.events.slice(-6))}`);
  }

  async request(cmd, predicate, opts = {}) {
    const from = this.events.length;
    this.send(cmd);
    return this.waitFor(predicate ?? ((e) => e.type === cmd.cmd), { from, ...opts });
  }

  _handleEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    this.events.push(ev);
    if (this.events.length > 4000) this.events.splice(0, this.events.length - 4000);
    if (ev.type === "ready") {
      this.sessionId = String(ev.sessionId ?? "");
      this.busy = false;
      this.queryId = null;
    } else if (ev.type === "history") {
      this.history = Array.isArray(ev.messages) ? ev.messages : [];
      if (ev.sessionId) this.sessionId = String(ev.sessionId);
    } else if (ev.type === "session_list") {
      this.sessions = Array.isArray(ev.sessions) ? ev.sessions : [];
    } else if (ev.type === "files") {
      if (!ev.sessionId || ev.sessionId === this.sessionId) this.files = Array.isArray(ev.files) ? ev.files : [];
    } else if (ev.type === "status") {
      this.status = ev;
    } else if (ev.type === "permission_request") {
      if (ev.id) this.pendingPermissions.set(ev.id, ev);
    } else if (ev.type === "permission_resolved" || ev.type === "permission_timeout") {
      if (ev.id) this.pendingPermissions.delete(ev.id);
    } else if (ev.type === "ask_request") {
      if (ev.id) this.pendingAsks.set(ev.id, ev);
    } else if (ev.type === "ask_timeout") {
      if (ev.id) this.pendingAsks.delete(ev.id);
    } else if (ev.type === "done") {
      if (!this.queryId || ev.id === this.queryId) { this.busy = false; this.queryId = null; }
    } else if (ev.type === "error") {
      if (ev.id && ev.id === this.queryId) { this.busy = false; this.queryId = null; }
    } else if (ev.type === "state" && ev.state === "idle") {
      this.busy = false;
      this.queryId = null;
    }
    this.emit("event", ev);
  }

  _spawn(args, pinnedSessionId = null) {
    if (!this.child) {
      const spec = buildEngineSpawn({
        repoRoot: this.repoRoot,
        workspace: this.workspace,
        env: this.env,
        args,
        sessionId: pinnedSessionId,
      });
      const child = spawn(spec.command, spec.args, spec.options);
      this.child = child;
      const generation = ++this._generation;
      this._closing = false;
      this.stderrLog = "";
      this.lastExit = null;
      // A child replaced by stop()/start() may still flush output or emit a
      // late exit; it must never touch the state of the engine that is current
      // now (busy, pending permissions, engineError, exit notification).
      const isCurrent = () => this.child === child && this._generation === generation;
      const rl = createInterface({ input: child.stdout, terminal: false });
      rl.on("line", (line) => {
        if (!isCurrent()) return;
        try {
          const ev = JSON.parse(line);
          this._handleEvent(ev);
        } catch {
          // A non-JSON log line on stdout is a protocol violation; keep it visible.
          this.stderrLog += `[stdout] ${line}\n`;
          this.stderrLog = this.stderrLog.slice(-20_000);
        }
      });
      child.stderr.on("data", (d) => {
        if (!isCurrent()) return;
        this.stderrLog += String(d);
        this.stderrLog = this.stderrLog.slice(-20_000);
      });
      child.on("exit", (code, signal) => {
        if (!isCurrent()) return;
        this.child = null;
        this.lastExit = { code: code ?? null, signal: signal ?? null, at: Date.now() };
        this.busy = false;
        this.queryId = null;
        this.pendingPermissions.clear();
        this.pendingAsks.clear();
        if (this._closing) return;
        this.engineError = describeEngineExit({ code, signal, stderr: this.stderrLog });
        this.emit("exit", { code, signal, message: this.engineError.message });
      });
      child.on("error", (err) => {
        if (!isCurrent()) return;
        this.stderrLog += `[spawn-error] ${err?.message ?? err}\n`;
        this.engineError = describeEngineFailure({ stderr: this.stderrLog, cause: err, fallback: `spawn error: ${err?.message ?? err}` });
        // A spawn failure never gets a pid and may not emit "exit": drop the
        // dead child so waitFor() fails fast instead of waiting out its timeout.
        if (child.pid === undefined) {
          this.child = null;
          this.busy = false;
        }
        this.emit("engine-error", err);
      });
    }
    return this.child;
  }

  /** Start a fresh engine (no sessionId) or resume an existing session. */
  async start({ sessionId = null } = {}) {
    await this.stop();
    const resumeId = sessionId ? String(sessionId) : null;
    const previousSessionId = this.sessionId;
    const previousHistory = this.history;
    this.events = [];
    this.history = [];
    this.files = [];
    this.status = null;
    this.sessionId = null;
    this.busy = false;
    this.queryId = null;
    this.pendingPermissions.clear();
    this.pendingAsks.clear();
    this.engineError = null;
    this.lastExit = null;
    this._closing = false;
    // `continue` + pinned ORBLOOP_SESSION_ID reuses the SAME session id and
    // replays its transcript (bare `resume` intentionally loads history into a
    // fresh id; that would make a desktop "switch" silently fork the session).
    const args = resumeId ? ["continue", resumeId] : [];
    try {
      this._spawn(args, resumeId);
      const ready = await this.waitFor((e) => e.type === "ready", { timeoutMs: 60_000, label: "ready" });
      this.sessionId = String(ready.sessionId ?? "");
      this.engineError = null;
      if (resumeId) {
        // Resumed engines emit history right after ready; empty sessions may not.
        await this.waitFor((e) => e.type === "history", { timeoutMs: 2500, label: "history" }).catch(() => {});
      }
      await this.refreshStatus().catch(() => {});
      await this.refreshSessions().catch(() => {});
      await this.refreshFiles().catch(() => {});
      return this.snapshot();
    } catch (err) {
      const stderr = this.stderrLog;
      const exitInfo = this.lastExit || {};
      const child = this.child;
      this.child = null;
      this.busy = false;
      this.queryId = null;
      this.pendingPermissions.clear();
      this.pendingAsks.clear();
      if (child) { try { child.kill(); } catch { /* already gone */ } }
      // Keep the previous session id/history so the page and the next retry
      // still point at the session we were on (restart = resume that id).
      this.sessionId = previousSessionId || resumeId || null;
      this.history = previousSessionId ? previousHistory : [];
      this.engineError = describeEngineFailure({
        stderr,
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        cause: err,
        fallback: err?.message,
      });
      const wrapped = new Error(this.engineError.message);
      wrapped.engineError = this.engineError;
      throw wrapped;
    }
  }

  /**
   * One mutex (`switching`) covers every restart-capable mutation: workspace
   * switch, engine restart, settings save and permission updates. While it is
   * held, every entry point that would send/restart the engine rejects instead
   * of being killed mid-way; the message names what is actually in progress.
   */
  _mutationMessage(suffix = "") {
    const base = this._mutationKind === "settings"
      ? "Settings are being saved"
      : this._mutationKind === "permissions"
        ? "Permissions are being updated"
        : this._mutationKind === "restart"
          ? "Engine restart is in progress"
          : "Workspace switching is in progress";
    return suffix ? `${base}; ${suffix}` : `${base}.`;
  }

  /** Restart after an engine exit/crash, resuming the current session if any. */
  async restart() {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before restarting the engine.");
    this.switching = true;
    this._mutationKind = "restart";
    try {
      return await this.start({ sessionId: this.sessionId || null });
    } finally {
      this.switching = false;
      this._mutationKind = null;
    }
  }

  async stop() {
    this._closing = true;
    const child = this.child;
    this.child = null;
    this.busy = false;
    this.queryId = null;
    this.pendingPermissions.clear();
    this.pendingAsks.clear();
    if (child) {
      try { child.stdin.write(JSON.stringify({ cmd: "exit" }) + "\n"); } catch { /* pipe already closed */ }
      // Give the engine time to run finalizeQuery()/saveSessionState(); a hard
      // 150ms cutoff can leave the session dir missing and break resume.
      await new Promise((resolveExit) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolveExit(); } };
        const timer = setTimeout(done, 1800);
        child.once("exit", done);
        child.once("error", done);
      });
      try { child.kill(); } catch { /* already exited */ }
    }
    this._closing = false;
  }

  async switchSession(id) {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before switching sessions.");
    const sid = String(id ?? "").trim();
    if (!sid) throw new Error("session id is required");
    if (!isValidSessionId(sid)) throw new Error("invalid session id");
    if (sid === this.sessionId) return this.snapshot();
    // Sessions are scoped to the workspace recorded in meta.workDir. Re-read the
    // (workspace-filtered) list before resuming so a stale/crafted id from
    // another workspace cannot cross over.
    await this.refreshSessions();
    if (!this.sessions.some((s) => s.id === sid)) {
      throw new Error(`session ${sid} is not resumable in the current workspace (it belongs to another workspace or has no transcript yet)`);
    }
    return this.start({ sessionId: sid });
  }

  async newSession() {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before starting a new session.");
    return this.start({ sessionId: null });
  }

  /**
   * Move the whole desktop session to another workspace.
   *
   * Semantics: stop -> new spawn cwd -> force a NEW session (no cross-workspace
   * resume: a transcript's relative paths and tool results belong to the old
   * directory). Nothing is persisted — the config `security.workspaceRoot` is
   * untouched, so this lasts for the life of the desktop process only.
   *
   * The candidate is validated with the shared rules both at the bridge
   * (startup / child-less switches) and by the live ENGINE (`workspace_check`:
   * filesystem root, home dir, system dirs) — BEFORE the running session is
   * killed, so a rejected pick costs nothing.
   */
  async switchWorkspace(dir) {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before switching workspaces.");
    const next = resolveEngineWorkspace(dir);
    const previous = this.workspace;
    // Case/symlink/junction aliases of the same dir are a no-op (not a restart,
    // not a forced new session) — exactly like selecting the same path again.
    if (sameWorkspacePath(next, previous)) return this.snapshot();
    // Lock the bridge for the whole validation-stop-start sequence: query() and
    // the other session mutators reject while `switching` is true, so a prompt
    // is never silently accepted and then killed by stop().
    this.switching = true;
    this._mutationKind = "workspace";
    try {
      if (this.child) {
        const checkId = randomUUID();
        const check = await this.request(
          { cmd: "workspace_check", dir: next, id: checkId },
          (e) => e.type === "workspace_check" && e.id === checkId,
          { timeoutMs: 20_000, label: "workspace_check" },
        );
        if (!check.ok) throw new Error(check.error || `workspace is not allowed: ${next}`);
      }
      await this.stop();
      this.workspace = next;
      try {
        await this.start({ sessionId: null });
      } catch (err) {
        // Boot in the new directory failed (the engine may refuse to run there):
        // put the old workspace back instead of leaving a dead bridge behind.
        try {
          await this.stop();
          this.workspace = previous;
          await this.start({ sessionId: null });
        } catch { /* rollback is best-effort; the caller still sees the failure */ }
        throw err;
      }
      return this.snapshot();
    } finally {
      this.switching = false;
      this._mutationKind = null;
    }
  }

  async query(text, id = randomUUID()) {
    const t = String(text ?? "").trim();
    if (!t) throw new Error("message is empty");
    if (this.switching) throw new Error(this._mutationMessage("the message was not sent. Retry after it finishes."));
    if (this.busy) throw new Error("A query is already running");
    // A rejected send (engine dead) must not leave the bridge stuck as busy.
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) throw new Error("engine is not running");
    this.busy = true;
    this.queryId = id;
    try {
      this.send({ cmd: "query", id, text: t });
    } catch (err) {
      this.busy = false;
      this.queryId = null;
      throw err;
    }
    this.emit("query", { id, text: t });
    return id;
  }

  cancel() {
    this.send({ cmd: "cancel" });
  }

  decidePermission(id, allow, scope = "one-shot") {
    const cleanScope = scope === "all" || scope === "session" ? scope : "one-shot";
    this.send({ cmd: "permission_decision", reqId: String(id), allow: !!allow, scope: cleanScope });
  }

  answerAsk(id, answers, cancelled = false) {
    if (cancelled) this.send({ cmd: "ask_answer", reqId: String(id), cancelled: true, reason: "user_cancel" });
    else this.send({ cmd: "ask_answer", reqId: String(id), cancelled: false, answers: answers ?? [] });
  }

  async refreshStatus() {
    const ev = await this.request({ cmd: "status" }, (e) => e.type === "status", { timeoutMs: 10_000 });
    this.status = ev;
    return ev;
  }

  async refreshSessions() {
    const ev = await this.request({ cmd: "session_list" }, (e) => e.type === "session_list", { timeoutMs: 15_000 });
    this.sessions = Array.isArray(ev.sessions) ? ev.sessions : [];
    return this.sessions;
  }

  async refreshFiles() {
    const ev = await this.request({ cmd: "session_files" }, (e) => e.type === "files", { timeoutMs: 20_000 });
    this.files = Array.isArray(ev.files) ? ev.files : [];
    return this.files;
  }

  async filePreview(path) {
    return this.request({ cmd: "file_preview", path }, (e) => e.type === "file_preview", { timeoutMs: 30_000, label: "file_preview" });
  }

  async gitFileDiff(path) {
    return this.request({ cmd: "git_file_diff", path }, (e) => e.type === "git_file_diff", { timeoutMs: 30_000, label: "git_file_diff" });
  }

  async fileDiff(path) {
    return this.request({ cmd: "file_diff", path }, (e) => e.type === "file_diff", { timeoutMs: 20_000, label: "file_diff" });
  }

  async forkSession() {
    if (this.switching) throw new Error(this._mutationMessage());
    const ev = await this.request({ cmd: "session_fork" }, (e) => e.type === "session_forked", { timeoutMs: 30_000 });
    if (ev?.ok && ev.newSessionId) await this.refreshSessions().catch(() => {});
    return ev;
  }

  async deleteSession(id) {
    const sid = String(id ?? "").trim();
    if (!sid) throw new Error("session id is required");
    if (!isValidSessionId(sid)) throw new Error("invalid session id");
    if (this.switching) throw new Error(this._mutationMessage());
    if (sid === this.sessionId) throw new Error("cannot delete the active session; switch or start a new session first");
    if (this.busy) throw new Error("A query is running. Cancel it before deleting sessions.");
    // Engine's own guard only protects the child that receives the command. A
    // session may also be open in another CLI/desktop instance; never delete a
    // session while a live heartbeat owns it.
    const instances = await this.request({ cmd: "instances_list" }, (e) => e.type === "instances_list", { timeoutMs: 15_000 });
    const live = (instances.instances || []).find((i) => i && i.sessionId === sid && i.state !== "exited");
    if (live) {
      throw new Error(`session ${sid} is still open in another instance${live.name ? ` (${live.name})` : ""}; close it before deleting`);
    }
    const ev = await this.request({ cmd: "session_delete", id: sid }, (e) => e.type === "session_deleted", { timeoutMs: 20_000 });
    if (!ev.ok) throw new Error(ev.error || "session_delete failed");
    await this.refreshSessions().catch(() => {});
    return ev;
  }
}
