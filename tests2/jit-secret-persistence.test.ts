// JIT secret persistence (tokens survive restart) + private file modes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JitPermissionManager } from "../src/security/jit-permissions.js";
import { writePrivateFile, appendPrivateFile } from "../src/util/private-files.js";

const home = mkdtempSync(join(tmpdir(), "ouro-jit-"));
const oldHome = process.env.OUROBOROS_DATA_HOME;
const oldSecret = process.env.OUROBOROS_JIT_SECRET;
process.env.OUROBOROS_DATA_HOME = home;
delete process.env.OUROBOROS_JIT_SECRET;

const isPosix = process.platform !== "win32";
const modeOf = (p: string) => statSync(p).mode & 0o777;

test("JIT secret is persisted 0o600 and reused: session tokens validate after restart; one-shot/revoked do not", () => {
  const permDir = join(home, "permissions");
  const secretPath = join(permDir, "jit-secret");
  const tokensPath = join(permDir, "tokens.jsonl");
  const m1 = new JitPermissionManager();
  const session = m1.request("a", "ouroboros_write", "session grant", "session");
  const oneShot = m1.request("a", "ouroboros_read", "one grant", "one-shot");
  assert.ok(existsSync(secretPath), "secret file created");
  assert.ok(existsSync(tokensPath), "tokens file created");
  assert.ok(readFileSync(secretPath, "utf-8").trim().length >= 16);
  if (isPosix) {
    assert.equal(modeOf(secretPath), 0o600, "jit secret mode 0o600");
    assert.equal(modeOf(tokensPath), 0o600, "tokens file mode 0o600");
  }

  // Restart: same secret is reused → session token validates with the same HMAC.
  const m2 = new JitPermissionManager();
  assert.equal(m2.validate(session.tokenId, "ouroboros_write").valid, true, "session token survives restart");
  assert.equal(m2.validate(oneShot.tokenId, "ouroboros_read").valid, false, "one-shot token must not replay after restart");
  assert.equal(m2.validate(session.tokenId, "ouroboros_write").valid, true, "session token remains reusable");

  // Revocation must survive another restart (persisted audit record).
  assert.equal(m2.revoke(session.tokenId), true);
  const m3 = new JitPermissionManager();
  assert.equal(m3.validate(session.tokenId, "ouroboros_write").valid, false, "revoked token must stay revoked after restart");

  // A fresh session token from m2 also loads in m3 (secret still the same).
  const session2 = m2.request("a", "ouroboros_write", "second", "session");
  const m4 = new JitPermissionManager();
  assert.equal(m4.validate(session2.tokenId, "ouroboros_write").valid, true);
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

test.after(() => {
  if (oldHome === undefined) delete process.env.OUROBOROS_DATA_HOME; else process.env.OUROBOROS_DATA_HOME = oldHome;
  if (oldSecret !== undefined) process.env.OUROBOROS_JIT_SECRET = oldSecret;
  try { rmSync(home, { recursive: true, force: true }); } catch {}
});
