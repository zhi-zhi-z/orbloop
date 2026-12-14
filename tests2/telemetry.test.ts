// =============================================================================
// Telemetry collector + debug API — real metrics, bounded audit ring.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelemetryCollector } from "../src/observability/telemetry.js";
import { DebugServer } from "../src/observability/debug-server.js";

test("telemetry: accumulates tokens, cache rate, latency percentiles and tool outcomes", () => {
  const t = new TelemetryCollector();
  t.recordLlmCall({ promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheHitTokens: 80, cacheMissTokens: 20, durationMs: 10 });
  t.recordLlmCall({ promptTokens: 200, completionTokens: 100, totalTokens: 300, cacheHitTokens: 0, cacheMissTokens: 100, durationMs: 20 });
  t.recordLlmCall({ promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheHitTokens: 40, cacheMissTokens: 60, durationMs: 30 });
  t.recordTool({ name: "read", success: true, durationMs: 5 });
  t.recordTool({ name: "read", success: false, durationMs: 15 });
  t.recordTool({ name: "write", success: true, durationMs: 25 });
  t.recordCompression(2);
  t.recordError("boom");

  const m = t.getMetrics();
  assert.equal(m.llm.calls, 3);
  assert.equal(m.tokens.total, 600);
  assert.equal(m.tokens.totalCompletion, 200);
  assert.equal(m.tokens.cacheHit, 120);
  assert.equal(m.tokens.cacheMiss, 180);
  assert.equal(m.tokens.cacheHitRate, 0.4);
  assert.equal(m.llm.p50LatencyMs, 20);
  assert.equal(m.llm.p95LatencyMs, 30);
  assert.equal(m.tools.calls, 3);
  assert.equal(m.tools.successes, 2);
  assert.equal(m.tools.failures, 1);
  assert.equal(m.tools.successRate, 0.667);
  assert.equal(m.tools.p50LatencyMs, 15);
  assert.equal(m.compression.triggers, 1);
  assert.equal(m.compression.layers, 2);
  assert.equal(m.errors.count, 1);
  assert.equal(m.errors.last, "boom");
  assert.ok(m.memory.heapUsedMB > 0);
});

test("telemetry: audit ring is bounded and returns the newest tail", () => {
  const t = new TelemetryCollector(5);
  for (let i = 0; i < 8; i++) t.recordEvent("E", { i });
  assert.equal(t.getAudit(10).length, 5);
  assert.deepEqual(t.getAudit(10).map((e) => (e.payload as any).i), [3, 4, 5, 6, 7]);
  assert.deepEqual(t.getAudit(2).map((e) => (e.payload as any).i), [6, 7]);
  assert.deepEqual(t.getAudit(0), []);
  assert.equal(t.getMetrics().audit.buffered, 5);
});

test("telemetry: reset clears counters and audit", () => {
  const t = new TelemetryCollector();
  t.recordLlmCall({ promptTokens: 1, completionTokens: 1, totalTokens: 2 });
  t.recordTool({ name: "x", success: false });
  t.recordCompression();
  t.recordError("e");
  t.recordEvent("X", {});
  t.reset();
  const m = t.getMetrics();
  assert.equal(m.llm.calls, 0);
  assert.equal(m.tokens.total, 0);
  assert.equal(m.tools.calls, 0);
  assert.equal(m.compression.triggers, 0);
  assert.equal(m.errors.count, 0);
  assert.equal(m.audit.buffered, 0);
});

test("debug server: root and APIs are authenticated, no wildcard CORS, dashboard HTML escapes data", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-debug-"));
  process.env.OUROBOROS_DATA_HOME = home;
  const t = new TelemetryCollector();
  t.recordLlmCall({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cacheHitTokens: 5, cacheMissTokens: 5, durationMs: 7 });
  t.recordEvent("TEST_EVENT", { ok: true });
  const server = new DebugServer({
    telemetry: t,
    audit: { getRecent: (n?: number) => t.getAudit(n ?? 50) },
    tasks: { getAllTasks: () => [{ taskId: "t1", status: "active", assignedAgentId: "a", description: "<script>alert(1)</script>" }] } as any,
  }, 0);

  const port = await new Promise<number>((resolve, reject) => {
    try {
      server.start((p) => resolve(p));
      setTimeout(() => reject(new Error("debug server did not start")), 5000);
    } catch (e) { reject(e); }
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal(server.getPort(), port);
    // Token is persisted (0600) so restarts keep the same token.
    assert.ok(existsSync(join(home, "debug.token")));
    assert.equal(readFileSync(join(home, "debug.token"), "utf-8").trim(), server.getAuthToken());

    // Root used to be unauthenticated and embedded real metrics/agents/tasks.
    const rootUnauth = await fetch(`${base}/`);
    assert.equal(rootUnauth.status, 401);
    assert.equal(rootUnauth.headers.get("access-control-allow-origin"), null, "no wildcard CORS");
    const rootUnauthBody = await rootUnauth.text();
    assert.ok(!rootUnauthBody.includes("Ouroboros Debug Dashboard"), "unauthenticated root must not leak dashboard data");

    const urlWithToken = `${base}/?token=${server.getAuthToken()}`;
    const root = await fetch(urlWithToken);
    assert.equal(root.status, 200);
    assert.equal(root.headers.get("access-control-allow-origin"), null);
    const html = await root.text();
    assert.ok(html.includes("Ouroboros Debug Dashboard"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "task description must be HTML-escaped");
    assert.ok(!html.includes("<script>alert(1)</script>"), "raw script must not reach the dashboard");

    const unauth = await fetch(`${base}/api/metrics`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("access-control-allow-origin"), null);

    const headers = { Authorization: `Bearer ${server.getAuthToken()}` };
    const metricsRes = await fetch(`${base}/api/metrics`, { headers });
    assert.equal(metricsRes.status, 200);
    const view = await metricsRes.json() as any;
    assert.equal(view.schema, 1);
    assert.equal(view.aggregate.tokens.total, 15);
    assert.equal(view.aggregate.llm.calls, 1);
    assert.equal(view.aggregate.instanceCount, 1);
    assert.equal(view.aggregate.liveInstances, 1);
    assert.equal(view.self.metrics.tokens.total, 15);
    assert.equal(view.instances.length, 1);
    assert.equal(view.instances[0].live, true);

    // Back-compat: the old flat single-instance shape stays available explicitly.
    const selfRes = await fetch(`${base}/api/metrics?scope=self`, { headers });
    assert.equal(selfRes.status, 200);
    const selfMetrics = await selfRes.json() as any;
    assert.equal(selfMetrics.tokens.total, 15);
    assert.equal(selfMetrics.llm.calls, 1);

    const auditRes = await fetch(`${base}/api/audit`, { headers });
    assert.equal(auditRes.status, 200);
    const audit = await auditRes.json() as any[];
    assert.equal(audit.length, 1);
    assert.equal(audit[0].type, "TEST_EVENT");
  } finally {
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
