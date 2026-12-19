// =============================================================================
// File-tool limits + redaction:
//   - read rejects oversized files (pre-stat) and bounds output even for a few
//     very long lines; redaction preserves keys and covers .env/sk-/ghp_/Bearer;
//   - edit rejects oversized inputs, avoids reading the old file for mode=whole,
//     and caps the resulting content.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools, maxTextFileBytes } from "../src/tools/builtin-tools.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig, setSelectedWorkspace } from "../src/security/paths.js";

const readTool = builtinTools.find((t: any) => t.fqn === "ouroboros:read")!;
const editTool = builtinTools.find((t: any) => t.fqn === "ouroboros:edit")!;
const writeTool = builtinTools.find((t: any) => t.fqn === "ouroboros:write")!;

function withWorkspace(fn: (ws: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const ws = mkdtempSync(join(tmpdir(), "ouro-filetools-"));
    _resetSecurityPathsConfigForTest();
    setSecurityPathsConfig({ workspaceRoot: ws });
    setSelectedWorkspace(ws);
    try { await fn(ws); } finally {
      _resetSecurityPathsConfigForTest();
      rmSync(ws, { recursive: true, force: true });
    }
  })();
}

async function withLimit<T>(bytes: number | undefined, fn: () => Promise<T> | T): Promise<T> {
  const old = process.env["OUROBOROS_MAX_TEXT_FILE_BYTES"];
  if (bytes === undefined) delete process.env["OUROBOROS_MAX_TEXT_FILE_BYTES"];
  else process.env["OUROBOROS_MAX_TEXT_FILE_BYTES"] = String(bytes);
  try { return await fn(); } finally {
    if (old === undefined) delete process.env["OUROBOROS_MAX_TEXT_FILE_BYTES"];
    else process.env["OUROBOROS_MAX_TEXT_FILE_BYTES"] = old;
  }
}

test("read redacts secrets on the bounded output and preserves key names/normal text", async () => {
  await withWorkspace(async (ws) => {
    const file = join(ws, "secrets.txt");
    writeFileSync(file, [
      'apiKey: "super-secret-1"',
      "DEEPSEEK_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "normal: keep this",
      "MAX_TOKENS=4096",
      "",
    ].join("\n"), "utf-8");
    const r: any = await readTool.execute({ path: file }, {});
    assert.equal(r.success, true, r.error);
    const out = String(r.output);
    assert.ok(out.includes('apiKey: "[REDACTED]"'), "captured key name should be preserved, not replaced by $1");
    assert.ok(!out.includes("$1"), "literal $1 replacement bug must be gone");
    assert.ok(!out.includes("super-secret-1"));
    assert.ok(!out.includes("sk-proj-abcdefghijklmnopqrstuvwxyz"));
    assert.ok(!out.includes("ghp_abcdefghijklmnopqrstuvwxyz"));
    assert.ok(!out.includes("abcdefghijklmnopqrstuvwxyz0123456789"), "bearer token value redacted");
    assert.ok(out.includes("normal: keep this"));
    assert.ok(out.includes("MAX_TOKENS=4096"), "non-secret *_TOKENS settings untouched");
    assert.ok(out.includes("DEEPSEEK_API_KEY=[REDACTED]"));
    assert.ok(out.includes("GITHUB_TOKEN=[REDACTED]"));
  });
});

test("read rejects a file above the size limit before loading it; exact limit is allowed", async () => {
  await withWorkspace(async (ws) => {
    assert.equal(maxTextFileBytes(), 8 * 1024 * 1024, "default cap is 8MB");
    await withLimit(1024, async () => {
      const big = join(ws, "big.log");
      writeFileSync(big, "x".repeat(2048), "utf-8");
      const r: any = await readTool.execute({ path: big }, {});
      assert.equal(r.success, false);
      assert.match(r.error, /File too large to read/);
      assert.match(r.error, /2048 bytes; limit 1024/);
      assert.equal(r.output, "");

      const exact = join(ws, "exact.log");
      writeFileSync(exact, "y".repeat(1024), "utf-8");
      const ok: any = await readTool.execute({ path: exact }, {});
      assert.equal(ok.success, true, ok.error);
    });
  });
});

test("read caps output even when a file has ≤200 lines (long-line case)", async () => {
  await withWorkspace(async (ws) => {
    const file = join(ws, "longline.log");
    writeFileSync(file, "z".repeat(70_000), "utf-8");
    const r: any = await readTool.execute({ path: file }, {});
    assert.equal(r.success, true, r.error);
    assert.ok(String(r.output).length < 52_000, `output must be capped, got ${String(r.output).length}`);
    assert.match(String(r.output), /chars truncated/);
  });
});

test("edit rejects oversized existing files for line/string modes but mode=whole can shrink them", async () => {
  await withWorkspace(async (ws) => {
    const file = join(ws, "big.txt");
    writeFileSync(file, "A".repeat(2048), "utf-8");
    await withLimit(1024, async () => {
      const lineEdit: any = await editTool.execute({ path: file, mode: "line", startLine: 1, endLine: 1, newString: "small" }, {});
      assert.equal(lineEdit.success, false);
      assert.match(lineEdit.error, /File too large to edit/);
      assert.equal(readFileSync(file, "utf-8"), "A".repeat(2048), "rejected edit must not modify the file");

      const hugeNew: any = await editTool.execute({ path: file, mode: "whole", newString: "B".repeat(2048) }, {});
      assert.equal(hugeNew.success, false);
      assert.match(hugeNew.error, /New content too large/);
      assert.equal(readFileSync(file, "utf-8"), "A".repeat(2048));

      // mode=whole does not read the old oversized file; replacing with small content works.
      const whole: any = await editTool.execute({ path: file, mode: "whole", newString: "tiny" }, {});
      assert.equal(whole.success, true, whole.error);
      assert.equal(readFileSync(file, "utf-8"), "tiny");
    });
  });
});

test("edit line/string modes work on normal files and enforce the result cap", async () => {
  await withWorkspace(async (ws) => {
    const file = join(ws, "normal.txt");
    writeFileSync(file, "alpha\nbeta\ngamma\n", "utf-8");
    await withLimit(1024, async () => {
      const byLine: any = await editTool.execute({ path: file, mode: "line", startLine: 2, endLine: 2, newString: "BETA" }, {});
      assert.equal(byLine.success, true, byLine.error);
      assert.equal(readFileSync(file, "utf-8"), "alpha\nBETA\ngamma\n");

      const byString: any = await editTool.execute({ path: file, mode: "string", oldString: "alpha", newString: "ALPHA" }, {});
      assert.equal(byString.success, true, byString.error);
      assert.equal(readFileSync(file, "utf-8"), "ALPHA\nBETA\ngamma\n");

      // Result cap: nearly-limit file + large replacement > limit.
      const near = join(ws, "near.txt");
      writeFileSync(near, "a".repeat(900), "utf-8");
      const tooBig: any = await editTool.execute({ path: near, mode: "string", oldString: "a", newString: "b".repeat(500) }, {});
      assert.equal(tooBig.success, false);
      assert.match(tooBig.error, /Resulting file would be too large/);
      assert.equal(readFileSync(near, "utf-8"), "a".repeat(900));
    });
  });
});

test("write enforces the same text-file cap, including append", async () => {
  await withWorkspace(async (ws) => {
    await withLimit(1024, async () => {
      const file = join(ws, "w.txt");
      const tooBig: any = await writeTool.execute({ path: file, content: "x".repeat(2048) }, {});
      assert.equal(tooBig.success, false);
      assert.match(tooBig.error, /Content too large/);
      assert.equal(existsSync(file), false, "oversized write must not create a file");

      const exact: any = await writeTool.execute({ path: file, content: "a".repeat(1024) }, {});
      assert.equal(exact.success, true, exact.error);
      assert.equal(readFileSync(file, "utf-8").length, 1024);

      const tooBigAppend: any = await writeTool.execute({ path: file, content: "b", append: true }, {});
      assert.equal(tooBigAppend.success, false);
      assert.match(tooBigAppend.error, /Appended file would be too large/);
      assert.equal(readFileSync(file, "utf-8"), "a".repeat(1024), "rejected append must not modify the file");

      const small: any = await writeTool.execute({ path: join(ws, "new.txt"), content: "ok" }, {});
      assert.equal(small.success, true, small.error);
      const smallAppend: any = await writeTool.execute({ path: join(ws, "new.txt"), content: "!", append: true }, {});
      assert.equal(smallAppend.success, true, smallAppend.error);
      assert.equal(readFileSync(join(ws, "new.txt"), "utf-8"), "ok!");
    });
  });
});
