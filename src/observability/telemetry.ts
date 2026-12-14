// =============================================================================
// Telemetry — real in-process metrics for the debug dashboard and soak runs.
//
// The debug server used to receive a hand-made placeholder object
// (successRate: 1, p50LatencyMs: 0, triggers: 0), so /api/metrics and /debug
// were decorative. This collector is fed by the loop's actual LLM calls, tool
// executions, compression passes, errors and transcript events.
//
// Bounded by design: latency samples and the audit ring are capped, so a long
// soak cannot grow memory without bound.
// =============================================================================

export interface LlmCallRecord {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  durationMs?: number;
}

export interface ToolCallRecord {
  name: string;
  success: boolean;
  durationMs?: number;
}

export interface TelemetryEvent {
  at: number;
  type: string;
  payload: unknown;
}

export interface TelemetryMetrics {
  startedAt: number;
  uptimeMs: number;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
    /** Backward-compatible field the existing debug dashboard reads. */
    totalCompletion: number;
    cacheHit: number;
    cacheMiss: number;
    cacheHitRate: number;
  };
  llm: { calls: number; p50LatencyMs: number; p95LatencyMs: number };
  tools: {
    calls: number;
    successes: number;
    failures: number;
    successRate: number;
    p50LatencyMs: number;
  };
  compression: { triggers: number; layers: number };
  errors: { count: number; last?: string };
  memory: { heapUsedMB: number; rssMB: number };
  audit: { buffered: number; capacity: number };
}

const LATENCY_SAMPLE_CAP = 1000;

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function pushCapped(arr: number[], value: number, cap = LATENCY_SAMPLE_CAP): void {
  arr.push(value);
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

export class TelemetryCollector {
  private readonly startedAt = Date.now();
  private llmCalls = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;
  private cacheHitTokens = 0;
  private cacheMissTokens = 0;
  private llmLatencies: number[] = [];
  private toolCalls = 0;
  private toolSuccesses = 0;
  private toolLatencies: number[] = [];
  private compressionTriggers = 0;
  private compressionLayers = 0;
  private errorCount = 0;
  private lastError: string | undefined;
  private events: TelemetryEvent[] = [];

  constructor(private readonly maxEvents = 300) {}

  recordLlmCall(r: LlmCallRecord): void {
    this.llmCalls++;
    const prompt = Math.max(0, Number(r.promptTokens) || 0);
    const completion = Math.max(0, Number(r.completionTokens) || 0);
    const total = Math.max(0, Number(r.totalTokens) || prompt + completion);
    this.promptTokens += prompt;
    this.completionTokens += completion;
    this.totalTokens += total;
    this.cacheHitTokens += Math.max(0, Number(r.cacheHitTokens) || 0);
    this.cacheMissTokens += Math.max(0, Number(r.cacheMissTokens) || 0);
    if (Number.isFinite(r.durationMs)) pushCapped(this.llmLatencies, Math.max(0, Number(r.durationMs)));
  }

  recordTool(r: ToolCallRecord): void {
    this.toolCalls++;
    if (r.success) this.toolSuccesses++;
    if (Number.isFinite(r.durationMs)) pushCapped(this.toolLatencies, Math.max(0, Number(r.durationMs)));
  }

  recordCompression(layers: number = 1): void {
    this.compressionTriggers++;
    this.compressionLayers += Math.max(0, Number(layers) || 0);
  }

  recordError(message?: string): void {
    this.errorCount++;
    if (message) this.lastError = String(message).slice(0, 300);
  }

  recordEvent(type: string, payload: unknown): void {
    this.events.push({ at: Date.now(), type, payload });
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
  }

  getAudit(limit: number = 50): TelemetryEvent[] {
    const n = Math.max(0, Math.floor(limit));
    return n === 0 ? [] : this.events.slice(-n);
  }

  /**
   * Recent latency samples (bounded by LATENCY_SAMPLE_CAP) so cross-instance
   * aggregation can recompute true p50/p95 over the union instead of averaging
   * per-instance percentiles (which is statistically wrong).
   */
  getLatencySamples(): { llm: number[]; tools: number[] } {
    return { llm: [...this.llmLatencies], tools: [...this.toolLatencies] };
  }

  reset(): void {
    this.llmCalls = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.totalTokens = 0;
    this.cacheHitTokens = 0;
    this.cacheMissTokens = 0;
    this.llmLatencies = [];
    this.toolCalls = 0;
    this.toolSuccesses = 0;
    this.toolLatencies = [];
    this.compressionTriggers = 0;
    this.compressionLayers = 0;
    this.errorCount = 0;
    this.lastError = undefined;
    this.events = [];
  }

  getMetrics(): TelemetryMetrics {
    const mem = process.memoryUsage();
    const cacheDenom = this.cacheHitTokens + this.cacheMissTokens;
    return {
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      tokens: {
        prompt: this.promptTokens,
        completion: this.completionTokens,
        total: this.totalTokens,
        totalCompletion: this.completionTokens,
        cacheHit: this.cacheHitTokens,
        cacheMiss: this.cacheMissTokens,
        cacheHitRate: cacheDenom > 0 ? Math.round((this.cacheHitTokens / cacheDenom) * 1000) / 1000 : 0,
      },
      llm: {
        calls: this.llmCalls,
        p50LatencyMs: percentile(this.llmLatencies, 50),
        p95LatencyMs: percentile(this.llmLatencies, 95),
      },
      tools: {
        calls: this.toolCalls,
        successes: this.toolSuccesses,
        failures: this.toolCalls - this.toolSuccesses,
        successRate: this.toolCalls > 0 ? Math.round((this.toolSuccesses / this.toolCalls) * 1000) / 1000 : 0,
        p50LatencyMs: percentile(this.toolLatencies, 50),
      },
      compression: { triggers: this.compressionTriggers, layers: this.compressionLayers },
      errors: { count: this.errorCount, ...(this.lastError ? { last: this.lastError } : {}) },
      memory: {
        heapUsedMB: Math.round(mem.heapUsed / 1048576),
        rssMB: Math.round(mem.rss / 1048576),
      },
      audit: { buffered: this.events.length, capacity: this.maxEvents },
    };
  }
}
