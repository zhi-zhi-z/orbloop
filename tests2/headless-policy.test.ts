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
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), true, "no base/no narrowing = normal runtime");
  setHeadlessToolAllowlist(["ouroboros:read"]);
  assert.deepEqual(getHeadlessToolAllowlist(), ["ouroboros:read"]);
  assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false);
  setHeadlessToolAllowlist(null);
  assert.equal(getHeadlessToolAllowlist(), null);
  assert.equal(isHeadlessToolAllowed("ouroboros:bash"), true);
});

test("late env intersects an existing custom base; set/clear/enable can never widen it", () => {
  const oldEnv = process.env.OUROBOROS_READ_ONLY;
  try {
    lockHeadlessToolset(["ouroboros:read", "ouroboros:bash"]);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), true, "explicit custom base before env");
    process.env.OUROBOROS_READ_ONLY = "1";
    assert.equal(isReadOnlyToolsetLocked(), true, "late env must be observed");
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "env base intersects a wider custom base");
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true);
    assert.deepEqual(getHeadlessToolAllowlist(), ["ouroboros:read"]);
    setHeadlessToolAllowlist(["ouroboros:read", "ouroboros:bash"]);
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "set narrows only");
    enableReadOnlyToolset(); // idempotent, one-way
    clearHeadlessToolAllowlist();
    assert.equal(isHeadlessToolAllowed("ouroboros:read"), true, "clear only removes runtime narrowing");
    assert.equal(isHeadlessToolAllowed("ouroboros:bash"), false, "base remains locked");
  } finally {
    if (oldEnv === undefined) delete process.env.OUROBOROS_READ_ONLY; else process.env.OUROBOROS_READ_ONLY = oldEnv;
  }
});

test("env set before module import locks at initialization", async () => {
  const r = await runTsx(["tests2/helpers/read-only-env-preload-probe.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, OUROBOROS_READ_ONLY: "1" },
    timeoutMs: 60_000,
  });
  assert.equal(r.code, 0, `probe failed: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), { locked: true, read: true, bash: false, count: 11 });
});
