// =============================================================================
// Truthfulness guard: names advertised in code/README must exist in the registry.
// (2026-12-19: `ouroboros:cat` was listed in README, Responder allowlist and
// autonomous-tool lists but had no implementation.)
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ALLOWLIST } from "../src/coordination/responder.js";
import { builtinTools } from "../src/tools/builtin-tools.js";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";

test("Responder allowlist only references registered ouroboros tools", () => {
  const registered = new Set(builtinTools.map((t: any) => String(t.fqn)));
  const missing = [...DEFAULT_ALLOWLIST].filter((fqn) => fqn.startsWith("ouroboros:") && !registered.has(fqn));
  assert.deepEqual(missing, [], `stale allowlist entries: ${missing.join(", ")}`);
});

test("README built-in tool table only references registered ouroboros tools", () => {
  const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf-8");
  const listed = new Set<string>();
  for (const line of readme.split(/\r?\n/)) {
    const m = /^\|\s*`(ouroboros:[a-z0-9_]+)`\s*\|/.exec(line);
    if (m) listed.add(m[1]);
  }
  assert.ok(listed.size >= 20, `expected to parse README tool table, got ${listed.size}`);
  const registered = new Set(builtinTools.map((t: any) => String(t.fqn)));
  const missing = [...listed].filter((fqn) => !registered.has(fqn));
  assert.deepEqual(missing, [], `README lists tools that are not registered: ${missing.join(", ")}`);
});
