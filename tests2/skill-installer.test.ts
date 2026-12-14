// =============================================================================
// SkillInstaller regression — no network:
//   · failed download writes NO stub and removes the empty dir;
//   · API failure falls back to raw SKILL.md;
//   · an empty dir from a previous failed install is cleaned and retried;
//   · loadReport surfaces installed-but-invalid directories;
//   · loadFullContent returns the complete body (no 12k cut).
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillInstaller, type SkillFetcher } from "../src/cli/skill-installer.js";

const VALID = "---\nname: demo-skill\ndescription: Demo skill for tests\n---\n\n" + "Use this deterministic body. ".repeat(20);
const LONG = "---\nname: long-skill\ndescription: Long skill\n---\n\n" + "L".repeat(25_000);

function tempProject(): { project: string; installed: string } {
  const project = mkdtempSync(join(tmpdir(), "ouro-skill-install-"));
  const installed = join(project, "installed");
  mkdirSync(installed, { recursive: true });
  return { project, installed };
}

function fetchScript(handler: (url: string, opts?: { accept?: string }) => string | null): { fetcher: SkillFetcher; urls: string[] } {
  const urls: string[] = [];
  const fetcher: SkillFetcher = (url, opts) => {
    urls.push(url);
    return handler(url, opts);
  };
  return { fetcher, urls };
}

test("installer: failed download writes no stub and leaves no skill dir", () => {
  const prev = process.cwd();
  const { project, installed } = tempProject();
  process.chdir(project);
  const { fetcher } = fetchScript(() => null);
  const inst = new SkillInstaller(installed, fetcher);
  assert.equal(inst.installFromGitHub("broken-skill"), null);
  assert.equal(existsSync(join(installed, "broken-skill")), false, "no empty stub dir after failure");
  process.chdir(prev);
  rmSync(project, { recursive: true, force: true });
});

test("installer: HTML/404/JSON responses are rejected as unusable", () => {
  const prev = process.cwd();
  const { project, installed } = tempProject();
  process.chdir(project);
  const { fetcher } = fetchScript((url) =>
    url.includes("api.github.com") ? "{}" : url.endsWith("SKILL.md") ? "404: Not Found" : "<!DOCTYPE html><html></html>",
  );
  const inst = new SkillInstaller(installed, fetcher);
  assert.equal(inst.installFromGitHub("bad-skill"), null);
  assert.equal(existsSync(join(installed, "bad-skill")), false);
  process.chdir(prev);
  rmSync(project, { recursive: true, force: true });
});

test("installer: API failure falls back to raw SKILL.md; empty dir is cleaned on retry", () => {
  const prev = process.cwd();
  const { project, installed } = tempProject();
  const dir = join(installed, "demo-skill");
  mkdirSync(dir, { recursive: true }); // simulate a previous failed install
  const { fetcher, urls } = fetchScript((url) => {
    if (url.includes("api.github.com")) return null;
    return url.endsWith("/SKILL.md") ? VALID : null;
  });
  process.chdir(project);
  const inst = new SkillInstaller(installed, fetcher);

  const meta = inst.installFromGitHub("demo-skill");
  assert.ok(meta, "retry must succeed");
  assert.equal(meta?.name, "demo-skill");
  assert.equal(readFileSync(join(dir, "SKILL.md"), "utf-8"), VALID);
  assert.ok(urls.some((u) => u.includes("api.github.com")));
  assert.ok(urls.some((u) => u.includes("raw.githubusercontent.com")));
  process.chdir(prev);
  rmSync(project, { recursive: true, force: true });
});

test("installer: loadFullContent returns the complete body and loadReport flags invalid dirs", () => {
  const prev = process.cwd();
  const { project, installed } = tempProject();
  process.chdir(project);
  const { fetcher } = fetchScript((url) => (url.includes("api.github.com") ? LONG : null));
  const inst = new SkillInstaller(installed, fetcher);

  assert.ok(inst.installFromGitHub("long-skill"));
  assert.equal(inst.loadFullContent("long-skill")?.length, LONG.length, "installer must not cut at 12k");
  mkdirSync(join(installed, "empty-skill"), { recursive: true });

  const report = inst.loadReport();
  assert.ok(report.installed.some((s) => s.name === "long-skill"));
  assert.equal(report.installed.some((s) => s.name === "empty-skill"), false);
  assert.ok(report.invalid.some((b) => b.name === "empty-skill"));
  assert.equal(inst.listInstalled().some((s) => s.name === "empty-skill"), false, "listInstalled stays valid-only");
  process.chdir(prev);
  rmSync(project, { recursive: true, force: true });
});

test("installer: already-installed skill returns existing meta without fetching", () => {
  const prev = process.cwd();
  const { project, installed } = tempProject();
  mkdirSync(join(installed, "existing-skill"), { recursive: true });
  writeFileSync(join(installed, "existing-skill", "SKILL.md"), VALID, "utf-8");
  process.chdir(project);
  let calls = 0;
  const inst = new SkillInstaller(installed, () => { calls++; return null; });
  const meta = inst.installFromGitHub("existing-skill");
  assert.equal(meta?.name, "demo-skill");
  assert.equal(calls, 0);
  process.chdir(prev);
  rmSync(project, { recursive: true, force: true });
});
