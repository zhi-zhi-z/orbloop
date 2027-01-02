// EngineBridge: one desktop session -> one src/engine.ts JSONL child.
// Node built-ins (plus the package's js-yaml to read the project config file).
// Used by desktop/server.mjs and Electron main.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpawnOptions, engineEntryPath, tsxCliPath } from "../bin/launch.js";
import { checkWorkspaceChoice, sameWorkspacePath } from "../bin/workspace-choice.js";
import { isValidSessionId } from "../bin/session-id.js";

export const DESKTOP_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
export const REPO_ROOT = resolve(DESKTOP_DIR, "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- settings helpers (model providers + API key) ---------------------------
// The renderer never receives literal API keys and never writes keys into
// config.yaml: a provider's key is always a `${ENV_VAR}` reference, and the key
// value itself is written to the workspace .env through the engine's existing
// config_set envVars path (private-file permissions, current workspace only).
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SETTINGS_AGENTS = ["builtin:coordinator", "Worker", "Specialist"];
const PROVIDER_TYPES = ["openai", "deepseek", "anthropic", "ollama"];
export const PERMISSION_MODES = ["ask", "accept-edits", "bypass"];

/**
 * Renderer-safe view of a permissions_list response: only the fields the UI
 * needs. `signature` (the HMAC on the JIT token) and any unknown provenance
 * fields never leave the main process.
 */
export function sanitizePermissionTokens(tokens) {
  const out = [];
  for (const t of Array.isArray(tokens) ? tokens : []) {
    if (!t || typeof t !== "object") continue;
    const tokenId = String(t.tokenId ?? "").trim();
    if (!tokenId) continue;
    out.push({
      tokenId,
      tool: String(t.tool ?? ""),
      agentId: String(t.agentId ?? ""),
      scope: String(t.scope ?? ""),
      reason: String(t.reason ?? ""),
      issuedAt: Number.isFinite(Number(t.issuedAt)) ? Number(t.issuedAt) : 0,
      expiresAt: Number.isFinite(Number(t.expiresAt)) ? Number(t.expiresAt) : 0,
    });
  }
  return out;
}

/** Validate the envVars map accepted by POST /api/config. Returns a clean copy or throws. */
export function validateEnvVars(envVars) {
  if (envVars === undefined || envVars === null) return null;
  if (typeof envVars !== "object" || Array.isArray(envVars)) throw new Error("invalid envVars: must be an object");
  const out = {};
  for (const [k, raw] of Object.entries(envVars)) {
    if (typeof k !== "string" || !ENV_KEY_RE.test(k)) throw new Error(`invalid env var name: ${String(k).slice(0, 40)}`);
    if (typeof raw !== "string") throw new Error(`invalid env var value for ${k}: must be a string`);
    const v = raw.trim();
    if (!v) throw new Error(`invalid env var value for ${k}: empty`);
    if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error(`invalid env var value for ${k}: control character not allowed`);
    if (v.length > 4096) throw new Error(`invalid env var value for ${k}: too long`);
    out[k] = v;
  }
  return out;
}

function parseEnvKeyNames(file) {
  const names = new Set();
  try {
    if (!existsSync(file)) return names;
    for (const line of readFileSync(file, "utf-8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m) names.add(m[1]);
    }
  } catch { /* unreadable .env = no keys */ }
  return names;
}

/** Renderer-safe view of the effective config (no literal keys, no unrelated secrets). */
export function sanitizeConfigForUi(config) {
  const c = config && typeof config === "object" ? config : {};
  const providers = (Array.isArray(c.providers) ? c.providers : []).filter((p) => p && typeof p === "object").map((p) => {
    const apiKey = String(p.apiKey ?? "").trim();
    const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(apiKey);
    return {
      name: String(p.name ?? ""),
      type: String(p.type ?? "openai"),
      baseUrl: String(p.baseUrl ?? ""),
      models: Array.isArray(p.models) ? p.models.map((x) => String(x)) : [],
      apiKeyEnv: m ? m[1] : "",
      hasLiteralApiKey: !m && apiKey.length > 0,
    };
  });
  const model = c.model && typeof c.model === "object"
    ? { provider: String(c.model.provider ?? ""), model: String(c.model.model ?? ""), apiKeyEnv: String(c.model.apiKeyEnv ?? "") }
    : null;
  const modelOverrides = {};
  if (c.modelOverrides && typeof c.modelOverrides === "object") {
    for (const [id, o] of Object.entries(c.modelOverrides)) {
      if (!o || typeof o !== "object") continue;
      modelOverrides[id] = {
        provider: String(o.provider ?? ""),
        model: String(o.model ?? ""),
        ...(Number.isFinite(Number(o.temperature)) ? { temperature: Number(o.temperature) } : {}),
        ...(Number.isFinite(Number(o.maxTokens)) ? { maxTokens: Number(o.maxTokens) } : {}),
      };
    }
  }
  const modeRaw = String(c.permissions && typeof c.permissions === "object" ? c.permissions.defaultMode ?? "" : "").trim();
  const permissionMode = PERMISSION_MODES.includes(modeRaw) ? modeRaw : "ask";
  return { providers, model, modelOverrides, permissionMode };
}

/**
 * Turn the renderer's settings draft into a config_set patch. `currentConfig`
 * MUST be the workspace's raw project file (never the merged effective config):
 * only values the user changed are sent, an empty apiKey field preserves the
 * project file's existing literal/${VAR}, and defaults/user-level values are
 * never copied into the workspace file.
 * Returns `{ patch, remove }` — `remove` lists dotted paths the user cleared
 * (deep-merge alone cannot delete keys).
 */
export function buildSettingsConfigPatch(incoming, currentConfig) {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) throw new Error("invalid config: must be an object");
  const current = currentConfig && typeof currentConfig === "object" ? currentConfig : {};
  const oldProviders = Array.isArray(current.providers) ? current.providers : [];
  const oldOverrides = current.modelOverrides && typeof current.modelOverrides === "object" && !Array.isArray(current.modelOverrides) ? current.modelOverrides : {};
  const remove = [];
  const rawProviders = Array.isArray(incoming.providers) ? incoming.providers : oldProviders;
  const seen = new Set();
  const providers = rawProviders.map((p, i) => {
    if (!p || typeof p !== "object") throw new Error(`invalid provider at index ${i}`);
    const name = String(p.name ?? "").trim();
    if (!name) throw new Error(`invalid provider at index ${i}: name is required`);
    if (seen.has(name)) throw new Error(`invalid provider: duplicate name ${name}`);
    seen.add(name);
    const old = oldProviders.find((x) => x && x.name === name) || {};
    const rawType = String(p.type ?? "").trim();
    const type = rawType || String(old.type ?? "openai").trim();
    // Known types pass; an existing unknown type is preserved verbatim from the
    // project file but never coerced to openai or invented for a new provider.
    if (!PROVIDER_TYPES.includes(type) && String(old.type ?? "").trim() !== type) {
      throw new Error(`unsupported provider type: ${type}`);
    }
    const baseUrl = String(p.baseUrl ?? "").trim();
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error(`invalid baseUrl for ${name}: must start with http:// or https://`);
    const envName = String(p.apiKeyEnv ?? "").trim();
    if (envName && !ENV_KEY_RE.test(envName)) throw new Error(`invalid env var name for ${name}: ${envName.slice(0, 40)}`);
    let apiKey;
    if (envName) apiKey = "${" + envName + "}";
    else if (old.apiKey) apiKey = String(old.apiKey); // preserve the project file's existing value when left blank
    else apiKey = "";
    const models = Array.isArray(p.models)
      ? [...new Set(p.models.map((x) => String(x).trim()).filter(Boolean))]
      : (Array.isArray(old.models) ? old.models.map(String) : []);
    return { name, type, baseUrl: baseUrl || String(old.baseUrl || ""), apiKey, models };
  });
  if (providers.length === 0) throw new Error("invalid config: at least one provider is required");

  const modelOverrides = {};
  const overridesProvided = incoming.modelOverrides !== undefined && incoming.modelOverrides !== null;
  if (overridesProvided && (typeof incoming.modelOverrides !== "object" || Array.isArray(incoming.modelOverrides))) {
    throw new Error("invalid modelOverrides: must be an object");
  }
  const incomingOverrides = overridesProvided ? incoming.modelOverrides : {};
  for (const id of SETTINGS_AGENTS) {
    const o = incomingOverrides[id];
    if (!o || typeof o !== "object") {
      // Missing id = the UI's "— 默认 —" choice. Delete the project override.
      if (Object.prototype.hasOwnProperty.call(oldOverrides, id)) remove.push(`modelOverrides.${id}`);
      continue;
    }
    const provider = String(o.provider ?? "").trim();
    const model = String(o.model ?? "").trim();
    if (!provider || !model) continue;
    if (!providers.some((p) => p.name === provider)) throw new Error(`invalid model override for ${id}: unknown provider ${provider}`);
    const oldO = oldOverrides[id] && typeof oldOverrides[id] === "object" ? oldOverrides[id] : {};
    const next = { provider, model };
    // Only send temperature/maxTokens when explicitly changed vs the project file.
    if (Object.prototype.hasOwnProperty.call(o, "temperature") && Number.isFinite(Number(o.temperature))) {
      const v = Math.max(0, Math.min(2, Number(o.temperature)));
      if (Number(oldO.temperature) !== v) next.temperature = v;
    }
    if (Object.prototype.hasOwnProperty.call(o, "maxTokens") && Number.isFinite(Number(o.maxTokens))) {
      const v = Math.max(1, Math.min(2_000_000, Math.round(Number(o.maxTokens))));
      if (Number(oldO.maxTokens) !== v) next.maxTokens = v;
    }
    modelOverrides[id] = next;
  }
  // Custom agent overrides (and untouched fields) stay in the file via deep-merge.

  const currentModel = current.model && typeof current.model === "object" && !Array.isArray(current.model) ? current.model : {};
  const model = {};
  // With no modelOverrides in the request, the project's existing coordinator override (if any) still decides the model.
  const oldCoord = oldOverrides["builtin:coordinator"] && typeof oldOverrides["builtin:coordinator"] === "object" ? oldOverrides["builtin:coordinator"] : null;
  const coord = overridesProvided ? modelOverrides["builtin:coordinator"] : (oldCoord && oldCoord.provider && oldCoord.model ? oldCoord : undefined);
  let apiKeyEnv = "";
  if (coord) {
    model.provider = coord.provider;
    model.model = coord.model;
    const cp = providers.find((p) => p.name === coord.provider);
    const m = cp && /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(String(cp.apiKey || ""));
    if (m) apiKeyEnv = m[1];
  } else if (providers[0]) {
    model.provider = providers[0].name;
    const oldModelName = typeof currentModel.model === "string" ? currentModel.model : "";
    model.model = oldModelName && providers[0].models.includes(oldModelName) ? oldModelName : (providers[0].models[0] || oldModelName || "");
    const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(String(providers[0].apiKey || ""));
    if (m) apiKeyEnv = m[1];
  }
  if (apiKeyEnv) model.apiKeyEnv = apiKeyEnv;
  else if (Object.prototype.hasOwnProperty.call(currentModel, "apiKeyEnv")) remove.push("model.apiKeyEnv");

  return { patch: { providers, modelOverrides, model }, remove };
}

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
    // Whether the launcher environment already pinned the permission mode
    // (loader.ts lets ORBLOOP_PERMISSION_MODE win over config); surfaced to the
    // settings UI so it can say the chosen mode overrides it for this session.
    this.permissionEnvOverride = !!(this.env.ORBLOOP_PERMISSION_MODE || process.env.ORBLOOP_PERMISSION_MODE);
    this._permissionResetPending = false;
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
      permissionEnvOverride: this.permissionEnvOverride,
    };
  }

  /**
   * One mutex (`switching`) covers every restart-capable mutation: workspace
   * switch, settings save and permission reset/revoke. While it is held, every
   * entry point that would send/restart the engine rejects instead of being
   * killed mid-way. The message names what is actually in progress.
   */
  _mutationMessage(suffix = "") {
    const base = this._mutationKind === "settings"
      ? "Settings are being saved"
      : this._mutationKind === "permissions"
        ? "Permissions are being updated"
        : "Workspace switching is in progress";
    return suffix ? `${base}; ${suffix}` : `${base}.`;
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
    // A revoke that arrived while a query was running is completed by
    // restarting once the engine is idle (clears its in-memory grant cache).
    if (!this.busy && this._permissionResetPending) this._maybeResetPermissions();
  }

  /**
   * Restart the engine after a busy-time permission revoke so the engine's
   * in-memory permission cache is dropped too (the revoked token itself is
   * already removed from the persistent JIT store). Resumes the same session.
   */
  _maybeResetPermissions() {
    if (!this._permissionResetPending || this.switching || this.busy || !this.child) return;
    this._permissionResetPending = false;
    this.switching = true;
    this._mutationKind = "permissions";
    const sid = this.sessionId || null;
    Promise.resolve()
      .then(() => this.start({ sessionId: sid }))
      .then((snapshot) => {
        this.switching = false;
        this._mutationKind = null;
        if (this.status) this.emit("event", this.status);
        this.emit("permission-reset", { ok: true, snapshot });
        this.emit("event", { type: "permission-reset", ok: true });
      })
      .catch((err) => {
        this.switching = false;
        this._mutationKind = null;
        this._permissionResetPending = true;
        const error = String(err?.message ?? err);
        this.emit("permission-reset", { ok: false, error });
        this.emit("event", { type: "permission-reset", ok: false, error });
      });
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
      this._closing = false;
      this.stderrLog = "";
      const rl = createInterface({ input: child.stdout, terminal: false });
      rl.on("line", (line) => {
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
        this.stderrLog += String(d);
        this.stderrLog = this.stderrLog.slice(-20_000);
      });
      child.on("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        this.busy = false;
        this.queryId = null;
        this.pendingPermissions.clear();
        this.pendingAsks.clear();
        if (!this._closing) this.emit("exit", { code, signal });
      });
      child.on("error", (err) => {
        this.stderrLog += `[spawn-error] ${err?.message ?? err}\n`;
        this.emit("engine-error", err);
      });
    }
    return this.child;
  }

  /** Start a fresh engine (no sessionId) or resume an existing session. */
  async start({ sessionId = null } = {}) {
    await this.stop();
    this.events = [];
    this.history = [];
    this.files = [];
    this.status = null;
    this.sessionId = null;
    this.busy = false;
    this.queryId = null;
    this.pendingPermissions.clear();
    this.pendingAsks.clear();
    this._closing = false;
    // `continue` + pinned ORBLOOP_SESSION_ID reuses the SAME session id and
    // replays its transcript (bare `resume` intentionally loads history into a
    // fresh id; that would make a desktop "switch" silently fork the session).
    const args = sessionId ? ["continue", String(sessionId)] : [];
    this._spawn(args, sessionId);
    const ready = await this.waitFor((e) => e.type === "ready", { timeoutMs: 60_000, label: "ready" });
    this.sessionId = String(ready.sessionId ?? "");
    if (sessionId) {
      // Resumed engines emit history right after ready; empty sessions may not.
      await this.waitFor((e) => e.type === "history", { timeoutMs: 2500, label: "history" }).catch(() => {});
    }
    await this.refreshStatus().catch(() => {});
    await this.refreshSessions().catch(() => {});
    await this.refreshFiles().catch(() => {});
    return this.snapshot();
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
    this.busy = true;
    this.queryId = id;
    this.send({ cmd: "query", id, text: t });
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

  // ---- settings: model/providers + API key ----------------------------------

  configPaths() {
    return {
      workspace: this.workspace,
      configPath: join(this.workspace, ".orbloop", "config.yaml"),
      envPath: join(this.workspace, ".env"),
    };
  }

  /** Key presence for every provider env reference — names only, never values. */
  keyStatusFor(safeConfig) {
    const names = new Set();
    for (const p of (safeConfig && safeConfig.providers) || []) if (p.apiKeyEnv) names.add(p.apiKeyEnv);
    if (safeConfig && safeConfig.model && safeConfig.model.apiKeyEnv) names.add(safeConfig.model.apiKeyEnv);
    const fileNames = parseEnvKeyNames(join(this.workspace, ".env"));
    const out = {};
    for (const name of names) {
      out[name] = {
        inEnvFile: fileNames.has(name),
        // The child env is {...process.env, ...this.env}; a launcher-provided key
        // wins over .env at engine boot, so report it separately.
        inProcessEnv: !!(this.env?.[name] ?? process.env[name]),
      };
    }
    return out;
  }

  async configGet() {
    const ev = await this.request({ cmd: "config_get" }, (e) => e.type === "config", { timeoutMs: 10_000, label: "config_get" });
    return ev.config;
  }

  /**
   * The workspace's own raw .orbloop/config.yaml (no defaults/user/env overlay).
   * Patch rebuilding uses this — never the effective config — so defaults and
   * user-level values (including a user-level literal API key) are never copied
   * into the project file. Invalid YAML fails the save instead of being replaced.
   */
  async readProjectConfigFile() {
    const file = join(this.workspace, ".orbloop", "config.yaml");
    if (!existsSync(file)) return {};
    try {
      const yaml = await import("js-yaml");
      const parsed = yaml.load(readFileSync(file, "utf-8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      throw new Error(`invalid config: could not read .orbloop/config.yaml: ${err?.message ?? err}`);
    }
  }

  async configSet(cmd) {
    const from = this.events.length;
    this.send({ cmd: "config_set", ...cmd });
    const ev = await this.waitFor(
      (e) => e.type === "config" || (e.type === "error" && /^config_set:/.test(String(e.message || ""))),
      { from, timeoutMs: 20_000, label: "config_set" },
    );
    if (ev.type === "error") throw new Error(ev.message);
    return ev.config;
  }

  /**
   * Save settings (providers/model + optional API key env vars) and restart the
   * engine with `continue <id>` so the same session/history is kept.
   * The whole save holds the shared mutation lock (`switching`), so a query or
   * another mutation cannot slip in between reading the file and restarting the
   * engine and then be killed by stop(). The .env write goes through the
   * engine's config_set envVars path (workspace only, private-file permissions);
   * an envVars-only save sends no `config`, so config.yaml is not rewritten at
   * all. New values are also pinned in this.env so they win over any inherited
   * launcher environment variable on restart.
   */
  async applySettings({ config, envVars } = {}) {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before changing settings.");
    const cleanEnv = validateEnvVars(envVars);
    const wantsConfig = config !== undefined && config !== null;
    if (!wantsConfig && !cleanEnv) throw new Error("invalid config: nothing to save");
    this.switching = true;
    this._mutationKind = "settings";
    const previousEnv = {};
    let envApplied = false;
    try {
      let patch = null;
      let remove = [];
      if (wantsConfig) {
        const current = await this.readProjectConfigFile();
        const built = buildSettingsConfigPatch(config, current);
        patch = built.patch;
        remove = built.remove || [];
        if (Object.keys(patch).length === 0 && remove.length === 0 && !cleanEnv) {
          throw new Error("invalid config: nothing to save");
        }
      }
      if (cleanEnv) {
        for (const k of Object.keys(cleanEnv)) previousEnv[k] = Object.prototype.hasOwnProperty.call(this.env, k) ? this.env[k] : undefined;
        Object.assign(this.env, cleanEnv);
        envApplied = true;
      }
      let saved;
      try {
        const cmd = {};
        if (wantsConfig) cmd.config = patch;
        if (remove.length) cmd.remove = remove;
        if (cleanEnv) cmd.envVars = cleanEnv;
        saved = await this.configSet(cmd);
      } catch (err) {
        // Roll back the in-memory env override if the engine rejected the write.
        if (envApplied) {
          for (const k of Object.keys(previousEnv)) {
            if (previousEnv[k] === undefined) delete this.env[k];
            else this.env[k] = previousEnv[k];
          }
        }
        throw err;
      }
      const sid = this.sessionId;
      let snapshot;
      try {
        snapshot = await this.start({ sessionId: sid || null });
      } catch (err) {
        // The config was written; report the restart failure instead of hiding it.
        throw new Error(`设置已写入，但重启引擎失败：${err?.message ?? err}`);
      }
      this.status = this.status || null;
      return { snapshot, config: saved };
    } finally {
      this.switching = false;
      this._mutationKind = null;
    }
  }

  // ---- settings: permission mode + session authorizations --------------------

  /**
   * Switch the permission mode (ask / accept-edits / bypass). Writes
   * `permissions.defaultMode` to the current workspace's config.yaml through
   * config_set and pins ORBLOOP_PERMISSION_MODE in the child env (the loader
   * lets that env var win over config, so an inherited value must be
   * overridden for the chosen mode to take effect), then restarts the engine
   * with `continue <id>` to keep the current session/history.
   */
  async setPermissionMode(mode) {
    if (this.switching) throw new Error(this._mutationMessage());
    if (this.busy) throw new Error("A query is running. Cancel it before changing settings.");
    const m = String(mode ?? "").trim();
    if (!PERMISSION_MODES.includes(m)) throw new Error(`invalid permission mode: ${String(m).slice(0, 40)}`);
    this.switching = true;
    this._mutationKind = "permissions";
    const hadOwn = Object.prototype.hasOwnProperty.call(this.env, "ORBLOOP_PERMISSION_MODE");
    const previousEnv = this.env.ORBLOOP_PERMISSION_MODE;
    const cfgPath = join(this.workspace, ".orbloop", "config.yaml");
    const prevConfigRaw = existsSync(cfgPath) ? readFileSync(cfgPath) : null;
    const restoreEnv = () => {
      if (hadOwn && previousEnv !== undefined) this.env.ORBLOOP_PERMISSION_MODE = previousEnv;
      else delete this.env.ORBLOOP_PERMISSION_MODE;
    };
    const restoreConfig = () => {
      if (prevConfigRaw === null) {
        if (existsSync(cfgPath)) unlinkSync(cfgPath);
      } else {
        writeFileSync(cfgPath, prevConfigRaw, { mode: 0o600 });
      }
    };
    try {
      const before = await this.configGet().catch(() => null);
      const rawOld = before && before.permissions && typeof before.permissions === "object" ? before.permissions.defaultMode : "";
      const oldEffective = String(rawOld ?? "").trim();
      const previousMode = PERMISSION_MODES.includes(oldEffective)
        ? oldEffective
        : (PERMISSION_MODES.includes(this.status?.permissionMode) ? this.status.permissionMode : "ask");
      this.env.ORBLOOP_PERMISSION_MODE = m;
      let saved;
      try {
        saved = await this.configSet({ config: { permissions: { defaultMode: m } } });
      } catch (err) {
        restoreEnv();
        throw err;
      }
      const sid = this.sessionId;
      let snapshot;
      try {
        snapshot = await this.start({ sessionId: sid || null });
      } catch (err) {
        // A failed restart must not leave the new mode active on disk while the
        // UI reports failure (e.g. ask -> bypass failing would silently stay
        // bypass next launch). Restore the pinned env and the exact project
        // config bytes written before this call.
        restoreEnv();
        try {
          restoreConfig();
        } catch (rbErr) {
          throw new Error(`重启引擎失败且配置回滚失败（${rbErr?.message ?? rbErr}）；环境变量已恢复为旧模式 ${previousMode}，本次桌面会话仍按旧模式运行，下次启动桌面后才会按文件中新写入的模式生效：${err?.message ?? err}`);
        }
        throw new Error(`重启引擎失败，已回滚为 ${previousMode}（配置与环境变量已恢复）：${err?.message ?? err}`);
      }
      // Re-read from the restarted child: the saved config from before the
      // restart still reflects the old child env's override, if any.
      const fresh = await this.configGet().catch(() => saved);
      return { snapshot, config: fresh, mode: m, envOverride: this.permissionEnvOverride };
    } finally {
      this.switching = false;
      this._mutationKind = null;
    }
  }

  /** Active JIT grants for this engine, with signatures/unknown fields stripped. */
  async permissionsList() {
    const ev = await this.request({ cmd: "permissions_list" }, (e) => e.type === "permissions_list", { timeoutMs: 15_000, label: "permissions_list" });
    return sanitizePermissionTokens(ev.tokens);
  }

  /**
   * Revoke one JIT grant. Revoking removes it from the persistent store; the
   * engine also keeps an in-memory grant cache, so once idle we restart with
   * `continue <id>` to drop that cache so the next call of the same tool goes
   * through a fresh permission prompt. While a query is running the revoke
   * command is still applied safely (the running turn's next use of the tool
   * is denied); the restart is deferred until the engine is idle
   * (_maybeResetPermissions).
   */
  async permissionsRevoke(id) {
    const tid = String(id ?? "").trim();
    if (!tid) throw new Error("permission id is required");
    if (tid.length > 200) throw new Error("invalid permission id");
    if (this.switching) throw new Error(this._mutationMessage());
    this.switching = true;
    this._mutationKind = "permissions";
    try {
      const from = this.events.length;
      this.send({ cmd: "permissions_revoke", id: tid });
      const ev = await this.waitFor((e) => e.type === "permissions_revoked", { from, timeoutMs: 15_000, label: "permissions_revoked" });
      if (!ev.ok) throw new Error(ev.error || "permission revoke failed");
      if (this.busy) {
        this._permissionResetPending = true;
        const tokens = await this.permissionsList().catch(() => []);
        return { ok: true, id: tid, tokens, snapshot: null, restartDeferred: true };
      }
      const sid = this.sessionId || null;
      let snapshot;
      try {
        snapshot = await this.start({ sessionId: sid });
      } catch (err) {
        throw new Error(`授权已撤销，但重启引擎失败：${err?.message ?? err}`);
      }
      const tokens = await this.permissionsList().catch(() => []);
      return { ok: true, id: tid, tokens, snapshot, restartDeferred: false };
    } finally {
      this.switching = false;
      this._mutationKind = null;
      // If a busy-time revoke deferred the restart and the running query
      // finished while this call still held the lock, the done/state handler
      // could not start the reset; trigger it now that the lock is released.
      if (this._permissionResetPending) this._maybeResetPermissions();
    }
  }
}
