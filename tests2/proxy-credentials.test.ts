// =============================================================================
// Proxy credential hygiene (`*_PROXY` values carry `user:pass@`).
//
// `shellEnv()` deletes variables by NAME (*_API_KEY / *_TOKEN / *_SECRET /
// *_PASSWORD), so a credential stored in a proxy URL VALUE went through to every
// child process (bash, git, docker, MCP stdio servers, curl) and came back in
// error copy, the transcript and the ui log.
//
// What is pinned here:
//   - extraction: `scheme://user:pass@host:port` → `scheme://host:port`, for
//     every casing/spelling of a *_PROXY variable, without touching the rest of
//     the environment;
//   - wiring: a REAL child process (the orbloop:bash tool and an MCP stdio
//     server) receives the proxy address but not the credential;
//   - output: error copy, transcript events and the ui log carry `***@host:port`.
//
// Not covered, deliberately: a child can still read a credential from disk or
// from a non-*PROXY variable, and an authenticated proxy now answers 407 to a
// child that has no credentials. Both are documented in the README security
// boundary — this is defense-in-depth, not a sandbox.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { redactProxyCredentials, scrubProxyEnv, stripProxyCredentials } from "../src/security/proxy-env.js";
import { redactSecrets } from "../src/security/redact.js";
import { UiLogRedactor, redactUiLogText } from "../src/observability/ui-log-redact.js";
import { explainModelError } from "../src/llm/error-guidance.js";
import { recoverFromModelError } from "../src/runtime/model-recovery.js";
import { TranscriptWriter } from "../src/session/transcript.js";
import { McpClient } from "../src/mcp/client.js";
import { builtinTools, setBashClassifier } from "../src/tools/builtin-tools.js";
import {
  _resetSecurityPathsConfigForTest,
  setSecurityPathsConfig,
  setSelectedWorkspace,
} from "../src/security/paths.js";

const PW = "s3cr3t-proxy-pw";
const USER = "alice";
const HOSTPORT = "proxy.local:8080";
const AUTHED = `http://${USER}:${PW}@${HOSTPORT}`;
const STRIPPED = `http://${HOSTPORT}`;
const REDACTED = `http://***@${HOSTPORT}`;

const dir = mkdtempSync(join(tmpdir(), "ouro-proxy-env-"));
setBashClassifier(null);
setSecurityPathsConfig({ workspaceRoot: dir });
setSelectedWorkspace(dir);
after(() => {
  _resetSecurityPathsConfigForTest();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

/** True when `text` still carries the credential (any spelling). */
const leaks = (text: string): boolean => text.includes(PW) || text.includes(USER);

// ---------------------------------------------------------------------------
// 1. Extraction
// ---------------------------------------------------------------------------

test("stripProxyCredentials keeps scheme/host/port and drops only the userinfo", () => {
  assert.equal(stripProxyCredentials(AUTHED), STRIPPED);
  assert.equal(stripProxyCredentials(`https://${USER}:${PW}@proxy.example:3128`), "https://proxy.example:3128");
  // Not every proxy is HTTP, and the credential can be percent-encoded.
  assert.equal(stripProxyCredentials(`socks5://${USER}:p%40ss@10.0.0.1:1080`), "socks5://10.0.0.1:1080");
  // A value written without a scheme is legal in *_PROXY.
  assert.equal(stripProxyCredentials(`${USER}:${PW}@10.0.0.1:1080`), "10.0.0.1:1080");
  // NO_PROXY is a comma list; only the token with userinfo changes.
  assert.equal(
    stripProxyCredentials(`localhost,127.0.0.1,${AUTHED}`),
    `localhost,127.0.0.1,${STRIPPED}`,
  );
  // Already clean / not a proxy URL: byte-identical.
  assert.equal(stripProxyCredentials(STRIPPED), STRIPPED);
  assert.equal(stripProxyCredentials("localhost,127.0.0.1,.corp.example"), "localhost,127.0.0.1,.corp.example");
  // An `@` in a path or query is not userinfo.
  const withAtInPath = "http://proxy.local:8080/fetch?next=a@b";
  assert.equal(stripProxyCredentials(withAtInPath), withAtInPath);
  // Idempotent: scrubbing twice equals scrubbing once.
  assert.equal(stripProxyCredentials(stripProxyCredentials(AUTHED)), STRIPPED);
  // A password with raw `@` (not percent-encoded) must still be fully removed —
  // the old fixed 8-pass loop left `http://i@host:8080` behind.
  assert.equal(stripProxyCredentials("http://a@b@c@d@e@f@g@h@i@host:8080"), "http://host:8080");
});

test("a quoted *_PROXY value is still scrubbed, and keeps its quotes", () => {
  // `cmd /c set HTTPS_PROXY="http://u:p@h"` stores the quotes in the value;
  // launchers and some .env loaders do the same. Those values used to sail
  // through untouched — the credential reached every child process.
  const quoted = `"${AUTHED}"`;
  const singleQuoted = `'${AUTHED}'`;
  const padded = `  "${AUTHED}"  `;
  for (const value of [quoted, singleQuoted, padded]) {
    const out = scrubProxyEnv({ HTTPS_PROXY: value }).HTTPS_PROXY as string;
    assert.ok(!leaks(out), `quoted proxy value still carries the credential: ${out}`);
    assert.ok(out.includes(HOSTPORT), `quoted proxy value lost the address: ${out}`);
    // Shape preserved: same quote character, same padding.
    assert.equal(out, value.replace(AUTHED, STRIPPED));
  }
  // A quoted token inside a NO_PROXY list is handled per token too.
  assert.equal(stripProxyCredentials(`localhost,"${AUTHED}"`), `localhost,"${STRIPPED}"`);
});

test("scrubProxyEnv covers every *_PROXY spelling and leaves everything else alone", () => {
  const base: NodeJS.ProcessEnv = {
    HTTPS_PROXY: AUTHED,
    https_proxy: AUTHED,
    HTTP_PROXY: `http://${USER}:${PW}@proxy.local:3128`,
    ALL_PROXY: `socks5://${USER}:${PW}@socks.local:1080`,
    NO_PROXY: `localhost,${AUTHED}`,
    no_proxy: `localhost,${AUTHED}`,
    // Unrelated variables must survive untouched — including secrets, because
    // name-based stripping stays where it already was (shellEnv()).
    PATH: "/usr/bin:/bin",
    DEEPSEEK_API_KEY: "sk-not-a-proxy-value",
    ORBLOOP_MAX_STEPS: "40",
  };
  const out = scrubProxyEnv(base);
  assert.equal(out.HTTPS_PROXY, STRIPPED);
  assert.equal(out.https_proxy, STRIPPED);
  assert.equal(out.HTTP_PROXY, "http://proxy.local:3128");
  assert.equal(out.ALL_PROXY, "socks5://socks.local:1080");
  assert.equal(out.NO_PROXY, "localhost," + STRIPPED);
  assert.equal(out.no_proxy, "localhost," + STRIPPED);
  assert.equal(out.PATH, "/usr/bin:/bin");
  assert.equal(out.DEEPSEEK_API_KEY, "sk-not-a-proxy-value");
  assert.equal(out.ORBLOOP_MAX_STEPS, "40");
  for (const [k, v] of Object.entries(out)) {
    assert.ok(!leaks(`${k}=${v}`), `credential still in ${k}=${v}`);
  }
  // The caller's object is never mutated (every spawn site keeps `process.env`).
  assert.equal(base.HTTPS_PROXY, AUTHED);
  // A proxy variable that is set but empty / absent stays as it was.
  assert.equal(scrubProxyEnv({ HTTPS_PROXY: undefined }).HTTPS_PROXY, undefined);
  assert.equal(scrubProxyEnv({}).HTTPS_PROXY, undefined);
});

// ---------------------------------------------------------------------------
// 2. Wiring: real child processes
// ---------------------------------------------------------------------------

test("a real child process spawned with the scrubbed env has the address but not the credential", () => {
  const out = execFileSync(process.execPath, ["-p", "process.env.HTTPS_PROXY ?? ''"], {
    encoding: "utf-8",
    env: scrubProxyEnv({ ...process.env, HTTPS_PROXY: AUTHED }),
  }).trim();
  assert.equal(out, STRIPPED, "child sees the proxy address without the userinfo");
  assert.ok(!leaks(out));
});

test("orbloop:bash spawns its shell without proxy credentials (real bash tool)", async () => {
  const bashTool = (builtinTools as any[]).find((t) => t.fqn === "orbloop:bash");
  assert.ok(bashTool, "orbloop:bash is registered");
  writeFileSync(join(dir, "print-proxy.mjs"), "process.stdout.write(String(process.env.HTTPS_PROXY ?? ''));\n", "utf-8");
  const NODE = `"${process.execPath.replace(/\\/g, "/")}"`;
  const prev = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy };
  process.env.HTTPS_PROXY = AUTHED;
  process.env.https_proxy = AUTHED;
  try {
    const r = await bashTool.execute({ command: `${NODE} print-proxy.mjs`, cwd: dir, timeout: 30_000 }, {});
    const text = `${r.output ?? ""}${r.error ?? ""}`;
    assert.ok(!leaks(text), `bash child still saw the credential: ${text}`);
    assert.ok(text.includes(HOSTPORT), `bash child lost the proxy address: ${text}`);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("an MCP stdio server receives the proxy address without the credential", async () => {
  const server = fileURLToPath(new URL("./helpers/proxy-env-mcp-server.mjs", import.meta.url));
  const prev = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = AUTHED;
  const client = new McpClient({ name: "proxy-env", command: process.execPath, args: [server], timeoutMs: 10_000 } as any);
  try {
    const res: any = await client.callTool({ name: "env", arguments: {} } as any);
    const text = String(res?.content?.[0]?.text ?? "");
    assert.ok(!leaks(text), `MCP server still saw the credential: ${text}`);
    assert.equal(text, STRIPPED);
  } finally {
    await client.disconnect();
    if (prev === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prev;
  }
});

// ---------------------------------------------------------------------------
// 3. Output: error copy, transcript, ui log, tool redaction
// ---------------------------------------------------------------------------

test("provider error copy names the endpoint but never the proxy credential", () => {
  // A provider/SDK error can quote the proxy it dialled, and the configured
  // endpoint can carry userinfo of its own. Neither reaches 原文/当前接口地址 raw:
  // error-guidance does NOT run redactSecrets().
  // A dropped connection: the one class whose guidance prints the endpoint, so
  // both the 原文 line and the 当前接口地址 line have to be redacted.
  const err = Object.assign(new Error(`socket hang up while dialling ${AUTHED}`), { code: "ECONNRESET" });
  const g = explainModelError(err, { baseUrl: `https://${USER}:${PW}@api.example/v1`, model: "deepseek-chat" });
  const text = g.lines.join("\n") + "\n" + g.chatText;
  assert.ok(!leaks(text), `credential leaked into error copy:\n${text}`);
  assert.ok(text.includes(`http://***@${HOSTPORT}`), "proxy URL is shown with a placeholder userinfo");
  assert.ok(text.includes("https://***@api.example/v1"), "configured endpoint is redacted too");
});

test("transcript events (SYSTEM_ERROR / chat text / memory fact) never carry the credential", async () => {
  const logs: string[] = [];
  const events: Array<[string, any]> = [];
  const chats: string[] = [];
  const writes: any[] = [];
  const input: any = {
    error: Object.assign(new Error(`403 Forbidden via ${AUTHED}`), { status: 401 }),
    sameRequestRetries: 0,
    shapeRecoveries: 0,
    failedStrategies: [],
    turnCheckpoint: [],
    messages: [],
    colors: { r: "", y: "", g: "", D: "" },
    log: (l: string) => logs.push(l),
    logEvent: (t: string, p: any) => events.push([t, p]),
    errToChat: (t: string) => chats.push(t),
    telemetry: { recordError: () => {} },
    memoryStorage: { write: (e: any) => writes.push(e), flushToDisk: () => {}, recent: () => [] },
    sessionId: "sess-proxy",
    pushRecoveryMessage: () => {},
    modelContext: { baseUrl: `https://${USER}:${PW}@api.example/v1`, model: "m" },
    sleep: async () => {},
  };
  const r = await recoverFromModelError(input);
  assert.equal(r.action, "break", "401 is fatal");
  const sink = [
    ...logs, ...chats,
    ...events.map(([t, p]) => `${t}:${JSON.stringify(p)}`),
    ...writes.map((w) => String(w.fact)),
  ].join("\n");
  assert.ok(!leaks(sink), `credential leaked into a persisted/user-visible sink:\n${sink}`);
  assert.ok(events.some(([t]) => t === "SYSTEM_ERROR"), "the SYSTEM_ERROR event is still emitted");
  assert.ok(sink.includes("***@proxy.local:8080"), "the redacted form is what gets stored");
});

test("the transcript file on disk is written without the credential", () => {
  const tPath = join(dir, "transcript.jsonl");
  const w = new TranscriptWriter(tPath);
  try {
    // A tool result / user message can echo the proxy URL verbatim.
    w.append({
      eventId: "e1", type: "SYSTEM_ERROR", timestamp: 1, sessionId: "s", causalChainId: "c",
      payload: { code: "connection", message: `dial tcp ${AUTHED}: connect: connection refused`, recoverable: true },
    } as any);
    w.appendBatch([{
      eventId: "e2", type: "USER_INPUT", timestamp: 2, sessionId: "s", causalChainId: "c",
      payload: { text: `export HTTPS_PROXY=${AUTHED}`, raw: `export HTTPS_PROXY=${AUTHED}` },
    } as any]);
  } finally {
    w.close();
  }
  const raw = readFileSync(tPath, "utf-8");
  assert.ok(!leaks(raw), `credential reached the transcript file:\n${raw}`);
  assert.ok(raw.includes("***@proxy.local:8080"));
  // Still one valid JSON object per line: the placeholder cannot break the JSON.
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) JSON.parse(line);
});

test("text redaction never crosses a JSON field boundary or eats prose", () => {
  // The first regex version could not stop at a closing quote: `scheme://` in
  // one field plus an `@` in a later field matched, so a TOOL_CALL argument was
  // rewritten and the field after it deleted. resume replays TOOL_CALL.args, so
  // that corruption reached the model.
  const toolCall = JSON.stringify({ url: "https://example.com", packageName: "@scope/x" });
  assert.equal(redactProxyCredentials(toolCall), toolCall, "a JSON line with no credential must be byte-identical");
  assert.equal(redactProxyCredentials('{"pkg":"@types/node","u":"https://example.com"}'), '{"pkg":"@types/node","u":"https://example.com"}');

  const tPath = join(dir, "tool-call.jsonl");
  const w = new TranscriptWriter(tPath);
  try {
    w.append({
      eventId: "e3", type: "TOOL_CALL", timestamp: 3, sessionId: "s", causalChainId: "c",
      payload: { toolName: "read", args: { url: "https://example.com", packageName: "@types/node" } },
    } as any);
  } finally {
    w.close();
  }
  const parsed = JSON.parse(readFileSync(tPath, "utf-8").trim());
  assert.deepEqual(parsed.payload.args, { url: "https://example.com", packageName: "@types/node" }, "tool-call args survive the transcript roundtrip");

  // Same rule for prose: no space, no slash, and an `@` later in the sentence.
  const prose = "请打开https://example.com确认a@b";
  assert.equal(redactProxyCredentials(prose), prose, "CJK prose must not be swallowed");
  assert.equal(redactProxyCredentials("https://example.com,user@host"), "https://example.com,user@host");
  // A bare `user@host` is a user name, not a credential: keep it readable.
  assert.equal(redactProxyCredentials("https://git@github.com/o/r"), "https://git@github.com/o/r");
});

test("the ui log persists `***@host:port` for proxy URLs", () => {
  assert.equal(redactUiLogText(`HTTPS_PROXY=${AUTHED}`), `HTTPS_PROXY=${REDACTED}`);
  assert.equal(redactUiLogText(`socks5://${USER}:${PW}@socks.local:1080`), "socks5://***@socks.local:1080");
  // The same URL split across two writes must not survive as two halves.
  const r = new UiLogRedactor({ home: dir });
  const out = r.push(`connecting via ${AUTHED.slice(0, 20)}`) + r.push(AUTHED.slice(20)) + r.end();
  assert.ok(!leaks(out), `chunked proxy URL leaked: ${out}`);
  assert.ok(out.includes("***@proxy.local:8080"));
});

test("redactSecrets uses one URL placeholder for every scheme", () => {
  const out = redactSecrets(`all_proxy=socks5://${USER}:${PW}@socks.local:1080\nhttps_proxy=${AUTHED}\nnormal: keep`);
  assert.ok(!leaks(out), `credential leaked through redactSecrets:\n${out}`);
  assert.ok(out.includes("socks5://***@socks.local:1080"));
  // http(s) resolves to the same fixed-length placeholder as every other scheme
  // (the older `[REDACTED]:[REDACTED]@` form is gone — one rule, one shape).
  assert.ok(out.includes("http://***@proxy.local:8080"), out);
  assert.ok(!out.includes("[REDACTED]:[REDACTED]@"), "no second placeholder form");
  assert.ok(out.includes("normal: keep"));
  // A URL with only a user name is not a credential and stays readable.
  assert.ok(redactSecrets("see https://git@github.com/o/r").includes("https://git@github.com/o/r"));
});

test("redactProxyCredentials is usable on plain text and idempotent", () => {
  assert.equal(redactProxyCredentials(AUTHED), REDACTED);
  assert.equal(redactProxyCredentials(redactProxyCredentials(AUTHED)), REDACTED);
  assert.equal(redactProxyCredentials("no url here"), "no url here");
  assert.equal(redactProxyCredentials(""), "");
});
