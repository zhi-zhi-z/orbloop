// Direct tests for the session-grant scope model (issue #59): which tools a
// session-wide grant is allowed to cover, and the words the prompt/audit use.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_ALL_EXCLUDED_TOOL_KEYS,
  SESSION_ALL_INCLUDED_EXAMPLE_KEYS,
  allToolsGrantScope,
  excludedToolKeysText,
  includedToolKeysText,
  isSessionAllExcluded,
  shortToolName,
  toolFqn,
  toolGrantScope,
  toolNameSegments,
  wildcardGrantCovers,
} from "../src/security/grant-scope.js";

test("the carve-out set is exactly write/edit/rm/bash and it is what the text lists", () => {
  assert.deepEqual([...SESSION_ALL_EXCLUDED_TOOL_KEYS], ["write", "edit", "rm", "bash"]);
  assert.equal(excludedToolKeysText(), "write / edit / rm / bash");
  assert.equal(excludedToolKeysText(", "), "write, edit, rm, bash");
  // The grant is NOT read-only: curl/docker/db/groups are covered, and the prompt
  // has to say so instead of reading like "all read-only tools".
  assert.deepEqual([...SESSION_ALL_INCLUDED_EXAMPLE_KEYS], ["curl", "docker", "db", "groups"]);
  assert.equal(includedToolKeysText(), "curl / docker / db / groups");
  assert.equal(includedToolKeysText("、"), "curl、docker、db、groups");
});

test("tool names normalize across orbloop_/orbloop:/adapter prefixes", () => {
  assert.deepEqual(toolNameSegments("orbloop_bash"), ["orbloop", "bash"]);
  assert.deepEqual(toolNameSegments("orbloop:bash"), ["orbloop", "bash"]);
  assert.deepEqual(toolNameSegments("claude-code_edit"), ["claude", "code", "edit"]);
  assert.deepEqual(toolNameSegments("  "), []);
  assert.deepEqual(toolNameSegments(undefined as any), []);
});

test("session-wide grants never cover write/edit/rm/bash, in any spelling", () => {
  for (const name of ["orbloop_write", "orbloop:write", "orbloop_edit", "orbloop_rm", "orbloop:bash", "claude-code_edit"]) {
    assert.equal(isSessionAllExcluded(name), true, `${name} must stay out of an all-tools grant`);
    assert.equal(wildcardGrantCovers(name), false);
  }
  for (const name of ["orbloop:curl", "orbloop_webfetch", "orbloop:read", "orbloop_write_outside_workspace"]) {
    // "write_outside_workspace" is a write gate: matching on any segment keeps it
    // behind its own prompt instead of riding a wildcard.
    assert.equal(isSessionAllExcluded(name), name.includes("write"), `${name} classification`);
  }
  assert.equal(wildcardGrantCovers("", []), true);
});

test("wildcard coverage honours an explicit exclusion list (bypass passes [])", () => {
  assert.equal(wildcardGrantCovers("orbloop:bash"), false, "default list protects bash");
  assert.equal(wildcardGrantCovers("orbloop:bash", SESSION_ALL_EXCLUDED_TOOL_KEYS), false);
  assert.equal(wildcardGrantCovers("orbloop:bash", []), true, "an explicit empty list really means all tools");
  assert.equal(wildcardGrantCovers("orbloop:bash", ["rm"]), true, "a custom list only protects what it names");
});

test("grant descriptors record the trigger and the granted scope", () => {
  assert.deepEqual(toolGrantScope("orbloop_curl"), {
    triggerTool: "orbloop_curl", grantedScope: "tool", grantedTools: ["orbloop:curl"],
  });
  assert.deepEqual(allToolsGrantScope("orbloop_curl"), {
    triggerTool: "orbloop_curl", grantedScope: "all", excludedTools: ["write", "edit", "rm", "bash"],
  });
  assert.deepEqual(allToolsGrantScope("orbloop_bash", []), {
    triggerTool: "orbloop_bash", grantedScope: "all", excludedTools: [],
  });
  // The descriptor's tools must be a copy, so a caller can't widen a persisted grant.
  const g = allToolsGrantScope("orbloop_curl");
  g.excludedTools!.length = 0;
  assert.deepEqual([...SESSION_ALL_EXCLUDED_TOOL_KEYS], ["write", "edit", "rm", "bash"]);
});

test("fqn/short names used by the token and the prompt agree", () => {
  assert.equal(toolFqn("orbloop_bash"), "orbloop:bash");
  assert.equal(toolFqn("orbloop:bash"), "orbloop:bash");
  assert.equal(toolFqn(undefined as any), "", "no name never becomes a token scope");
  assert.equal(shortToolName("orbloop_write_outside_workspace"), "write outside workspace");
  assert.equal(shortToolName("orbloop_curl"), "curl");
  assert.equal(shortToolName(undefined as any), "");
  assert.equal(isSessionAllExcluded(""), false, "an empty name is not a carve-out");
});
