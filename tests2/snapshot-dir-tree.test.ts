// Lossless snapshot optimization: hoisted canonical root + lexical per-file
// checks must preserve workspace filtering, symlink/junction exclusion, skip
// dirs, allowed-write roots and diff semantics.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { snapshotDirTree, snapshotDirTreeAsync, diffDirTree, diffPostScan } from "../src/session/file-index.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig } from "../src/security/paths.js";

test("snapshotDirTree: workspace filter, skip dirs, allowed root, symlink/junction exclusion, diff", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-snap-"));
  const ws = join(base, "ws"); const allowed = join(base, "allowed"); const outside = join(base, "outside");
  for (const d of [ws, join(ws, "src"), join(ws, "node_modules"), allowed, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ws, "a.txt"), "one", "utf-8");
  writeFileSync(join(ws, "src", "b.txt"), "bee", "utf-8");
  writeFileSync(join(ws, "node_modules", "skip.txt"), "skip", "utf-8");
  writeFileSync(join(allowed, "c.txt"), "see", "utf-8");
  writeFileSync(join(outside, "out.txt"), "outside", "utf-8");
  // Best-effort links: on Windows without privilege creation may fail; the
  // workspace-boundary assertions still run for the plain files.
  try { symlinkSync(outside, join(ws, "link-out"), process.platform === "win32" ? "junction" : "dir"); } catch {}
  try { symlinkSync(join(outside, "out.txt"), join(ws, "link.txt"), "file"); } catch {}

  _resetSecurityPathsConfigForTest();
  setSecurityPathsConfig({ workspaceRoot: ws, allowedWritePaths: [allowed] });
  try {
    const snap = [...snapshotDirTree(ws).values()].map((v) => v.abs).sort();
    assert.deepEqual(snap, [resolve(ws, "a.txt"), resolve(ws, "src", "b.txt")], "only workspace files (no skipped/node_modules/links/outside)");
    assert.deepEqual([...snapshotDirTree(allowed).values()].map((v) => v.abs), [resolve(allowed, "c.txt")], "explicit allowed write root included");
    assert.deepEqual([...snapshotDirTree(outside).values()], [], "unallowed outside root yields empty snapshot");
    const asyncWs = await snapshotDirTreeAsync(ws);
    assert.deepEqual([...asyncWs.values()].map((v) => v.abs).sort(), snap, "async snapshot must match sync snapshot");

    const before = snapshotDirTree(ws);
    writeFileSync(join(ws, "a.txt"), "one-more-bytes", "utf-8");
    const future = new Date(Date.now() + 5000);
    utimesSync(join(ws, "a.txt"), future, future);
    writeFileSync(join(ws, "new.txt"), "new", "utf-8");
    const diff = diffDirTree(before, snapshotDirTree(ws));
    const byBase = Object.fromEntries(diff.map((d) => [d.abs.split(/[\\/]/).pop(), d.op]));
    assert.equal(byBase["a.txt"], "edit");
    assert.equal(byBase["new.txt"], "write");
    assert.ok(!("b.txt" in byBase), "unchanged file not reported");
    assert.ok(!("skip.txt" in byBase));
    assert.ok(!("out.txt" in byBase));

    // Deletions are visible only in a before/after diff (mtime post-scan can't).
    const beforeDelete = snapshotDirTree(ws);
    rmSync(join(ws, "src", "b.txt"));
    const delDiff = diffDirTree(beforeDelete, snapshotDirTree(ws));
    const deleted = delDiff.find((d) => d.abs.endsWith("b.txt"));
    assert.ok(deleted, "removed file must be reported by diffDirTree");
    assert.equal(deleted!.op, "delete");
    assert.equal(delDiff.filter((d) => d.op === "delete").length, 1);
  } finally {
    _resetSecurityPathsConfigForTest();
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("diffPostScan: single post-scan reports new/changed files since start, ignores untouched old files", async () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-post-"));
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  _resetSecurityPathsConfigForTest();
  setSecurityPathsConfig({ workspaceRoot: ws });
  try {
    const old = new Date(Date.now() - 60_000);
    writeFileSync(join(ws, "keep.txt"), "keep", "utf-8"); utimesSync(join(ws, "keep.txt"), old, old);
    writeFileSync(join(ws, "worked.txt"), "before", "utf-8"); utimesSync(join(ws, "worked.txt"), old, old);
    await new Promise((r) => setTimeout(r, 20)); // ensure created-before-command < startedAt
    const startedAt = Date.now();
    writeFileSync(join(ws, "worked.txt"), "after-change", "utf-8");
    writeFileSync(join(ws, "created.txt"), "new", "utf-8");
    const diff = await diffPostScan(ws, startedAt);
    const byBase = Object.fromEntries(diff.map((d) => [d.abs.split(/[\\/]/).pop(), d.op]));
    assert.ok("worked.txt" in byBase);
    assert.ok("created.txt" in byBase);
    assert.ok(!("keep.txt" in byBase), "untouched file older than command start must be ignored");
    assert.equal(byBase["worked.txt"], "edit");
  } finally {
    _resetSecurityPathsConfigForTest();
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("mv/rename: before/after diff reports the removed source, including moves out of the workspace", () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-mv-"));
  const ws = join(base, "ws"); const outside = join(base, "outside");
  mkdirSync(ws, { recursive: true }); mkdirSync(outside, { recursive: true });
  _resetSecurityPathsConfigForTest();
  setSecurityPathsConfig({ workspaceRoot: ws });
  try {
    writeFileSync(join(ws, "a.txt"), "alpha", "utf-8");
    writeFileSync(join(ws, "b.txt"), "beta", "utf-8");
    // Move out of the workspace: only the source deletion is visible in our tree.
    const beforeOut = snapshotDirTree(ws);
    renameSync(join(ws, "a.txt"), join(outside, "a.txt"));
    const outDiff = diffDirTree(beforeOut, snapshotDirTree(ws));
    assert.deepEqual(outDiff.map((d) => [d.abs.split(/[\\/]/).pop(), d.op]), [["a.txt", "delete"]], "moved-out source must be reported as delete");
    // Move inside the workspace: delete old path + write new path.
    const beforeIn = snapshotDirTree(ws);
    renameSync(join(ws, "b.txt"), join(ws, "b-renamed.txt"));
    const inDiff = diffDirTree(beforeIn, snapshotDirTree(ws));
    const byBase = Object.fromEntries(inDiff.map((d) => [d.abs.split(/[\\/]/).pop(), d.op]));
    assert.equal(byBase["b.txt"], "delete");
    assert.equal(byBase["b-renamed.txt"], "write");
  } finally {
    _resetSecurityPathsConfigForTest();
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});
