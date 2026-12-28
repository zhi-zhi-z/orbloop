// =============================================================================
// Instance identity defaults.
//
// Session ids are `YYYYMMDD-HHmmss-xxxx` (src/session/lifecycle.ts), so the old
// `sessionId.slice(0, 8)` default name was always today's DATE: a fresh single
// instance introduced itself as "20261228" in the ROLE prompt, and the metrics
// view / /instances listed the session under a bare date. The default is now a
// fixed readable name; ORBLOOP_INSTANCE_NAME → coordination.name still win.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INSTANCE_NAME, resolveInstanceName } from "../src/instance-name.js";
import { createSessionControl } from "../src/session/control.js";
import { dataPath } from "../src/data-home.js";
import { snapshotFilePath } from "../src/observability/metrics-registry.js";
import { TelemetryCollector } from "../src/observability/telemetry.js";

type ControlDeps = Parameters<typeof createSessionControl>[0];

const SESSION_ID = "20261228-101010-abcd";

function controlFor(instanceName: string): ReturnType<typeof createSessionControl> {
  const telemetry = new TelemetryCollector();
  const state = {
    sessionId: SESSION_ID,
    instanceName,
    services: { blackboard: null },
  } as unknown as ControlDeps["state"];
  return createSessionControl({
    state,
    telemetry: { getMetrics: () => telemetry.getMetrics(), getLatencySamples: () => telemetry.getLatencySamples() },
    logEvent: () => {},
    write: () => {},
    saveSessionState: () => {},
    syncSubtasks: () => {},
    syncGroupContext: () => {},
    stampOwnerMeta: () => {},
  });
}

test("instance name: env → coordination.name → a fixed readable default (never the session date)", () => {
  assert.equal(resolveInstanceName("cli-agent", "coord-agent"), "cli-agent", "env wins");
  assert.equal(resolveInstanceName(undefined, "coord-agent"), "coord-agent", "config wins over the default");
  assert.equal(resolveInstanceName("", ""), DEFAULT_INSTANCE_NAME);
  assert.equal(resolveInstanceName(undefined, undefined), DEFAULT_INSTANCE_NAME);

  assert.notEqual(resolveInstanceName(undefined, undefined), SESSION_ID.slice(0, 8), "the old default WAS the date");
  assert.doesNotMatch(resolveInstanceName(undefined, undefined), /^\d{8}$/, "a bare date is not a name");
});

test("metrics snapshot falls back to the fixed default name, never the session date", () => {
  const home = mkdtempSync(join(tmpdir(), "ouro-instance-name-"));
  const oldHome = process.env.ORBLOOP_DATA_HOME;
  process.env.ORBLOOP_DATA_HOME = home;
  try {
    controlFor("").writeCurrentMetrics("idle");
    const unnamed = JSON.parse(readFileSync(snapshotFilePath(dataPath("instances"), SESSION_ID), "utf-8"));
    assert.equal(unnamed.name, DEFAULT_INSTANCE_NAME);
    assert.notEqual(unnamed.name, SESSION_ID.slice(0, 8));

    controlFor("Tester").writeCurrentMetrics("idle");
    const named = JSON.parse(readFileSync(snapshotFilePath(dataPath("instances"), SESSION_ID), "utf-8"));
    assert.equal(named.name, "Tester", "an explicit instance name is published unchanged");
  } finally {
    if (oldHome === undefined) delete process.env.ORBLOOP_DATA_HOME; else process.env.ORBLOOP_DATA_HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});
