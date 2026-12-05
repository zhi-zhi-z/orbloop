import assert from "node:assert/strict";
import { test } from "./harness.js";
import { compareVersions } from "../src/skills/registry.js";

test("v10 beats v2 (numeric, not lexicographic)", () => {
  assert.equal(compareVersions("v10", "v2"), 1);
  assert.equal(compareVersions("v2", "v10"), -1);
});

test("v1.10.0 beats v1.2.3", () => {
  assert.equal(compareVersions("v1.10.0", "v1.2.3"), 1);
  assert.equal(compareVersions("v1.2.3", "v1.10.0"), -1);
});

test("equal versions with and without the v prefix", () => {
  assert.equal(compareVersions("v1.0", "1.0.0"), 0);
  assert.equal(compareVersions("", ""), 0);
});

test("v1.0.0-beta sorts below v1.0.0", () => {
  assert.equal(compareVersions("v1.0.0-beta", "v1.0.0"), -1);
});
