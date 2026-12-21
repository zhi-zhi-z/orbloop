// Secret-redaction breadth: provider/platform token formats, PEM blocks, URL
// credentials and JSON secret keys; preserves normal config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../src/security/redact.js";
import { builtinTools } from "../src/tools/builtin-tools.js";
import { _resetSecurityPathsConfigForTest, setSecurityPathsConfig, setSelectedWorkspace } from "../src/security/paths.js";

const readTool = builtinTools.find((t: any) => t.fqn === "ouroboros:read")!;

test("redactSecrets covers PEM, cloud/provider tokens, JWT, Basic and URL creds", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\nabcdef1234567890\n-----END RSA PRIVATE KEY-----";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const samples = [
    pem,
    "AKIAIOSFODNN7EXAMPLE",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789",
    "gho_abcdefghijklmnopqrstuvwxyz0123456789",
    "xoxb-123456789012-abcdefghijklmnop",
    "AIzaSyD-1234567890abcdefghijklmnopqrstuv", // 35 chars after AIza
    "sk_live_1234567890abcdefghijkl",
    "npm_abcdefghijklmnopqrstuvwxyz1234567890",
    jwt,
    "Authorization: Basic YWxpY2U6czNjcjN0cGFzcw==",
    "https://alice:s3cr3tpass@example.com/path",
  ];
  const out = redactSecrets(["prefix", ...samples, "normal: keep this", "MAX_TOKENS=4096", "token_count: 12", "suffix"].join("\n"));
  assert.ok(out.includes("[REDACTED PRIVATE KEY]"));
  for (const secret of [
    "MIIEowIBAAKCAQEA1234567890abcdef", "AKIAIOSFODNN7EXAMPLE", "github_pat_11ABCDEFG", "gho_abcdefghijklmnop",
    "xoxb-123456789012", "AIzaSyD-1234567890", "sk_live_1234567890", "npm_abcdefghijklmnop",
    jwt, "YWxpY2U6czNjcjN0cGFzcw==", "s3cr3tpass",
  ]) assert.ok(!out.includes(secret), `secret leaked: ${secret}`);
  assert.ok(out.includes("normal: keep this"));
  assert.ok(out.includes("MAX_TOKENS=4096"));
  assert.ok(out.includes("token_count: 12"));
  assert.ok(out.startsWith("prefix"));
  assert.ok(out.endsWith("suffix"));
});

test("redactSecrets covers JSON-style secret keys; read tool applies it", async () => {
  const json = JSON.stringify({ aws_secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", client_secret: "client-secret-value-12345", normal: "keep" });
  const out = redactSecrets(json);
  assert.ok(!out.includes("wJalrXUtnFEMI"));
  assert.ok(!out.includes("client-secret-value-12345"));
  assert.ok(out.includes('"normal":"keep"'));

  const ws = mkdtempSync(join(tmpdir(), "ouro-redact-breadth-"));
  _resetSecurityPathsConfigForTest();
  setSecurityPathsConfig({ workspaceRoot: ws });
  setSelectedWorkspace(ws);
  try {
    const file = join(ws, "notes.txt");
    writeFileSync(file, "aws_access_key_id=AKIAIOSFODNN7EXAMPLE\n" + "-----BEGIN PRIVATE KEY-----\nSECRETKEYMATERIAL\n-----END PRIVATE KEY-----\nnormal: keep\n", "utf-8");
    const r: any = await readTool.execute({ path: file }, {});
    assert.equal(r.success, true, r.error);
    assert.ok(!r.output.includes("AKIAIOSFODNN7EXAMPLE"));
    assert.ok(!r.output.includes("SECRETKEYMATERIAL"));
    assert.ok(r.output.includes("normal: keep"));
  } finally {
    _resetSecurityPathsConfigForTest();
    rmSync(ws, { recursive: true, force: true });
  }
});
