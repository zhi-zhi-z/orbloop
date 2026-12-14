// =============================================================================
// Wiring check: repl publishes telemetry to instances/<sessionId>/metrics.json
// (the file the aggregate /api/metrics view reads).
// =============================================================================

process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ouro-metrics-wire-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
assert.ok(seam, "test seam must be exposed when OUROBOROS_TEST=1");

test("repl writeMetricsNow publishes a valid, small snapshot for this session", () => {
  seam.setSessionId("metrics-wire-session");
  seam.writeMetricsNow();
  const file = join(HOME, "instances", "metrics-wire-session", "metrics.json");
  const raw = readFileSync(file, "utf-8");
  const snap = JSON.parse(raw);
  assert.equal(snap.schema, 1);
  assert.equal(snap.sessionId, "metrics-wire-session");
  assert.equal(typeof snap.updatedAt, "number");
  assert.equal(snap.metrics.tokens.total, 0);
  assert.ok(Array.isArray(snap.latency.llm));
  assert.equal(snap.metrics.audit.buffered, 0, "only audit counters are persisted, never the audit ring payloads");
  assert.ok(!raw.includes("SECRET"), "no event/prompt payloads in the snapshot");
});
