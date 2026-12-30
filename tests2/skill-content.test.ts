// =============================================================================
// load_skill paging + output cap regression.
// Old behavior: handler cut at 12k, then sanitizeToolOutput cut again at 8k, so
// long SKILL.md content silently lost its middle. Now chunks are 20k, exposed
// through the seam, and the load_skill tool layer allows up to 30k.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillInstaller } from "../src/cli/skill-installer.js";
import { sliceSkillContent, SKILL_CHUNK_CHARS } from "../src/skills/skill-content.js";

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

test("sliceSkillContent: short content is whole; long content pages with nextOffset", () => {
  const short = "small skill";
  const s = sliceSkillContent(short, 0, 100);
  assert.equal(s.text, short);
  assert.equal(s.nextOffset, undefined);

  const long = "A".repeat(SKILL_CHUNK_CHARS * 2 + 300);
  const p1 = sliceSkillContent(long, 0);
  assert.equal(p1.nextOffset, SKILL_CHUNK_CHARS);
  assert.ok(p1.text.includes(`next offset: ${SKILL_CHUNK_CHARS}`));

  const p2 = sliceSkillContent(long, p1.nextOffset!);
  assert.equal(p2.nextOffset, SKILL_CHUNK_CHARS * 2);
  const p3 = sliceSkillContent(long, p2.nextOffset!);
  assert.equal(p3.nextOffset, undefined);
  assert.equal(p1.total, long.length);
});

test("load_skill returns full short skills; long skills page and survive the tool cap", () => {
  const prev = process.cwd();
  const project = mkdtempSync(join(tmpdir(), "ouro-skill-content-"));
  process.chdir(project);
  try {
    const installed = join(project, "installed");
    mkdirSync(join(installed, "long-skill"), { recursive: true });
    const body = "SKILL_BODY_" + "Z".repeat(25_000);
    writeFileSync(join(installed, "long-skill", "SKILL.md"), body, "utf-8");
    const installer = new SkillInstaller(installed);

    const first = seam.loadSkill({ skill_name: "long-skill" }, installer);
    assert.equal(first.success, true);
    assert.ok(first.output.length > 8_000, "first chunk must exceed the old 8k cap");
    assert.ok(first.output.includes("SKILL_BODY_"));
    const m = /offset=(\d+)/.exec(first.output);
    assert.ok(m, "first chunk must advertise the next offset");
    const next = Number(m[1]);

    const second = seam.loadSkill({ skill_name: "long-skill", offset: next }, installer);
    assert.equal(second.success, true);
    assert.ok(second.output.includes("Z".repeat(1000)), "second chunk must contain the tail");
    assert.ok(!second.output.includes("next offset"), "last chunk should not advertise another offset");

    // The load_skill-specific cap keeps the 20k chunk intact; other tools take
    // the ordinary per-result token budget (~2,333 chars, see tools/output.ts).
    const kept = seam.sanitizeToolOutput(first.output, "orbloop:load_skill");
    assert.ok(kept.length > 8_000 && kept.length <= 30_000);
    assert.ok(!kept.includes("output truncated"), "a 20k page must not be truncated by the tool layer");
    const cut = seam.sanitizeToolOutput("X".repeat(20_000), "orbloop:read");
    assert.ok(cut.length <= 2_800, `ordinary tools take the token budget, got ${cut.length}`);
    assert.match(cut, /output truncated: kept \d+ of 20000 chars/);
  } finally {
    process.chdir(prev);
  }
});

test("load_skill rejects unknown skills", () => {
  const prev = process.cwd();
  const project = mkdtempSync(join(tmpdir(), "ouro-skill-missing-"));
  process.chdir(project);
  try {
    const installer = new SkillInstaller(join(project, "installed"));
    const r = seam.loadSkill({ skill_name: "not-installed" }, installer);
    assert.equal(r.success, false);
    assert.match(r.error ?? "", /not installed/);
  } finally {
    process.chdir(prev);
  }
});
