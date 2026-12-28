// =============================================================================
// Prompt ↔ tool contract checks (v1.25.12).
//
// The prompt may name tools only from the visible surface of that mode, and the
// trust/privacy rules shared with workers and recipe extraction must stay in
// sync. Tool descriptions also carry model-facing instructions; stale examples
// (old skill catalog, "never retry" contradicting the prompt, colon-style cross
// references) are checked here.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareTurnPrompt, TRUST_DATA_RULE } from "../src/runtime/prompt.js";
import { builtinTools } from "../src/tools/builtin-tools.js";
import { AUTONOMOUS_TOOL_FQNS, AUTONOMOUS_TOOL_NAMES } from "../src/runtime/autonomy.js";
import { READ_ONLY_TOOL_FQNS } from "../src/security/headless-policy.js";
import { SESSION_SUMMARY_SYSTEM } from "../src/recipes/session-learn.js";

const NOW = new Date(2026, 11, 19, 12, 34, 56);

function baseInput(overrides: Record<string, any> = {}): any {
  return {
    input: "hello",
    isAutonomous: false,
    sessionId: "contract-sess",
    instanceName: "Agent One",
    envRole: "",
    persistentRole: "",
    config: {},
    activeGoal: "",
    activeGoalSession: "",
    goalRow: null,
    todoList: [],
    conversationHistory: [],
    askEnabled: false,
    memoryStorage: { query: () => [] },
    skillInstaller: null,
    subtaskRegistry: null,
    inbox: null,
    blackboard: null,
    myGroupContext: null,
    groups: { getGroup: () => null, groupPurpose: () => "" },
    groupPolicy: { allowViewOthers: true, allowMessageOthers: true },
    autonomousToolNames: AUTONOMOUS_TOOL_NAMES,
    dynamicBudgetChars: 6000,
    recipeDefs: [],
    wasResumed: false,
    readOnly: false,
    emitEngine: () => {},
    now: NOW,
    ...overrides,
  };
}

const namesIn = (text: string): string[] => [...new Set(text.match(/orbloop_[a-z_]+/g) ?? [])];
const fqnOf = (name: string): string => name.replace("orbloop_", "orbloop:");
const allowedNames = (fqns: Iterable<string>): Set<string> =>
  new Set([...fqns].filter((fqn) => fqn.startsWith("orbloop:")).map((fqn) => fqn.replace(":", "_")));

test("normal prompt names only builtin tools; autonomous/read-only stay inside their actual toolsets", () => {
  const builtin = new Set(builtinTools.map((tool) => tool.fqn));

  const normal = prepareTurnPrompt(baseInput({ askEnabled: true }));
  const normalRefs = namesIn(normal.systemPrompt);
  assert.ok(normalRefs.length >= 10, `expected a populated tool guidance prompt, got ${normalRefs.join(", ")}`);
  for (const name of normalRefs) assert.ok(builtin.has(fqnOf(name)), `normal prompt names unknown tool ${name}`);

  const auto = prepareTurnPrompt(baseInput({ isAutonomous: true }));
  const autoRefs = namesIn(auto.systemPrompt);
  const autoAllowed = allowedNames(AUTONOMOUS_TOOL_FQNS);
  for (const name of autoRefs) assert.ok(autoAllowed.has(name), `autonomous prompt names forbidden tool ${name}`);
  for (const name of ["orbloop_read", "orbloop_git", "orbloop_websearch", "orbloop_notify", "orbloop_ask_user"]) {
    assert.ok(autoRefs.includes(name), `autonomous prompt should mention allowed tool ${name}`);
  }

  const readOnly = prepareTurnPrompt(baseInput({ readOnly: true, askEnabled: true }));
  const roRefs = namesIn(readOnly.systemPrompt);
  const roAllowed = allowedNames(READ_ONLY_TOOL_FQNS);
  for (const name of roRefs) assert.ok(roAllowed.has(name), `read-only prompt names forbidden tool ${name}`);
  assert.ok(roRefs.includes("orbloop_load_skill"), "load_skill is allowed in read-only sessions");
});

test("trust and privacy rules are shared, not forked", () => {
  const normal = prepareTurnPrompt(baseInput({ askEnabled: true }));
  assert.ok(normal.systemPrompt.includes(TRUST_DATA_RULE), "main prompt uses the shared trust rule");
  assert.match(SESSION_SUMMARY_SYSTEM, /Never copy API keys, tokens, passwords, or other secrets/);
  assert.ok(SESSION_SUMMARY_SYSTEM.includes("orbloop_search"), "recipe examples use schema names");
  assert.equal(SESSION_SUMMARY_SYSTEM.includes("orbloop:search"), false);
});

test("tool descriptions no longer carry stale catalog, retry or colon cross-reference instructions", () => {
  const byFqn = new Map(builtinTools.map((tool) => [tool.fqn, tool]));
  const desc = (fqn: string): string => String(byFqn.get(fqn)?.description ?? "");
  const param = (fqn: string, name: string): string =>
    String(byFqn.get(fqn)?.parameters.find((p: { name: string; description?: string }) => p.name === name)?.description ?? "");

  assert.match(desc("orbloop:webfetch"), /retry once/);
  assert.equal(/never retry the same URL twice/i.test(desc("orbloop:webfetch")), false);
  assert.match(desc("orbloop:plan_tasks"), /3\+ steps/);
  assert.match(desc("orbloop:run_recipe"), /listed recipe/);
  assert.match(param("orbloop:load_skill", "skill_name"), /Available Skills/);
  assert.equal(param("orbloop:load_skill", "skill_name").includes("docx"), false);
  assert.match(desc("orbloop:ask_user"), /orbloop_ask/);

  for (const tool of builtinTools) {
    const blob = JSON.stringify({ description: tool.description, parameters: tool.parameters });
    const refs = [...new Set([...blob.matchAll(/orbloop:[a-z_]+/g)].map((m) => m[0]).filter((fqn) => fqn !== tool.fqn))];
    assert.deepEqual(refs, [], `${tool.fqn} description still references colon-form tool names: ${refs.join(", ")}`);
  }
});
