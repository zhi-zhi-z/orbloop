// Readable permission summaries for the desktop consent UI: title, risk,
// target, redaction, bounded preview and explicit-only/caution semantics.
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizePermission } from "../src/security/permission-summary.js";

test("bash summary: command, caution, cwd and explicit-only are visible", () => {
  const s = summarizePermission("ouroboros_bash", { command: "rm -rf build", cwd: "/work/proj", description: "clean", timeout: 120000 }, "recursive delete inside workspace: /work/proj/build", { explicitOnly: true });
  assert.equal(s.title, "Run shell command");
  assert.equal(s.risk, "caution");
  assert.equal(s.target, "rm -rf build");
  assert.equal(s.explicitOnly, true);
  assert.match(s.caution || "", /recursive delete inside workspace/);
  assert.match(s.summary, /Run shell command: rm -rf build/);
  assert.ok(s.details.some((d) => d.label === "Working directory" && d.value === "/work/proj"));
  assert.equal(s.preview, "rm -rf build");
  assert.equal(s.risk === "caution", true);
});

test("write/edit summaries bound and redact content; edit shows before/after preview", () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
  const w = summarizePermission("ouroboros_write", { path: "src/a.ts", content: `API_KEY=${secret}\n` + "x".repeat(5000) }, undefined, { explicitOnly: false });
  assert.equal(w.title, "Write file");
  assert.equal(w.risk, "dangerous");
  assert.equal(w.target, "src/a.ts");
  assert.equal(w.redacted, true);
  assert.equal(w.truncated, true);
  assert.ok(!JSON.stringify(w).includes(secret), "secret must never reach the permission summary");
  assert.match(w.preview || "", /\[REDACTED\]|REDACTED/);
  assert.ok((w.preview || "").length < 1200);
  assert.ok(w.details.some((d) => d.label === "Content size"));

  const e = summarizePermission("ouroboros_edit", { path: "src/b.ts", mode: "string", oldString: "const x = 1;", newString: "const x = 2;" });
  assert.equal(e.title, "Edit file");
  assert.equal(e.target, "src/b.ts");
  assert.match(e.preview || "", /- const x = 1;/);
  assert.match(e.preview || "", /\+ const x = 2;/);
  assert.ok(e.details.some((d) => d.label === "Mode" && d.value === "string"));
});

test("rm/mkdir/web/mcp/unknown tools get readable titles and bounded targets", () => {
  const rm = summarizePermission("ouroboros_rm", { path: "/work/proj/old", recursive: true });
  assert.equal(rm.title, "Recursively delete path");
  assert.equal(rm.target, "/work/proj/old");
  assert.ok(rm.details.some((d) => d.label === "Recursive" && d.value === "yes"));
  assert.equal(summarizePermission("ouroboros_mkdir", { path: "/work/new" }).title, "Create directory");
  assert.equal(summarizePermission("ouroboros_webfetch", { url: "https://example.test/a" }).title, "Fetch web page");
  const mcp = summarizePermission("mcp:github:search", { query: "x".repeat(2000), token: "ghp_" + "a".repeat(36) });
  assert.match(mcp.title, /Call MCP tool/);
  assert.equal(mcp.redacted, true);
  assert.ok(mcp.truncated);
  assert.ok(mcp.target.length <= 240);
  const odd = summarizePermission("custom_tool", { nested: { a: 1 }, note: "hello" });
  assert.equal(odd.risk, "dangerous");
  assert.ok(odd.title.includes("custom_tool"));
});

test("summary never throws on malformed/circular args", () => {
  const circ: Record<string, unknown> = { path: "x" };
  circ.self = circ;
  const s = summarizePermission("ouroboros_write", circ, "caution" as any, { explicitOnly: true });
  assert.equal(s.tool, "ouroboros_write");
  assert.equal(s.explicitOnly, true);
  assert.doesNotThrow(() => summarizePermission("ouroboros_bash", null));
  assert.doesNotThrow(() => summarizePermission("", "not-an-object"));
});
