// =============================================================================
// /switch config server security (P1-level fix for the LAN/CSRF exposure).
//
// Contract: bind loopback only, token auth (Bearer/cookie/query), local Host +
// Origin allowlists, capped body, env values never returned or written by the
// config API, atomic config write, and an idle TTL that auto-closes the server.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startConfigServer } from "../src/web/config-server.js";
import yaml from "js-yaml";

interface Resp { status: number; headers: Record<string, any>; body: string }

function httpReq(port: number, opts: {
  path: string;
  method?: string;
  token?: string;
  host?: string;
  origin?: string;
  cookie?: string;
  body?: string;
  contentType?: string;
}): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, any> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.host) headers.Host = opts.host;
    let payload: Buffer | undefined;
    if (opts.body !== undefined) {
      payload = Buffer.from(opts.body, "utf-8");
      headers["Content-Type"] = opts.contentType ?? "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = request({ host: "127.0.0.1", port, path: opts.path, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withServer<T>(
  fn: (ctx: { root: string; port: number; token: string; url: string; server: any }) => Promise<T>,
  opts: { ttlMs?: number } = {},
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "ouro-config-sec-"));
  const token = "test-token-0123456789abcdef";
  const srv = await startConfigServer({ port: 0, rootDir: root, token, ttlMs: opts.ttlMs });
  try {
    return await fn({ root, port: srv.port, token: srv.token, url: srv.url, server: srv.server });
  } finally {
    await new Promise<void>((r) => srv.server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
}

test("config server binds loopback, requires token, and blocks rebinding/CSRF hosts+origins", async () => {
  await withServer(async ({ port, token, url, server }) => {
    assert.equal((server.address() as any).address, "127.0.0.1", "must bind loopback only");
    assert.equal(url.includes(`token=${encodeURIComponent(token)}`), true);

    // Unauthenticated root + APIs.
    for (const path of ["/", "/api/config", "/api/env"]) {
      const r = await httpReq(port, { path });
      assert.equal(r.status, 401, `${path} without token must be 401`);
      assert.equal(r.headers["access-control-allow-origin"], undefined, "no wildcard CORS");
    }

    // DNS-rebinding style Host header is rejected even with a valid token.
    const badHost = await httpReq(port, { path: "/api/config", token, host: `evil.example:${port}` });
    assert.equal(badHost.status, 403);

    // Cross-site Origin is rejected even with a valid token.
    const badOrigin = await httpReq(port, { path: "/api/config", token, origin: "http://evil.example" });
    assert.equal(badOrigin.status, 403);
    const badRootOrigin = await httpReq(port, { path: `/?token=${token}`, origin: "http://evil.example" });
    assert.equal(badRootOrigin.status, 403);

    // Local origin + localhost Host are allowed.
    const localOrigin = await httpReq(port, { path: "/api/config", token, host: `localhost:${port}`, origin: `http://localhost:${port}` });
    assert.equal(localOrigin.status, 200);

    // Root with query token sets an HttpOnly SameSite=Strict cookie; cookie auth works on APIs.
    const root = await httpReq(port, { path: `/?token=${token}` });
    assert.equal(root.status, 200);
    const cookie = String(root.headers["set-cookie"] ?? "");
    assert.match(cookie, /ouro_config=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const cookieApi = await httpReq(port, { path: "/api/config", cookie: cookie.split(";")[0] });
    assert.equal(cookieApi.status, 200);

    // OPTIONS is not a CORS preflight success; unknown routes are 404.
    assert.equal((await httpReq(port, { path: "/api/config", method: "OPTIONS" })).status, 405);
    assert.equal((await httpReq(port, { path: "/api/nope", token })).status, 404);
    assert.equal((await httpReq(port, { path: "/nope", token })).status, 404);
  });
});

test("GET /api/env returns key presence only — never secret values", async () => {
  await withServer(async ({ root, port, token }) => {
    writeFileSync(join(root, ".env"), "DEEPSEEK_API_KEY=sk-live-secret-1234567890\nOTHER_TOKEN=another-secret\n", "utf-8");
    const r = await httpReq(port, { path: "/api/env", token });
    assert.equal(r.status, 200);
    const parsed = JSON.parse(r.body);
    assert.deepEqual(parsed, { DEEPSEEK_API_KEY: true, OTHER_TOKEN: true });
    assert.ok(!r.body.includes("sk-live-secret"));
    assert.ok(!r.body.includes("another-secret"));
  });
});

test("POST /api/config validates shape, writes atomically, rejects env writes, caps body", async () => {
  await withServer(async ({ root, port, token }) => {
    mkdirSync(join(root, ".orbloop"), { recursive: true });
    writeFileSync(join(root, ".env"), "EXISTING_KEY=keep-me\n", "utf-8");

    // Valid write; .env is untouched (env editing is no longer exposed).
    const good = await httpReq(port, {
      path: "/api/config", method: "POST", token,
      body: JSON.stringify({
        config: { version: 1, providers: [{ name: "deepseek", type: "openai", baseUrl: "https://api.deepseek.com", apiKey: "${NEW_API_KEY}", models: ["m"] }], modelOverrides: {} },
      }),
    });
    assert.equal(good.status, 200);
    const cfg = yaml.load(readFileSync(join(root, ".orbloop", "config.yaml"), "utf-8")) as any;
    assert.equal(cfg.providers[0].name, "deepseek");
    assert.equal(readFileSync(join(root, ".env"), "utf-8"), "EXISTING_KEY=keep-me\n", "POST /api/config must not touch .env");

    // envVars are rejected (including newline injection attempts) before any write.
    const before = readFileSync(join(root, ".orbloop", "config.yaml"), "utf-8");
    const envAttempt = await httpReq(port, {
      path: "/api/config", method: "POST", token,
      body: JSON.stringify({ config: { version: 1, providers: [], modelOverrides: {}, hacked: true }, envVars: { NEW_API_KEY: "new-secret" } }),
    });
    assert.equal(envAttempt.status, 400);
    assert.match(envAttempt.body, /envVars cannot be modified/);
    assert.equal(readFileSync(join(root, ".orbloop", "config.yaml"), "utf-8"), before, "rejected env write must not modify config");
    assert.equal(readFileSync(join(root, ".env"), "utf-8"), "EXISTING_KEY=keep-me\n", "rejected env write must not modify .env");
    const newlineEnv = await httpReq(port, {
      path: "/api/config", method: "POST", token,
      body: JSON.stringify({ config: { version: 1 }, envVars: { OK_KEY: "a\nINJECTED=b" } }),
    });
    assert.equal(newlineEnv.status, 400);
    assert.equal(readFileSync(join(root, ".env"), "utf-8"), "EXISTING_KEY=keep-me\n");

    // Legacy clients sending an empty object are tolerated.
    const emptyEnv = await httpReq(port, {
      path: "/api/config", method: "POST", token,
      body: JSON.stringify({ config: { version: 1, providers: [], modelOverrides: {} }, envVars: {} }),
    });
    assert.equal(emptyEnv.status, 200);

    const badJson = await httpReq(port, { path: "/api/config", method: "POST", token, body: "{not json" });
    assert.equal(badJson.status, 400);

    const badShape = await httpReq(port, { path: "/api/config", method: "POST", token, body: JSON.stringify({ config: [] }) });
    assert.equal(badShape.status, 400);

    // Oversized body -> 413; config remains unchanged.
    const beforeOversized = readFileSync(join(root, ".orbloop", "config.yaml"), "utf-8");
    const oversized = await httpReq(port, {
      path: "/api/config", method: "POST", token,
      body: JSON.stringify({ config: { version: 1, padding: "x".repeat(70 * 1024) } }),
    });
    assert.equal(oversized.status, 413);
    assert.equal(readFileSync(join(root, ".orbloop", "config.yaml"), "utf-8"), beforeOversized);
  });
});

test("config server auto-closes after the idle TTL; activity resets the timer", async () => {
  await withServer(async ({ port, token, server }) => {
    assert.equal(server.listening, true);
    // ttl=1500ms: request at ~400ms resets the idle timer, so at ~700ms it is
    // still alive. Wide margins keep a momentarily busy event loop from turning
    // this into a timing flake.
    await new Promise((r) => setTimeout(r, 400));
    const alive = await httpReq(port, { path: "/api/config", token });
    assert.equal(alive.status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(server.listening, true, "activity must reset the idle timer");

    // After 1500ms of further inactivity the server closes itself.
    const deadline = Date.now() + 5000;
    while (server.listening && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(server.listening, false, "server should auto-close after idle TTL");
    await assert.rejects(httpReq(port, { path: "/api/config", token }), /ECONNREFUSED|ECONNRESET|connect/i);
  }, { ttlMs: 1500 });
});
