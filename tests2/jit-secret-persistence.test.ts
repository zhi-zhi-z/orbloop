// JIT secret persistence (tokens survive restart) + private file modes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { JitPermissionManager } from "../src/security/jit-permissions.js";
import { SESSION_ALL_EXCLUDED_TOOL_KEYS, allToolsGrantScope, toolGrantScope } from "../src/security/grant-scope.js";
import { writePrivateFile, appendPrivateFile } from "../src/util/private-files.js";

const home = mkdtempSync(join(tmpdir(), "ouro-jit-"));
const oldHome = process.env.ORBLOOP_DATA_HOME;
const oldSecret = process.env.ORBLOOP_JIT_SECRET;
process.env.ORBLOOP_DATA_HOME = home;
delete process.env.ORBLOOP_JIT_SECRET;

const isPosix = process.platform !== "win32";
const modeOf = (p: string) => statSync(p).mode & 0o777;

test("JIT secret is persisted 0o600 and reused: session tokens validate after restart; one-shot/revoked do not", () => {
  const permDir = join(home, "permissions");
  const secretPath = join(permDir, "jit-secret");
  const tokensPath = join(permDir, "tokens.jsonl");
  const m1 = new JitPermissionManager();
  const session = m1.request("a", "orbloop_write", "session grant", "session");
  const oneShot = m1.request("a", "orbloop_read", "one grant", "one-shot");
  assert.ok(existsSync(secretPath), "secret file created");
  assert.ok(existsSync(tokensPath), "tokens file created");
  assert.ok(readFileSync(secretPath, "utf-8").trim().length >= 16);
  if (isPosix) {
    assert.equal(modeOf(secretPath), 0o600, "jit secret mode 0o600");
    assert.equal(modeOf(tokensPath), 0o600, "tokens file mode 0o600");
  }

  // Restart: same secret is reused → session token validates with the same HMAC.
  const m2 = new JitPermissionManager();
  assert.equal(m2.validate(session.tokenId, "orbloop_write").valid, true, "session token survives restart");
  assert.equal(m2.validate(oneShot.tokenId, "orbloop_read").valid, false, "one-shot token must not replay after restart");
  assert.equal(m2.validate(session.tokenId, "orbloop_write").valid, true, "session token remains reusable");

  // Revocation must survive another restart (persisted audit record).
  assert.equal(m2.revoke(session.tokenId), true);
  const m3 = new JitPermissionManager();
  assert.equal(m3.validate(session.tokenId, "orbloop_write").valid, false, "revoked token must stay revoked after restart");

  // A fresh session token from m2 also loads in m3 (secret still the same).
  const session2 = m2.request("a", "orbloop_write", "second", "session");
  const m4 = new JitPermissionManager();
  assert.equal(m4.validate(session2.tokenId, "orbloop_write").valid, true);
});

test("writePrivateFile/appendPrivateFile create or tighten existing files to 0o600", () => {
  if (!isPosix) return; // POSIX mode bits only; Windows ACL hardening is separate
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-"));
  try {
    const p = join(dir, "secret.txt");
    writePrivateFile(p, "one");
    assert.equal(modeOf(p), 0o600);
    appendPrivateFile(p, "two");
    assert.equal(modeOf(p), 0o600);
    assert.equal(readFileSync(p, "utf-8"), "onetwo");
    // Existing broader mode gets tightened on rewrite.
    const q = join(dir, "config.env");
    writePrivateFile(q, "x");
    assert.equal(modeOf(q), 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session-wide grant never validates write/edit/rm/bash, and its scope is signed + audited (#59)", () => {
  const permDir = join(home, "permissions");
  const tokensPath = join(permDir, "tokens.jsonl");
  const m = new JitPermissionManager();
  const all = m.request("a", "*", "User granted ALL tools except write / edit / rm / bash", "session", {
    grant: { triggerTool: "orbloop_curl", grantedScope: "all", excludedTools: [...SESSION_ALL_EXCLUDED_TOOL_KEYS] },
  });
  // The audit line carries the trigger and the granted scope, not just prose.
  const records = readFileSync(tokensPath, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const audit = records.find((r: any) => r.tokenId === all.tokenId);
  assert.equal(audit.triggerTool, "orbloop_curl");
  assert.equal(audit.grantedScope, "all");
  assert.deepEqual(audit.excludedTools, [...SESSION_ALL_EXCLUDED_TOOL_KEYS]);
  assert.equal(audit.tool, "*");
  // Wildcard still covers the tool that asked, but not the carve-outs.
  assert.equal(m.validate(all.tokenId, "orbloop:curl").valid, true);
  for (const tool of ["orbloop:write", "orbloop:edit", "orbloop:rm", "orbloop:bash", "orbloop_write"]) {
    const v = m.validate(all.tokenId, tool);
    assert.equal(v.valid, false, `${tool} must not ride a session-wide grant`);
    assert.match(String(v.reason), /does not cover/);
  }
  // A single-tool grant is exactly one tool name (never a wildcard).
  const one = m.request("a", "orbloop:curl", "User granted: curl (this tool only)", "session", { grant: toolGrantScope("orbloop_curl") });
  assert.equal(one.tool, "orbloop:curl");
  assert.deepEqual(one.grantedTools, ["orbloop:curl"]);
  assert.equal(m.validate(one.tokenId, "orbloop:curl").valid, true);
  assert.equal(m.validate(one.tokenId, "orbloop:write").valid, false);
  // An explicit config-mode grant says `excludedTools: []` and really covers all.
  const bypass = m.request("a", "*", "Permission mode: bypass", "session", { grant: allToolsGrantScope("orbloop_bash", []) });
  assert.deepEqual(bypass.excludedTools, []);
  assert.equal(m.validate(bypass.tokenId, "orbloop:bash").valid, true);
  // Legacy wildcard tokens (persisted before #59, no scope fields) get the default
  // carve-outs instead of silently covering writes again.
  const legacy = m.request("a", "*", "legacy wildcard", "session");
  assert.equal(m.validate(legacy.tokenId, "orbloop:curl").valid, true);
  assert.equal(m.validate(legacy.tokenId, "orbloop:write").valid, false);
});

test("tampering with a token's granted scope breaks its signature (#59)", () => {
  const tokensPath = join(home, "permissions", "tokens.jsonl");
  const m = new JitPermissionManager();
  const tok = m.request("a", "*", "User granted ALL tools except write / edit / rm / bash", "session", {
    grant: { triggerTool: "orbloop_curl", grantedScope: "all", excludedTools: [...SESSION_ALL_EXCLUDED_TOOL_KEYS] },
  });
  const raw = readFileSync(tokensPath, "utf-8").split("\n");
  const idx = raw.findIndex((line) => line.includes(tok.tokenId));
  assert.ok(idx >= 0, "token line persisted");
  const original = raw[idx];
  try {
    const obj = JSON.parse(original);
    obj.excludedTools = []; // claim "really every tool"
    raw[idx] = JSON.stringify(obj);
    writeFileSync(tokensPath, raw.join("\n"));
    const reread = new JitPermissionManager();
    const v = reread.validate(tok.tokenId, "orbloop:write");
    assert.equal(v.valid, false, "a widened scope must not validate");
    assert.match(String(v.reason), /signature invalid/);
  } finally {
    raw[idx] = original;
    writeFileSync(tokensPath, raw.join("\n"));
  }
});

test("live managers share issuance/revocation without restart; one-shot tokens stay process-local", () => {
  const a = new JitPermissionManager();
  const b = new JitPermissionManager();
  const tok = a.request("a", "orbloop_write", "issued while B is live", "session");
  assert.equal(b.validate(tok.tokenId, "orbloop_write").valid, true, "B refreshes and accepts a token issued by A after B started");
  assert.ok(b.listActive().some((t) => t.tokenId === tok.tokenId), "B lists A's new token");
  assert.equal(a.revoke(tok.tokenId), true);
  assert.equal(b.validate(tok.tokenId, "orbloop_write").valid, false, "B sees A's revoke without restart");
  assert.ok(!b.listActive().some((t) => t.tokenId === tok.tokenId));

  const one = a.request("a", "orbloop_read", "one-shot local", "one-shot");
  assert.equal(a.validate(one.tokenId, "orbloop_read").valid, true);
  assert.equal(a.validate(one.tokenId, "orbloop_read").valid, false, "one-shot consumed in its process");
  const c = new JitPermissionManager();
  assert.equal(c.validate(one.tokenId, "orbloop_read").valid, false, "one-shot is never shared/reloaded");
});

test("revoke is fail-closed while another live process holds the token-store lock", () => {
  const m = new JitPermissionManager();
  const tok = m.request("a", "orbloop_write", "lock test", "session");
  const lockPath = join(home, "permissions", "tokens.jsonl.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), token: "held", acquiredAt: Date.now() }));
  try {
    const t0 = Date.now();
    assert.equal(m.revoke(tok.tokenId), false, "busy lock must not report a successful revoke");
    assert.ok(Date.now() - t0 >= 100, "retried the lock before failing");
    assert.equal(m.validate(tok.tokenId, "orbloop_write").valid, true, "unpersisted revoke must leave the token valid");
  } finally {
    rmSync(lockPath, { force: true });
  }
  assert.equal(m.revoke(tok.tokenId), true, "revoke succeeds after the lock is released");
  assert.equal(m.validate(tok.tokenId, "orbloop_write").valid, false);
});

test.after(() => {
  if (oldHome === undefined) delete process.env.ORBLOOP_DATA_HOME; else process.env.ORBLOOP_DATA_HOME = oldHome;
  if (oldSecret !== undefined) process.env.ORBLOOP_JIT_SECRET = oldSecret;
  try { rmSync(home, { recursive: true, force: true }); } catch {}
});
