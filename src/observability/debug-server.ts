import { reportError } from "../util/error-report.js";

// =============================================================================
// Debug Server — Minimal HTTP dashboard for agent observability (Phase 5)
// =============================================================================

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { listenFallback } from "../coordination/listen-fallback.js";
import { VERSION } from "../version.js";
import {
  buildMetricsAggregateView,
  makeMetricsSnapshot,
  readInstanceRecords,
  readMetricsSnapshots,
  type MetricsAggregateView,
} from "./metrics-registry.js";
import type { TelemetryMetrics } from "./telemetry.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { EventBus } from "../bus/event-bus.js";
import type { TaskRegistry } from "../orchestration/task-registry.js";

/** Escape untrusted strings before interpolating into the dashboard HTML. */
function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => (
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;"
  ));
}

export interface DebugServerContext {
  agentRegistry?: AgentRegistry;
  bus?: EventBus;
  tasks?: TaskRegistry;
  telemetry?: any;
  audit?: any;
  hookRegistry?: { list: () => Array<{ anchor: string; source: string; priority: number }> };
  /** Identity of THIS instance for the cross-instance metrics view. */
  sessionId?: string;
  instanceName?: string;
  device?: string;
  /** Directory holding per-instance snapshots (defaults to <dataHome>/instances). */
  instancesDir?: string;
}

export class DebugServer {
  private server: ReturnType<typeof createServer> | null = null;
  private ctx: DebugServerContext;
  private port: number;
  private actualPort: number | null = null;
  private authToken: string;

  constructor(ctx: DebugServerContext, port: number = 9876) {
    this.ctx = ctx;
    this.port = port;

    // Stable per-profile token: reuse debug.token when present, otherwise
    // generate a fresh random token and persist it (0600) so a restart does not
    // invalidate bookmarks/tooling.
    const tokenPath = dataPath("debug.token");
    let existing = "";
    try { if (existsSync(tokenPath)) existing = readFileSync(tokenPath, "utf-8").trim(); } catch  (__ouroborosErr) { reportError("observability.debug-server", __ouroborosErr);  /* regenerate */ }
    if (existing) {
      this.authToken = existing;
    } else {
      this.authToken = `debug-${randomBytes(16).toString("hex")}`;
      try { writeFileSync(tokenPath, this.authToken, { encoding: "utf-8", mode: 0o600 }); } catch  (__ouroborosErr) { reportError("observability.debug-server", __ouroborosErr);  /* token is still printed */ }
    }
  }

  /** Bearer token for API clients (the dashboard prints it on startup). */
  getAuthToken(): string {
    return this.authToken;
  }

  /** Actual bound port (may differ from the preferred port after EADDRINUSE fallback). */
  getPort(): number {
    return this.actualPort ?? this.port;
  }

  start(onPort?: (port: number) => void): void {
    this.server = createServer((req, res) => this.handleRequest(req, res));
    // Port fallback so the second instance's /debug doesn't crash on EADDRINUSE.
    listenFallback(this.server, this.port, { name: "Debug", host: "127.0.0.1", onPort: (p) => {
      this.actualPort = p;
      process.stderr.write(`[Debug] Dashboard at http://localhost:${p}/?token=${this.authToken}\n`);
      process.stderr.write(`[Debug] Token: ${this.authToken}\n`);
      onPort?.(p);
    } });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // No wildcard CORS: the dashboard is same-origin, CLI/scripts use curl or
    // explicit headers. A browser on another origin must not read this API.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    let url: URL;
    try { url = new URL(req.url ?? "/", "http://127.0.0.1"); }
    catch { res.writeHead(400); res.end("Bad request"); return; }
    const path = url.pathname;

    if (path === "/favicon.ico") { res.writeHead(204); res.end(); return; }

    // Every data-bearing route is authenticated. The root HTML needs a token
    // too: browsers cannot send an Authorization header on navigation, so the
    // dashboard URL carries ?token=...; APIs accept the Bearer header (and, for
    // tooling/convenience, the same query token).
    const auth = req.headers["authorization"];
    const queryToken = url.searchParams.get("token");
    const authorized = auth === `Bearer ${this.authToken}` || queryToken === this.authToken;
    if (!authorized) {
      res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="ouroboros-debug"' });
      res.end(JSON.stringify({ error: "Unauthorized. Open the tokenized Dashboard URL or send Authorization: Bearer <token>" }));
      return;
    }

    switch (path) {
      case "/": return this.serveDashboard(res);
      case "/api/agents": return this.serveJson(res, this.getAgents());
      case "/api/tasks": return this.serveJson(res, this.getTasks());
      case "/api/metrics": {
        // Default: cross-instance aggregate view. `?scope=self` keeps the old
        // flat single-instance shape for scripts/back-compat.
        if (url.searchParams.get("scope") === "self") return this.serveJson(res, this.getMetrics());
        return this.serveJson(res, this.getAggregateMetrics(url.searchParams.get("includeStale") === "1"));
      }
      case "/api/audit": return this.serveJson(res, this.ctx.audit?.getRecent?.(50) ?? []);
      case "/api/hooks": return this.serveJson(res, this.ctx.hookRegistry?.list?.() ?? []);
      default: res.writeHead(404); res.end("Not found");
    }
  }

  /** Safe metrics accessor — telemetry is optional; return a zero-shaped object when absent */
  private getMetrics(): any {
    const m = this.ctx.telemetry?.getMetrics?.();
    if (m && typeof m === "object") return m;
    return {
      uptimeMs: 0,
      tokens: { prompt: 0, completion: 0, total: 0, totalCompletion: 0, cacheHit: 0, cacheMiss: 0, cacheHitRate: 0 },
      llm: { calls: 0, p50LatencyMs: 0, p95LatencyMs: 0 },
      tools: { calls: 0, successes: 0, failures: 0, successRate: 0, p50LatencyMs: 0 },
      compression: { triggers: 0, layers: 0 },
      errors: { count: 0 },
      memory: { heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1048576), rssMB: Math.round(process.memoryUsage().rss / 1048576) },
      audit: { buffered: 0, capacity: 0 },
    };
  }

  /** Cross-instance metrics view: self in-memory + live/stale disk snapshots. */
  private getAggregateMetrics(includeStale: boolean): MetricsAggregateView {
    const dir = this.ctx.instancesDir ?? dataPath("instances");
    const metrics = this.getMetrics() as TelemetryMetrics;
    const self = makeMetricsSnapshot({
      sessionId: this.ctx.sessionId ?? "self",
      name: this.ctx.instanceName ?? "this-instance",
      device: this.ctx.device ?? "",
      state: "live",
      metrics,
      latency: this.ctx.telemetry?.getLatencySamples?.() ?? { llm: [], tools: [] },
    });
    return buildMetricsAggregateView({
      self,
      snapshots: readMetricsSnapshots(dir),
      records: readInstanceRecords(dir),
      includeStale,
    });
  }

  private serveJson(res: ServerResponse, data: unknown): void {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data, null, 2));
  }

  private serveDashboard(res: ServerResponse): void {
    const view = this.getAggregateMetrics(false);
    const metrics = view.aggregate;
    const instances = view.instances;
    const agents = this.getAgents();
    const tasks = this.getTasks();

    const html = `<!DOCTYPE html>
<html><head><title>Ouroboros Debug</title>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:monospace;background:#1a1a2e;color:#e0e0e0;padding:20px;margin:0}
  h1{color:#00d4ff}h2{color:#ff6b6b;margin-top:24px}
  .card{background:#16213e;border:1px solid #0f3460;border-radius:8px;padding:16px;margin:8px 0}
  .metric{display:inline-block;background:#0f3460;border-radius:6px;padding:10px 16px;margin:4px;text-align:center}
  .metric .value{font-size:24px;font-weight:bold;color:#00d4ff}
  .metric .label{font-size:12px;color:#aaa;margin-top:4px}
  .agent-ok{border-left:3px solid #00ff88}.agent-busy{border-left:3px solid #ff6b6b}
  table{width:100%;border-collapse:collapse;margin:8px 0}
  th,td{padding:6px 12px;text-align:left;border-bottom:1px solid #0f3460}
  th{color:#00d4ff}
  .refresh{color:#aaa;font-size:12px;float:right}
</style></head><body>
<h1>Ouroboros Debug Dashboard <span class="refresh">v${esc(VERSION)}</span></h1>

<h2>Overview (live instances: ${view.aggregate.liveInstances}, stale: ${view.aggregate.staleInstances})</h2>
<div>
  <div class="metric"><div class="value">${agents.length}</div><div class="label">Agents (this instance)</div></div>
  <div class="metric"><div class="value">${(metrics.tokens?.total ?? metrics.tokens?.totalCompletion ?? 0).toLocaleString()}</div><div class="label">Tokens (live)</div></div>
  <div class="metric"><div class="value">${((metrics.tools?.successRate ?? 0) * 100).toFixed(1)}%</div><div class="label">Tool Success</div></div>
  <div class="metric"><div class="value">${metrics.llm?.p50LatencyMs ?? 0}ms</div><div class="label">LLM P50</div></div>
  <div class="metric"><div class="value">${((metrics.tokens?.cacheHitRate ?? 0) * 100).toFixed(1)}%</div><div class="label">Cache Hit</div></div>
  <div class="metric"><div class="value">${metrics.llm?.calls ?? 0}</div><div class="label">LLM Calls</div></div>
  <div class="metric"><div class="value">${metrics.errors?.count ?? 0}</div><div class="label">Errors</div></div>
  <div class="metric"><div class="value">${metrics.memory?.heapUsedMB ?? 0}MB</div><div class="label">Heap (sum)</div></div>
  <div class="metric"><div class="value">${metrics.compression?.triggers ?? 0}</div><div class="label">Compactions</div></div>
</div>

<h2>Instances (${instances.length})</h2>
<table><tr><th>Session</th><th>Name</th><th>State</th><th>Live</th><th>Tokens</th><th>LLM</th><th>Errors</th><th>Updated</th></tr>
${instances.map((i: any) =>
  `<tr><td>${esc(i.sessionId)}</td><td>${esc(i.name)}</td><td>${esc(i.state)}</td><td>${i.live ? "yes" : "stale"}</td><td>${Number(i.metrics?.tokens?.total ?? 0).toLocaleString()}</td><td>${Number(i.metrics?.llm?.calls ?? 0)}</td><td>${Number(i.metrics?.errors?.count ?? 0)}</td><td>${i.updatedAt ? new Date(i.updatedAt).toISOString() : "-"}</td></tr>`
).join("") || "<tr><td colspan=8>No instances</td></tr>"}</table>

<h2>Agents (${agents.length}, this instance)</h2>
${agents.map((a: any) =>
  `<div class="card agent-${a.state === 'active' ? 'busy' : 'ok'}">
    <strong>${esc(a.id)}</strong> [${esc(a.state)}]
    Type: ${esc(a.type)} | Turns: ${esc(a.turns ?? 0)} | Tokens: ${esc(a.tokens ?? 0)}
  </div>`
).join("") || "<div class='card'>No agents</div>"}

<h2>Tasks (${tasks.length})</h2>
<table><tr><th>ID</th><th>Status</th><th>Agent</th><th>Description</th></tr>
${tasks.map((t: any) =>
  `<tr><td>${esc(t.taskId)}</td><td>${esc(t.status)}</td><td>${esc(t.assignedAgentId ?? '-')}</td><td>${esc(String(t.description ?? '').slice(0, 60))}</td></tr>`
).join("") || "<tr><td colspan=4>No tasks</td></tr>"}</table>

<p style="color:#aaa;margin-top:32px;font-size:12px">
  API: /api/agents | /api/tasks | /api/metrics (aggregate; ?scope=self | ?includeStale=1) | /api/audit | /api/hooks
</p>
</body></html>`;

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  }

  private getAgents(): Array<Record<string, unknown>> {
    if (!this.ctx.agentRegistry) return [];
    const instances = this.ctx.agentRegistry.listInstances();
    return instances.map((i) => ({
      id: `${i.contract.identity.source}:${i.contract.identity.name}`,
      type: i.contract.type,
      state: i.state,
      turns: i.budgetStatus?.turnsUsed ?? 0,
      tokens: i.budgetStatus?.tokensUsed ?? 0,
    }));
  }

  private getTasks(): Array<Record<string, unknown>> {
    if (!this.ctx.tasks) return [];
    return this.ctx.tasks.getAllTasks().map((t) => ({
      taskId: t.taskId,
      status: t.status,
      assignedAgentId: t.assignedAgentId,
      description: t.description,
    }));
  }
}
