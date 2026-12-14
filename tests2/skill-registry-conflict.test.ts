// =============================================================================
// SkillRegistry conflict/priority regression — no network.
//   · project > user > import > builtin, regardless of version;
//   · same priority: v10 > v2, equal versions alias;
//   · discovery through ClaudeCodeAdapter: project copy replaces user copy;
//   · the same skill reached via project scan + explicit import is deduped.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, resolveSkillConflict, SkillRegistry } from "../src/skills/registry.js";
import { EventBus } from "../src/bus/event-bus.js";
import { dataPath } from "../src/data-home.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-skill-registry-"));
process.env.OUROBOROS_DATA_HOME = HOME;

function skillMd(body: string): string {
  return `---\nname: conflict-skill\ndescription: conflict test skill\ntools:\n  - Read\n---\n\n${body}`;
}

test("resolveSkillConflict: source priority wins over version", () => {
  assert.equal(resolveSkillConflict({ source: "project", version: "v1" }, { source: "user", version: "v99" }), "keep-existing");
  assert.equal(resolveSkillConflict({ source: "user", version: "v1" }, { source: "project", version: "v99" }), "replace");
  assert.equal(resolveSkillConflict({ source: "user", version: "v1" }, { source: "import", version: "v99" }), "keep-existing");
  assert.equal(resolveSkillConflict({ source: "import", version: "v1" }, { source: "user", version: "v99" }), "replace");
  assert.equal(resolveSkillConflict({ source: "import", version: "v1" }, { source: "builtin", version: "v99" }), "keep-existing");
  assert.equal(resolveSkillConflict({ source: "builtin", version: "v1" }, { source: "import", version: "v99" }), "replace");
});

test("resolveSkillConflict: same priority compares versions then aliases", () => {
  assert.equal(resolveSkillConflict({ source: "project", version: "v1" }, { source: "project", version: "v10" }), "replace");
  assert.equal(resolveSkillConflict({ source: "project", version: "v10" }, { source: "project", version: "v2" }), "keep-existing");
  assert.equal(resolveSkillConflict({ source: "user", version: "v1.0" }, { source: "user", version: "v1.0.0" }), "alias");
  assert.equal(resolveSkillConflict({ source: "user", version: "v1" }, { source: "user", version: "v1" }), "alias");
});

test("compareVersions: numeric segments and pre-release ordering", () => {
  assert.ok(compareVersions("v10", "v2") > 0);
  assert.ok(compareVersions("1.2.3", "1.10.0") < 0);
  assert.ok(compareVersions("v2.0.0-beta", "v2.0.0") < 0);
  assert.equal(compareVersions("v1.0", "v1.0.0"), 0);
});

test("discover: project skill replaces user skill; duplicate project+import is deduped", async () => {
  const project = mkdtempSync(join(tmpdir(), "ouro-skill-proj-"));
  const userDir = join(dataPath("skills"), "conflict-skill");
  const projectSkills = join(project, ".ouroboros", "skills", "conflict-skill");
  mkdirSync(userDir, { recursive: true });
  mkdirSync(projectSkills, { recursive: true });
  writeFileSync(join(userDir, "SKILL.md"), skillMd("USER BODY"), "utf-8");
  writeFileSync(join(projectSkills, "SKILL.md"), skillMd("PROJECT BODY"), "utf-8");

  const config = {
    mcpServers: [],
    skillImports: [{ adapter: "claude-code", path: join(project, ".ouroboros", "skills") }],
  } as any;
  const registry = new SkillRegistry(new EventBus("test-session"), "test-session");
  await registry.discover(config, project);
  try {
    const matches = registry.getAllManifests().filter((m) => m.contract.identity.name === "conflict-skill");
    assert.equal(matches.length, 1, "project scan + explicit import of the same skill must not alias");
    assert.equal(matches[0].source, "project");
    assert.match(matches[0].contract.systemPrompt, /PROJECT BODY/);
    assert.doesNotMatch(matches[0].contract.systemPrompt, /USER BODY/);
  } finally {
    registry.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(HOME, { recursive: true, force: true });
  }
});
