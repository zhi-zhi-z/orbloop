// =============================================================================
// Skill discovery regression: the installer writes
// skills/claude-code/<name>/SKILL.md, so the registry must recognize that
// two-level layout (the adapter used to look only one level down and never
// scanned ~/.ouroboros/skills at all).
// Run: npx tsx --test tests2/skill-discovery.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter } from "../src/skills/adapters/claude-code.js";

test("skills: skills/claude-code/<name>/SKILL.md is discovered", async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-skills-"));
  mkdirSync(join(root, "claude-code", "docx"), { recursive: true });
  writeFileSync(join(root, "claude-code", "docx", "SKILL.md"), "---\nname: docx\ndescription: word docs\n---\n\nbody\n", "utf-8");

  const adapter = new ClaudeCodeAdapter();
  assert.equal(adapter.canHandle(root), true);
  const contracts = await adapter.parse(root);
  assert.equal(contracts.length, 1);
  assert.equal(contracts[0].identity.name, "docx");

  rmSync(root, { recursive: true, force: true });
});
