// =============================================================================
// `orbloop continue <id>` target resolution: full/unique-prefix ids + live-writer
// guard (never let two processes append to one transcript).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContinueTarget, LIVE_WINDOW_MS } from "../src/session/continue-target.js";

function setup(): { home: string; sessions: string; instances: string; now: number } {
  const home = mkdtempSync(join(tmpdir(), "ouro-continue-"));
  const sessions = join(home, "sessions");
  const instances = join(home, "instances");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(instances, { recursive: true });
  for (const id of ["alpha-11111111", "alpha-22222222", "beta-33333333"]) {
    mkdirSync(join(sessions, id), { recursive: true });
    writeFileSync(join(sessions, id, "meta.json"), JSON.stringify({ sessionId: id }), "utf-8");
  }
  return { home, sessions, instances, now: 1_000_000_000 };
}

test("continue target: exact id and unique prefix resolve", () => {
  const s = setup();
  assert.deepEqual(resolveContinueTarget("beta-33333333", s.sessions, s.instances, s.now), { ok: true, id: "beta-33333333" });
  assert.deepEqual(resolveContinueTarget("beta", s.sessions, s.instances, s.now), { ok: true, id: "beta-33333333" });
  rmSync(s.home, { recursive: true, force: true });
});

test("continue target: ambiguous prefix and missing session are rejected", () => {
  const s = setup();
  const amb = resolveContinueTarget("alpha", s.sessions, s.instances, s.now);
  assert.equal(amb.ok, false);
  assert.match(amb.error ?? "", /Ambiguous/);
  assert.equal(amb.id, undefined);

  const missing = resolveContinueTarget("nope", s.sessions, s.instances, s.now);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /Session not found/);

  const empty = resolveContinueTarget("", s.sessions, s.instances, s.now);
  assert.equal(empty.ok, false);
  assert.match(empty.error ?? "", /Usage/);
  rmSync(s.home, { recursive: true, force: true });
});

test("continue target: a live instance blocks continue; exited/stale entries do not", () => {
  const s = setup();
  const file = join(s.instances, "beta-33333333.json");

  writeFileSync(file, JSON.stringify({ sessionId: "beta-33333333", name: "beta", pid: 4242, state: "reasoning", heartbeat: s.now - 5_000 }), "utf-8");
  const live = resolveContinueTarget("beta-33333333", s.sessions, s.instances, s.now);
  assert.equal(live.ok, false);
  assert.equal(live.live?.pid, 4242);
  assert.match(live.error ?? "", /still open/);

  writeFileSync(file, JSON.stringify({ sessionId: "beta-33333333", state: "exited", heartbeat: s.now - 5_000 }), "utf-8");
  assert.equal(resolveContinueTarget("beta-33333333", s.sessions, s.instances, s.now).ok, true, "exited is not a live writer");

  writeFileSync(file, JSON.stringify({ sessionId: "beta-33333333", state: "idle", heartbeat: s.now - LIVE_WINDOW_MS - 1 }), "utf-8");
  assert.equal(resolveContinueTarget("beta-33333333", s.sessions, s.instances, s.now).ok, true, "stale heartbeat is not a live writer");
  rmSync(s.home, { recursive: true, force: true });
});
