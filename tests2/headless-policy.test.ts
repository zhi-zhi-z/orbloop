// Isolated policy-state tests: runtime narrowing vs the one-way read-only base.
// Kept in a separate test process because the base latch is intentionally
// process-wide and cannot be reset.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  setHeadlessToolAllowlist, clearHeadlessToolAllowlist, getHeadlessToolAllowlist,
  isHeadlessToolAllowed, isReadOnlyToolsetLocked, lockHeadlessToolset, enableReadOnlyToolset,
} from "../src/security/headless-policy.js";
import { runTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";

test("runtime narrowing works without a base and cannot be confused with unrestricted state", () => {
  clearHeadlessToolAllowlist();
  assert.equal(isReadOnlyToolsetLocked(), false);
  assert.equal(getHeadlessToolAllowlist(), null);
  assert.equal(isHeadlessToolAllowed("orbloop:bash"), true, "no base/no narrowing = normal runtime");
  setHeadlessToolAllowlist(["orbloop:read"]);
  assert.deepEqual(getHeadlessToolAllowlist(), ["orbloop:read"]);
  assert.equal(isHeadlessToolAllowed("orbloop:read"), true);
  assert.equal(isHeadlessToolAllowed("orbloop:bash"), false);
  setHeadlessToolAllowlist(null);
  assert.equal(getHeadlessToolAllowlist(), null);
  assert.equal(isHeadlessToolAllowed("orbloop:bash"), true);
});

test("late env intersects an existing custom base; set/clear/enable can never widen it", () => {
  const oldEnv = process.env.ORBLOOP_READ_ONLY;
  try {
    lockHeadlessToolset(["orbloop:read", "orbloop:bash"]);
    assert.equal(isHeadlessToolAllowed("orbloop:bash"), true, "explicit custom base before env");
    process.env.ORBLOOP_READ_ONLY = "1";
    assert.equal(isReadOnlyToolsetLocked(), true, "late env must be observed");
    assert.equal(isHeadlessToolAllowed("orbloop:bash"), false, "env base intersects a wider custom base");
    assert.equal(isHeadlessToolAllowed("orbloop:read"), true);
    assert.deepEqual(getHeadlessToolAllowlist(), ["orbloop:read"]);
    setHeadlessToolAllowlist(["orbloop:read", "orbloop:bash"]);
    assert.equal(isHeadlessToolAllowed("orbloop:bash"), false, "set narrows only");
    enableReadOnlyToolset(); // idempotent, one-way
    clearHeadlessToolAllowlist();
    assert.equal(isHeadlessToolAllowed("orbloop:read"), true, "clear only removes runtime narrowing");
    assert.equal(isHeadlessToolAllowed("orbloop:bash"), false, "base remains locked");
  } finally {
    if (oldEnv === undefined) delete process.env.ORBLOOP_READ_ONLY; else process.env.ORBLOOP_READ_ONLY = oldEnv;
  }
});

test("env set before module import locks at initialization", async () => {
  const r = await runTsx(["tests2/helpers/read-only-env-preload-probe.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, ORBLOOP_READ_ONLY: "1" },
    timeoutMs: 60_000,
  });
  assert.equal(r.code, 0, `probe failed: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), { locked: true, read: true, bash: false, count: 11 });
});
