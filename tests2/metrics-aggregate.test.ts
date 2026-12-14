// =============================================================================
// Cross-instance telemetry snapshots + aggregate /api/metrics view (item 3).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelemetryCollector } from "../src/observability/telemetry.js";
import {
  METRICS_STALE_TTL_MS,
  aggregateMetricsSnapshots,
  buildMetricsAggregateView,
  makeMetricsSnapshot,
  pruneStaleMetrics,
  readMetricsSnapshots,
  snapshotFilePath,
  writeMetricsSnapshot,
} from "../src/observability/metrics-registry.js";
import { DebugServer } from "../src/observability/debug-server.js";

function snap(sessionId: string, t: TelemetryCollector, opts: { updatedAt?: number; name?: string; device?: string } = {}) {
  return makeMetricsSnapshot({
    sessionId,
    name: opts.name ?? sessionId,
    device: opts.device ?? "dev",
    state: "idle",
    updatedAt: opts.updatedAt,
    metrics: t.getMetrics(),
    latency: t.getLatencySamples(),
  });
}

test("aggregate: sums counters, recomputes rates, merges latency samples for true percentiles", () => {
  const a = new TelemetryCollector();
  a.recordLlmCall({ promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheHitTokens: 60, cacheMissTokens: 40, durationMs: 10 });
  a.recordTool({ name: "read", success: true, durationMs: 5 });
  a.recordError("first");

  const b = new TelemetryCollector();
  b.recordLlmCall({ promptTokens: 200, completionTokens: 100, totalTokens: 300, cacheHitTokens: 20, cacheMissTokens: 80, durationMs: 30 });
  b.recordLlmCall({ promptTokens: 50, completionTokens: 25, totalTokens: 75, cacheHitTokens: 0, cacheMissTokens: 50, durationMs: 50 });
  b.recordTool({ name: "write", success: false, durationMs: 15 });
  b.recordCompression(2);

  const agg = aggregateMetricsSnapshots([snap("a", a), snap("b", b)]);
  assert.equal(agg.instanceCount, 2);
  assert.equal(agg.llm.calls, 3);
  assert.equal(agg.tokens.total, 525);
  assert.equal(agg.tokens.prompt, 350);
  assert.equal(agg.tokens.completion, 175);
  assert.equal(agg.tokens.totalCompletion, 175);
  assert.equal(agg.tokens.cacheHit, 80);
  assert.equal(agg.tokens.cacheMiss, 170);
  assert.equal(agg.tokens.cacheHitRate, 0.32, "recomputed from summed hit/miss");
  assert.equal(agg.tools.calls, 2);
  assert.equal(agg.tools.successes, 1);
  assert.equal(agg.tools.failures, 1);
  assert.equal(agg.tools.successRate, 0.5);
  assert.equal(agg.llm.p50LatencyMs, 30, "p50 over merged samples [10,30,50]");
  assert.equal(agg.llm.p95LatencyMs, 50);
  assert.equal(agg.tools.p50LatencyMs, 5, "lower median over merged tool samples [5,15]");
  assert.equal(agg.compression.triggers, 1);
  assert.equal(agg.compression.layers, 2);
  assert.equal(agg.errors.count, 1);
  assert.equal(agg.errors.last, "first");
});

test("snapshot: atomic write/read, sanitized errors, no audit payloads; corrupt files skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-snap-"));
  const t = new TelemetryCollector();
  t.recordLlmCall({ promptTokens: 10, completionTokens: 5, totalTokens: 15, durationMs: 7 });
  t.recordEvent("SECRET_EVENT", { text: "do-not-persist" });
  t.recordError("x".repeat(500));
  const s = snap("s1", t);
  assert.equal(writeMetricsSnapshot(dir, s), true);
  const file = snapshotFilePath(dir, "s1");
  assert.ok(existsSync(file));
  const raw = readFileSync(file, "utf-8");
  assert.ok(!raw.includes("SECRET_EVENT"), "audit ring must not be persisted in metrics.json");
  assert.ok(!raw.includes("do-not-persist"));
  assert.ok(raw.length < 20_000, "snapshot stays small");
  const read = readMetricsSnapshots(dir);
  assert.equal(read.length, 1);
  assert.equal(read[0].sessionId, "s1");
  assert.equal(read[0].metrics.tokens.total, 15);
  assert.equal(read[0].latency.llm.length, 1);

  mkdirSync(join(dir, "corrupt"), { recursive: true });
  writeFileSync(join(dir, "corrupt", "metrics.json"), "{not json", "utf-8");
  assert.equal(readMetricsSnapshots(dir).length, 1, "corrupt snapshot is skipped");
  rmSync(dir, { recursive: true, force: true });
});

test("view: self is live and overrides disk; live vs stale filtered; includeStale includes them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-view-"));
  const now = 2_000_000_000_000;
  const selfT = new TelemetryCollector(); selfT.recordLlmCall({ promptTokens: 10, completionTokens: 5, totalTokens: 15, durationMs: 10 });
  const liveT = new TelemetryCollector(); liveT.recordLlmCall({ promptTokens: 20, completionTokens: 10, totalTokens: 30, durationMs: 20 });
  const staleT = new TelemetryCollector(); staleT.recordLlmCall({ promptTokens: 40, completionTokens: 20, totalTokens: 60, durationMs: 30 });
  const self = makeMetricsSnapshot({ sessionId: "self-1", name: "Self", device: "d", state: "idle", updatedAt: now, metrics: selfT.getMetrics(), latency: selfT.getLatencySamples() });
  const live = makeMetricsSnapshot({ sessionId: "live-1", name: "Live <b>", device: "d", state: "idle", updatedAt: now - 1000, metrics: liveT.getMetrics(), latency: liveT.getLatencySamples() });
  const stale = makeMetricsSnapshot({ sessionId: "stale-1", name: "Stale", device: "d", state: "exited", updatedAt: now - 5000, metrics: staleT.getMetrics(), latency: staleT.getLatencySamples() });
  // Old disk copy for self must be ignored in favor of in-memory self.
  const oldSelf = makeMetricsSnapshot({ sessionId: "self-1", name: "Self", device: "d", updatedAt: now - 9999, metrics: new TelemetryCollector().getMetrics(), latency: { llm: [], tools: [] } });
  writeMetricsSnapshot(dir, oldSelf);
  writeMetricsSnapshot(dir, live);
  writeMetricsSnapshot(dir, stale);
  const records = new Map<string, any>([
    ["live-1", { sessionId: "live-1", name: "Live <b>", device: "d", state: "idle", heartbeat: now - 1000 }],
    ["stale-1", { sessionId: "stale-1", state: "exited", heartbeat: now - 5000 }],
  ]);

  const view = buildMetricsAggregateView({ self, snapshots: readMetricsSnapshots(dir), records, now, includeStale: false });
  assert.equal(view.instances.length, 3);
  assert.equal(view.aggregate.liveInstances, 2);
  assert.equal(view.aggregate.staleInstances, 1);
  assert.equal(view.aggregate.instanceCount, 2, "stale excluded from default aggregate");
  assert.equal(view.aggregate.tokens.total, 45, "self 15 + live 30, stale 60 excluded");
  const staleRow = view.instances.find((i) => i.sessionId === "stale-1")!;
  assert.equal(staleRow.live, false);
  assert.equal(staleRow.stale, true);
  const liveRow = view.instances.find((i) => i.sessionId === "live-1")!;
  assert.equal(liveRow.name, "Live <b>");

  const all = buildMetricsAggregateView({ self, snapshots: readMetricsSnapshots(dir), records, now, includeStale: true });
  assert.equal(all.aggregate.instanceCount, 3);
  assert.equal(all.aggregate.tokens.total, 105, "stale included on request");
  assert.equal(all.includeStale, true);
  rmSync(dir, { recursive: true, force: true });
});

test("pruneStaleMetrics: removes dead old snapshots, keeps live/recent, preserves inbox files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-prune-"));
  const now = 2_000_000_000_000;
  const mk = (id: string, updatedAt: number) => {
    const t = new TelemetryCollector();
    writeMetricsSnapshot(dir, makeMetricsSnapshot({ sessionId: id, name: id, device: "d", updatedAt, metrics: t.getMetrics(), latency: t.getLatencySamples() }));
  };
  mk("live-old", now - METRICS_STALE_TTL_MS * 2);
  mk("dead-old", now - METRICS_STALE_TTL_MS * 2);
  mk("dead-recent", now - 1000);
  mkdirSync(join(dir, "dead-old", "inbox"), { recursive: true });
  writeFileSync(join(dir, "dead-old", "inbox", "x.json"), "{}", "utf-8");
  writeFileSync(join(dir, "live-old.json"), JSON.stringify({ sessionId: "live-old", state: "idle", heartbeat: now }), "utf-8");
  writeFileSync(join(dir, "dead-recent.json"), JSON.stringify({ sessionId: "dead-recent", state: "exited", heartbeat: now - 1000 }), "utf-8");

  const pruned = pruneStaleMetrics(dir, { now });
  assert.deepEqual(pruned, ["dead-old"]);
  assert.ok(existsSync(snapshotFilePath(dir, "live-old")), "live instance metrics kept");
  assert.ok(existsSync(snapshotFilePath(dir, "dead-recent")), "recent dead instance metrics kept within TTL");
  assert.ok(!existsSync(snapshotFilePath(dir, "dead-old")), "old dead metrics removed");
  assert.ok(existsSync(join(dir, "dead-old", "inbox", "x.json")), "inbox files are not touched by metrics GC");
  rmSync(dir, { recursive: true, force: true });
});

test("HTTP /api/metrics is an authenticated aggregate view; ?scope=self and ?includeStale=1 stay explicit", async () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-http-metrics-"));
  process.env.OUROBOROS_DATA_HOME = home;
  const instancesDir = join(home, "instances");
  const now = Date.now();
  const selfT = new TelemetryCollector();
  selfT.recordLlmCall({ promptTokens: 10, completionTokens: 5, totalTokens: 15, durationMs: 10 });
  const otherT = new TelemetryCollector();
  otherT.recordLlmCall({ promptTokens: 20, completionTokens: 10, totalTokens: 30, durationMs: 20 });
  const deadT = new TelemetryCollector();
  deadT.recordLlmCall({ promptTokens: 40, completionTokens: 20, totalTokens: 60, durationMs: 30 });
  writeMetricsSnapshot(instancesDir, makeMetricsSnapshot({ sessionId: "other-1", name: "Other <script>", device: "d", updatedAt: now, metrics: otherT.getMetrics(), latency: otherT.getLatencySamples() }));
  writeMetricsSnapshot(instancesDir, makeMetricsSnapshot({ sessionId: "dead-1", name: "Dead", device: "d", state: "exited", updatedAt: now - 5000, metrics: deadT.getMetrics(), latency: deadT.getLatencySamples() }));
  writeFileSync(join(instancesDir, "other-1.json"), JSON.stringify({ sessionId: "other-1", name: "Other <script>", device: "d", state: "idle", heartbeat: now }), "utf-8");
  writeFileSync(join(instancesDir, "dead-1.json"), JSON.stringify({ sessionId: "dead-1", name: "Dead", state: "exited", heartbeat: now - 5000 }), "utf-8");

  const server = new DebugServer({
    telemetry: selfT,
    sessionId: "self-http",
    instanceName: "Self",
    device: "d",
    instancesDir,
    audit: { getRecent: () => [] },
  }, 0);
  const port = await new Promise<number>((resolve, reject) => {
    server.start((p) => resolve(p));
    setTimeout(() => reject(new Error("debug server did not start")), 5000);
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/api/metrics`)).status, 401);
    const headers = { Authorization: `Bearer ${server.getAuthToken()}` };
    const view = await (await fetch(`${base}/api/metrics`, { headers })).json() as any;
    assert.equal(view.aggregate.liveInstances, 2);
    assert.equal(view.aggregate.staleInstances, 1);
    assert.equal(view.aggregate.instanceCount, 2);
    assert.equal(view.aggregate.tokens.total, 45, "self 15 + live other 30; stale excluded");
    assert.equal(view.instances.length, 3);
    const selfRes = await (await fetch(`${base}/api/metrics?scope=self`, { headers })).json() as any;
    assert.equal(selfRes.tokens.total, 15);
    const all = await (await fetch(`${base}/api/metrics?includeStale=1`, { headers })).json() as any;
    assert.equal(all.aggregate.instanceCount, 3);
    assert.equal(all.aggregate.tokens.total, 105);

    const html = await (await fetch(`${base}/?token=${server.getAuthToken()}`)).text();
    assert.ok(html.includes("Instances (3)"));
    assert.ok(html.includes("&lt;script&gt;"), "instance names are escaped in the dashboard");
    assert.ok(!html.includes("Other <script>"), "raw instance name must not reach the dashboard");
  } finally {
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
