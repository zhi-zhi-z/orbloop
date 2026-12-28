import { reportError } from "../util/error-report.js";

// =============================================================================
// Cross-instance telemetry snapshots + aggregate view.
//
// Each instance publishes a small snapshot to
//   <dataHome>/instances/<sessionId>/metrics.json
// (atomic tmp+rename, no audit ring / prompts / tool outputs — counters and
// bounded latency samples only). `/api/metrics` reads all snapshots, overlays
// live self telemetry, classifies liveness from instances/<id>.json heartbeats,
// and returns an aggregate view. Percentiles are recomputed from merged latency
// samples; averaging p50/p95 values would be wrong.
// =============================================================================

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { percentile, type TelemetryMetrics } from "./telemetry.js";
import { DEFAULT_INSTANCE_NAME } from "../instance-name.js";

const METRICS_SNAPSHOT_SCHEMA = 1;
/** Same heartbeat staleness threshold as Blackboard (90s). */
const INSTANCE_STALE_MS = 90_000;
/** Keep a just-exited instance visible for a short grace period. */
const INSTANCE_EXITED_GRACE_MS = 5 * 60_000;
/** Dead instances' metrics files are pruned after this age. */
export const METRICS_STALE_TTL_MS = 24 * 60 * 60 * 1000;

interface LatencySamples {
  llm: number[];
  tools: number[];
}

export interface InstanceMetricsSnapshot {
  schema: number;
  sessionId: string;
  name: string;
  device: string;
  pid: number;
  state: string;
  startedAt: number;
  updatedAt: number;
  metrics: TelemetryMetrics;
  latency: LatencySamples;
}

export interface InstanceRecord {
  sessionId: string;
  name?: string;
  device?: string;
  pid?: number;
  state?: string;
  heartbeat?: number;
  [key: string]: unknown;
}

export interface AggregateMetrics extends TelemetryMetrics {
  instanceCount: number;
  liveInstances: number;
  staleInstances: number;
}

interface MetricsInstanceView {
  sessionId: string;
  name: string;
  device: string;
  state: string;
  live: boolean;
  stale: boolean;
  updatedAt: number;
  metrics: TelemetryMetrics;
}

export interface MetricsAggregateView {
  schema: number;
  generatedAt: number;
  includeStale: boolean;
  self: { sessionId: string; name: string; metrics: TelemetryMetrics };
  aggregate: AggregateMetrics;
  instances: MetricsInstanceView[];
}

export interface MakeSnapshotInput {
  sessionId: string;
  name: string;
  device: string;
  state?: string;
  pid?: number;
  startedAt?: number;
  updatedAt?: number;
  metrics: TelemetryMetrics;
  latency?: LatencySamples;
}

function emptyLatency(): LatencySamples {
  return { llm: [], tools: [] };
}

function finiteSamples(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  return values.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
}

/** Build a schema-valid snapshot, truncating the last error to 240 chars. */
export function makeMetricsSnapshot(input: MakeSnapshotInput): InstanceMetricsSnapshot {
  const m = input.metrics;
  const last = m?.errors?.last;
  const metrics: TelemetryMetrics = {
    ...m,
    errors: { count: Math.max(0, Number(m?.errors?.count) || 0), ...(last ? { last: String(last).slice(0, 240) } : {}) },
  };
  const lat = input.latency ?? emptyLatency();
  return {
    schema: METRICS_SNAPSHOT_SCHEMA,
    sessionId: input.sessionId,
    name: input.name || DEFAULT_INSTANCE_NAME,
    device: input.device || "",
    pid: input.pid ?? process.pid,
    state: input.state ?? "idle",
    startedAt: input.startedAt ?? metrics.startedAt ?? Date.now(),
    updatedAt: input.updatedAt ?? Date.now(),
    metrics,
    latency: { llm: finiteSamples(lat.llm), tools: finiteSamples(lat.tools) },
  };
}

/** Atomically write instances/<sessionId>/metrics.json. Never throws. */
export function writeMetricsSnapshot(instancesDir: string, snapshot: InstanceMetricsSnapshot): boolean {
  try {
    const dir = join(instancesDir, snapshot.sessionId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "metrics.json");
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

function isValidSnapshot(v: any): v is InstanceMetricsSnapshot {
  return !!v && typeof v === "object"
    && typeof v.sessionId === "string" && v.sessionId.length > 0
    && !!v.metrics && typeof v.metrics === "object"
    && v.metrics.tokens && typeof v.metrics.tokens === "object"
    && v.metrics.llm && typeof v.metrics.llm === "object"
    && v.metrics.tools && typeof v.metrics.tools === "object";
}

/** Read valid metrics snapshots; corrupt/partial files are skipped. */
export function readMetricsSnapshots(instancesDir: string): InstanceMetricsSnapshot[] {
  const out: InstanceMetricsSnapshot[] = [];
  let entries: import("node:fs").Dirent[] = [];
  try { entries = readdirSync(instancesDir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const file = join(instancesDir, e.name, "metrics.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf-8"));
      if (!isValidSnapshot(parsed)) continue;
      if (parsed.sessionId !== e.name) continue;
      out.push(parsed);
    } catch  (__orbloopErr) { reportError("observability.metrics-registry", __orbloopErr);  /* corrupt snapshot — skip */ }
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** Read instances/<id>.json records (liveness/name/state). */
export function readInstanceRecords(instancesDir: string): Map<string, InstanceRecord> {
  const map = new Map<string, InstanceRecord>();
  let names: string[] = [];
  try { names = readdirSync(instancesDir); } catch { return map; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = join(instancesDir, name);
    try {
      if (!statSync(file).isFile()) continue;
      const rec = JSON.parse(readFileSync(file, "utf-8")) as InstanceRecord;
      if (!rec || typeof rec.sessionId !== "string") continue;
      map.set(rec.sessionId, rec);
    } catch  (__orbloopErr) { reportError("observability.metrics-registry", __orbloopErr);  /* corrupt record — skip */ }
  }
  return map;
}

export function isInstanceRecordLive(record: InstanceRecord | undefined, now: number = Date.now()): boolean {
  if (!record) return false;
  if (record.state === "exited") return false;
  const hb = Number(record.heartbeat) || 0;
  return hb > 0 && now - hb <= INSTANCE_STALE_MS;
}

/** Recently exited instances stay protected from size GC for a short grace period. */
export function isInstanceRecordProtected(record: InstanceRecord | undefined, now: number = Date.now()): boolean {
  if (!record) return false;
  if (isInstanceRecordLive(record, now)) return true;
  if (record.state === "exited") {
    const hb = Number(record.heartbeat) || 0;
    return hb > 0 && now - hb <= INSTANCE_EXITED_GRACE_MS;
  }
  return false;
}

function cloneMetrics(m: TelemetryMetrics): TelemetryMetrics {
  return JSON.parse(JSON.stringify(m));
}

function emptyAggregate(): AggregateMetrics {
  return {
    startedAt: 0,
    uptimeMs: 0,
    tokens: { prompt: 0, completion: 0, total: 0, totalCompletion: 0, cacheHit: 0, cacheMiss: 0, cacheHitRate: 0 },
    llm: { calls: 0, p50LatencyMs: 0, p95LatencyMs: 0 },
    tools: { calls: 0, successes: 0, failures: 0, successRate: 0, p50LatencyMs: 0 },
    compression: { triggers: 0, layers: 0 },
    errors: { count: 0 },
    memory: { heapUsedMB: 0, rssMB: 0 },
    audit: { buffered: 0, capacity: 0 },
    instanceCount: 0,
    liveInstances: 0,
    staleInstances: 0,
  };
}

/**
 * Sum snapshots. Rates are recomputed from summed numerators/denominators;
 * percentiles are recomputed from merged latency samples.
 */
export function aggregateMetricsSnapshots(snapshots: InstanceMetricsSnapshot[]): AggregateMetrics {
  const agg = emptyAggregate();
  const llmSamples: number[] = [];
  const toolSamples: number[] = [];
  let startedAt = 0;
  let latestErrorAt = -1;
  let latestError: string | undefined;

  for (const snap of snapshots) {
    const m = snap.metrics;
    agg.instanceCount++;
    if (m.startedAt && (!startedAt || m.startedAt < startedAt)) startedAt = m.startedAt;
    agg.uptimeMs = Math.max(agg.uptimeMs, Number(m.uptimeMs) || 0);
    agg.tokens.prompt += Number(m.tokens?.prompt) || 0;
    agg.tokens.completion += Number(m.tokens?.completion) || 0;
    agg.tokens.total += Number(m.tokens?.total) || 0;
    agg.tokens.totalCompletion += Number(m.tokens?.totalCompletion ?? m.tokens?.completion) || 0;
    agg.tokens.cacheHit += Number(m.tokens?.cacheHit) || 0;
    agg.tokens.cacheMiss += Number(m.tokens?.cacheMiss) || 0;
    agg.llm.calls += Number(m.llm?.calls) || 0;
    llmSamples.push(...finiteSamples(snap.latency?.llm));
    agg.tools.calls += Number(m.tools?.calls) || 0;
    agg.tools.successes += Number(m.tools?.successes) || 0;
    agg.tools.failures += Number(m.tools?.failures ?? ((Number(m.tools?.calls) || 0) - (Number(m.tools?.successes) || 0))) || 0;
    toolSamples.push(...finiteSamples(snap.latency?.tools));
    agg.compression.triggers += Number(m.compression?.triggers) || 0;
    agg.compression.layers += Number(m.compression?.layers) || 0;
    agg.errors.count += Number(m.errors?.count) || 0;
    if (m.errors?.last && (snap.updatedAt || 0) >= latestErrorAt) {
      latestErrorAt = snap.updatedAt || 0;
      latestError = m.errors.last;
    }
    agg.memory.heapUsedMB += Number(m.memory?.heapUsedMB) || 0;
    agg.memory.rssMB += Number(m.memory?.rssMB) || 0;
    agg.audit.buffered += Number(m.audit?.buffered) || 0;
    agg.audit.capacity += Number(m.audit?.capacity) || 0;
  }

  agg.startedAt = startedAt;
  const cacheDenom = agg.tokens.cacheHit + agg.tokens.cacheMiss;
  agg.tokens.cacheHitRate = cacheDenom > 0 ? Math.round((agg.tokens.cacheHit / cacheDenom) * 1000) / 1000 : 0;
  agg.tools.failures = Math.max(0, agg.tools.calls - agg.tools.successes);
  agg.tools.successRate = agg.tools.calls > 0 ? Math.round((agg.tools.successes / agg.tools.calls) * 1000) / 1000 : 0;
  agg.llm.p50LatencyMs = percentile(llmSamples, 50);
  agg.llm.p95LatencyMs = percentile(llmSamples, 95);
  agg.tools.p50LatencyMs = percentile(toolSamples, 50);
  if (latestError !== undefined) agg.errors.last = String(latestError).slice(0, 240);
  return agg;
}

export interface BuildAggregateViewInput {
  self: InstanceMetricsSnapshot;
  snapshots: InstanceMetricsSnapshot[];
  records: Map<string, InstanceRecord>;
  now?: number;
  includeStale?: boolean;
}

/** Build the cross-instance view: self is always live and overrides its disk snapshot. */
export function buildMetricsAggregateView(input: BuildAggregateViewInput): MetricsAggregateView {
  const now = input.now ?? Date.now();
  const includeStale = !!input.includeStale;
  const entries: Array<{ snapshot: InstanceMetricsSnapshot; live: boolean; stale: boolean }> = [];
  const self = input.self;
  entries.push({ snapshot: self, live: true, stale: false });
  for (const snap of input.snapshots) {
    if (snap.sessionId === self.sessionId) continue; // in-memory self is authoritative
    const live = isInstanceRecordLive(input.records.get(snap.sessionId), now);
    entries.push({ snapshot: snap, live, stale: !live });
  }
  entries.sort((a, b) => (b.snapshot.updatedAt || 0) - (a.snapshot.updatedAt || 0));

  const instances: MetricsInstanceView[] = entries.map(({ snapshot, live, stale }) => {
    const rec = snapshot.sessionId === self.sessionId ? undefined : input.records.get(snapshot.sessionId);
    return {
      sessionId: snapshot.sessionId,
      name: snapshot.name || rec?.name || snapshot.sessionId.slice(0, 8),
      device: snapshot.device || rec?.device || "",
      state: String(rec?.state ?? snapshot.state ?? (live ? "live" : "unknown")),
      live,
      stale,
      updatedAt: snapshot.updatedAt || 0,
      metrics: cloneMetrics(snapshot.metrics),
    };
  });

  const selected = entries.filter((e) => e.live || includeStale).map((e) => e.snapshot);
  const aggregate = aggregateMetricsSnapshots(selected);
  aggregate.liveInstances = entries.filter((e) => e.live).length;
  aggregate.staleInstances = entries.filter((e) => e.stale).length;

  return {
    schema: METRICS_SNAPSHOT_SCHEMA,
    generatedAt: now,
    includeStale,
    self: { sessionId: self.sessionId, name: self.name, metrics: cloneMetrics(self.metrics) },
    aggregate,
    instances,
  };
}

/**
 * Remove metrics.json files for instances that are dead and older than TTL.
 * Inbox files are NOT touched (B1 owns them); the instance dir is removed only
 * when it becomes empty.
 */
export function pruneStaleMetrics(
  instancesDir: string,
  opts: { now?: number; ttlMs?: number } = {},
): string[] {
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? METRICS_STALE_TTL_MS;
  const pruned: string[] = [];
  const snapshots = readMetricsSnapshots(instancesDir);
  const records = readInstanceRecords(instancesDir);
  for (const snap of snapshots) {
    if (isInstanceRecordLive(records.get(snap.sessionId), now)) continue;
    const age = now - (snap.updatedAt || 0);
    if (age <= ttlMs) continue;
    try {
      rmSync(join(instancesDir, snap.sessionId, "metrics.json"), { force: true });
      pruned.push(snap.sessionId);
      try {
        const dir = join(instancesDir, snap.sessionId);
        if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
      } catch  (__orbloopErr) { reportError("observability.metrics-registry", __orbloopErr);  /* keep dir if inbox/etc still there */ }
    } catch  (__orbloopErr) { reportError("observability.metrics-registry", __orbloopErr);  /* best-effort */ }
  }
  return pruned;
}

/** Read raw snapshot file time (for tests/diagnostics). */
export function snapshotFilePath(instancesDir: string, sessionId: string): string {
  return join(instancesDir, sessionId, "metrics.json");
}
