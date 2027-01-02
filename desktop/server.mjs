// Local-only desktop server: tokenized page, JSON API and SSE over the
// EngineBridge. Node built-ins only; binds 127.0.0.1 unless explicitly told
// otherwise. Electron main reuses this same module.
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, resolve, dirname } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { EngineBridge, REPO_ROOT, sanitizeConfigForUi } from "./bridge.mjs";

const RENDERER_DIR = resolve(REPO_ROOT, "desktop", "renderer");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function safeEqual(a, b) {
  try {
    const x = Buffer.from(String(a ?? ""));
    const y = Buffer.from(String(b ?? ""));
    return x.length === y.length && timingSafeEqual(x, y);
  } catch { return false; }
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("request body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolveBody({});
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function openUrl(url) {
  try {
    let cmd, args;
    if (process.platform === "win32") { cmd = "cmd"; args = ["/c", "start", "", url]; }
    else if (process.platform === "darwin") { cmd = "open"; args = [url]; }
    else { cmd = "xdg-open"; args = [url]; }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* opening a browser is best-effort; the URL is printed */ }
}

export async function createDesktopServer(opts = {}) {
  // `workspace` is the one selection channel: the bridge spawns the engine child
  // with cwd = that directory, so status.workspace.root and every relative path
  // agree with the UI label.
  const bridge = opts.bridge ?? new EngineBridge({ workspace: opts.workspace, env: opts.env, repoRoot: opts.repoRoot });
  const token = opts.token ?? randomBytes(24).toString("hex");
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 0;
  const sseClients = new Set();
  let closed = false;

  if (bridge.child === null && !opts.noStart) await bridge.start();
  const sendSse = (res, obj) => {
    if (res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client disconnected */ }
  };
  const onEvent = (ev) => {
    if (!ev || ev._internal) return;
    for (const res of sseClients) sendSse(res, { kind: "event", event: ev });
  };
  const onExit = (info) => {
    for (const res of sseClients) sendSse(res, { kind: "engine_exit", ...info, snapshot: bridge.snapshot() });
  };
  bridge.on("event", onEvent);
  bridge.on("exit", onExit);

  const authorized = (req, url) => {
    const supplied = req.headers["x-desktop-token"] || url.searchParams.get("token") || "";
    return safeEqual(supplied, token);
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url ?? "/", `http://${host}`); }
    catch { return sendJson(res, 400, { error: "bad url" }); }
    const path = url.pathname;
    try {
      if (req.method === "GET" && (path === "/app.js" || path === "/styles.css")) {
        const name = path === "/app.js" ? "app.js" : "styles.css";
        const body = readFileSync(resolve(RENDERER_DIR, name));
        res.writeHead(200, { "content-type": MIME[extname(name)] ?? "application/octet-stream", "cache-control": "no-store" });
        return res.end(body);
      }
      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        if (!authorized(req, url)) return sendJson(res, 403, { error: "invalid desktop token" });
        const body = readFileSync(resolve(RENDERER_DIR, "index.html"));
        res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
        return res.end(body);
      }
      if (path === "/favicon.ico") { res.writeHead(204); return res.end(); }
      if (!path.startsWith("/api/") && path !== "/events") return sendJson(res, 404, { error: "not found" });
      if (!authorized(req, url)) return sendJson(res, 403, { error: "invalid desktop token" });

      if (req.method === "GET" && path === "/events") {
        if (closed) return sendJson(res, 503, { error: "server closing" });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write("retry: 2000\n\n");
        sseClients.add(res);
        sendSse(res, { kind: "snapshot", snapshot: bridge.snapshot() });
        const heartbeat = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* closed */ } }, 15_000);
        req.on("close", () => { clearInterval(heartbeat); sseClients.delete(res); });
        return;
      }

      const body = req.method === "POST" ? await readBody(req) : {};
      switch (path) {
        case "/api/snapshot":
          return sendJson(res, 200, bridge.snapshot());
        case "/api/query": {
          const id = await bridge.query(body.text, body.id);
          return sendJson(res, 200, { ok: true, id });
        }
        case "/api/cancel":
          bridge.cancel();
          return sendJson(res, 200, { ok: true });
        case "/api/permission":
          bridge.decidePermission(body.id, body.allow, body.scope);
          return sendJson(res, 200, { ok: true });
        case "/api/ask":
          bridge.answerAsk(body.id, body.answers, !!body.cancelled);
          return sendJson(res, 200, { ok: true });
        case "/api/session/switch": {
          const snapshot = await bridge.switchSession(String(body.id ?? ""));
          return sendJson(res, 200, { ok: true, snapshot });
        }
        case "/api/session/new": {
          const snapshot = await bridge.newSession();
          return sendJson(res, 200, { ok: true, snapshot });
        }
        case "/api/session/fork": {
          const result = await bridge.forkSession();
          return sendJson(res, 200, { ok: true, result, sessions: bridge.sessions });
        }
        case "/api/session/delete": {
          const deleted = await bridge.deleteSession(String(body.id ?? ""));
          return sendJson(res, 200, { ok: true, deleted, sessions: bridge.sessions });
        }
        case "/api/sessions": {
          const sessions = await bridge.refreshSessions();
          return sendJson(res, 200, { ok: true, sessions });
        }
        case "/api/status": {
          const status = await bridge.refreshStatus();
          return sendJson(res, 200, { ok: true, status });
        }
        case "/api/config": {
          if (req.method === "GET") {
            const raw = await bridge.configGet();
            const config = sanitizeConfigForUi(raw);
            return sendJson(res, 200, { ok: true, config, keyStatus: bridge.keyStatusFor(config), paths: bridge.configPaths(), permissionEnvOverride: bridge.permissionEnvOverride });
          }
          if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
          const result = await bridge.applySettings({ config: body.config, envVars: body.envVars });
          const config = sanitizeConfigForUi(result.config);
          return sendJson(res, 200, { ok: true, config, keyStatus: bridge.keyStatusFor(config), paths: bridge.configPaths(), permissionEnvOverride: bridge.permissionEnvOverride, snapshot: result.snapshot });
        }
        case "/api/permission-mode": {
          if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
          const result = await bridge.setPermissionMode(body.mode);
          const config = sanitizeConfigForUi(result.config);
          return sendJson(res, 200, {
            ok: true, mode: result.mode, envOverride: result.envOverride,
            config, keyStatus: bridge.keyStatusFor(config), paths: bridge.configPaths(),
            permissionEnvOverride: bridge.permissionEnvOverride, snapshot: result.snapshot,
          });
        }
        case "/api/permissions": {
          if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
          const tokens = await bridge.permissionsList();
          return sendJson(res, 200, { ok: true, tokens });
        }
        case "/api/permissions/revoke": {
          if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
          const result = await bridge.permissionsRevoke(body.id);
          return sendJson(res, 200, {
            ok: true, id: result.id, tokens: result.tokens,
            ...(result.snapshot ? { snapshot: result.snapshot } : {}),
            restartDeferred: !!result.restartDeferred,
          });
        }
        case "/api/files": {
          const files = await bridge.refreshFiles();
          return sendJson(res, 200, { ok: true, files });
        }
        case "/api/preview": {
          if (typeof body.path !== "string" || !body.path) return sendJson(res, 400, { error: "path is required" });
          const preview = await bridge.filePreview(body.path);
          return sendJson(res, 200, preview);
        }
        case "/api/git-diff": {
          if (typeof body.path !== "string" || !body.path) return sendJson(res, 400, { error: "path is required" });
          const diff = await bridge.gitFileDiff(body.path);
          return sendJson(res, 200, diff);
        }
        case "/api/file-diff": {
          if (typeof body.path !== "string" || !body.path) return sendJson(res, 400, { error: "path is required" });
          const diff = await bridge.fileDiff(body.path);
          return sendJson(res, 200, diff);
        }
        default:
          return sendJson(res, 404, { error: "unknown API" });
      }
    } catch (err) {
      const msg = String(err?.message ?? err);
      const status = /running|cancel it|already running|switching|starting|being saved|being updated|active session|cannot delete|open in another instance|still open|live owner|another workspace/i.test(msg) ? 409 : /required|empty|invalid JSON|invalid session|too large|invalid env|invalid config|invalid provider|invalid baseUrl|invalid model|invalid env var|invalid modelOverrides|unsupported provider|invalid permission|token not found/i.test(msg) ? 400 : 500;
      return sendJson(res, status, { error: msg });
    }
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolveListen(); });
  });
  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}/?token=${token}`;

  async function close() {
    if (closed) return;
    closed = true;
    bridge.off("event", onEvent);
    bridge.off("exit", onExit);
    for (const res of sseClients) { try { res.end(); } catch { /* closed */ } }
    sseClients.clear();
    await new Promise((r) => server.close(r));
    if (!opts.bridge) await bridge.stop();
  }

  return { bridge, server, token, port: actualPort, host, url, close, openUrl };
}

function parseCli(argv) {
  const out = { open: false, port: 0, workspace: process.env.ORBLOOP_DESKTOP_WORKSPACE || process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--open") out.open = true;
    else if (a === "--port") out.port = Number(argv[++i] ?? 0) || 0;
    else if (a === "--workspace") out.workspace = argv[++i] ?? "";
    else if (a === "--data-home") process.env.ORBLOOP_DATA_HOME = argv[++i] ?? process.env.ORBLOOP_DATA_HOME;
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cli = parseCli(process.argv.slice(2));
  createDesktopServer({ workspace: cli.workspace, port: cli.port }).then(async (desktop) => {
    process.stdout.write(`\nOrbLoop desktop (local only)\n  ${desktop.url}\n  workspace: ${desktop.bridge.workspace}\n\n`);
    if (cli.open) desktop.openUrl(desktop.url);
    const stop = async () => { try { await desktop.close(); } catch { /* closing */ } process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }).catch((err) => {
    process.stderr.write(`[desktop] failed: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
