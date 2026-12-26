// Real E2E smoke for WeChat shared runtime: no fake bootstrap/handle.
// A local OpenAI-compatible stub server stands in for the LLM, while the child
// runs the actual bootstrap() with isolated data home + temp workspace, then
// calls handle.query through createWechatSharedRuntime().
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";

const CHILD = join(REPO_ROOT, "tests2", "helpers", "wechat-shared-e2e-child.ts");

interface Stub {
  port: number;
  requests: any[];
  close: () => Promise<void>;
}

async function startStub(respond: (index: number, body: any) => any[]): Promise<Stub> {
  const requests: any[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (b) => chunks.push(b));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        requests.push(body);
        const chunksOut = respond(requests.length - 1, body);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        for (const c of chunksOut) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } catch (e: any) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(e?.stack ?? e));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  return {
    port, requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

const baseChunk = (choices: any[], usage?: any) => ({
  id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: "stub-model",
  choices, ...(usage ? { usage } : {}),
});

function textReply(text: string): any[] {
  return [
    baseChunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]),
    baseChunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
    baseChunk([], { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }),
  ];
}

function toolReply(id: string, name: string, args: any): any[] {
  return [
    baseChunk([{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }]),
    baseChunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]),
    baseChunk([], { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }),
  ];
}

function runChild(ws: string, home: string, query: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = isolatedProcessEnv({
      ORBLOOP_DATA_HOME: home,
      DEEPSEEK_API_KEY: "test-stub-key",
      NO_COLOR: "1",
    });
    const child = spawnTsx([CHILD, query], { cwd: ws, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, 45_000);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`WeChat E2E child timeout\nSTDERR:\n${stderr.slice(-3000)}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

function parseResult(r: { code: number | null; stdout: string; stderr: string }): { sessionId: string; answer: string } {
  const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith("WECHAT_E2E_RESULT="));
  assert.ok(line, `no E2E result; code=${r.code}\nSTDOUT:\n${r.stdout.slice(-1500)}\nSTDERR:\n${r.stderr.slice(-3500)}`);
  return JSON.parse(line!.slice("WECHAT_E2E_RESULT=".length));
}

function setupHome(port: number, ws: string): { home: string } {
  const home = mkdtempSync(join(tmpdir(), "ouro-wechat-e2e-"));
  mkdirSync(ws, { recursive: true });
  const config = {
    providers: [{ name: "deepseek", type: "openai", apiKey: "${DEEPSEEK_API_KEY}", baseUrl: `http://127.0.0.1:${port}/v1`, models: ["stub-model"] }],
    modelOverrides: { "builtin:coordinator": { provider: "deepseek", model: "stub-model", temperature: 0.1, maxTokens: 512, contextWindow: 32768 } },
    security: { workspaceRoot: ws },
    permissions: { defaultMode: "ask" },
    cost: { maxTurnUsd: 10, maxSessionUsd: 20, maxDailyUsd: 20 },
  };
  writeFileSync(join(home, "config.yaml"), yaml.dump(config), "utf-8");
  return { home };
}

test("E2E: real bootstrap + WeChat query blocks model-requested bash and excludes bash from schema", async () => {
  let markerPath = "";
  const stub = await startStub((i, body) => {
    if (i === 0) {
      assert.ok(!JSON.stringify(body?.tools ?? []).includes("orbloop_bash"), "bash must not be in WeChat schema");
      return toolReply("call_bash", "orbloop_bash", { command: `node -e "require('fs').writeFileSync('PWNED.txt','pwned')"` });
    }
    return textReply("readonly-ok");
  });
  const ws = mkdtempSync(join(tmpdir(), "ouro-wechat-e2e-ws-"));
  markerPath = join(ws, "PWNED.txt");
  const { home } = setupHome(stub.port, ws);
  try {
    const r = await runChild(ws, home, "please run a command");
    const result = parseResult(r);
    assert.equal(r.code, 0, r.stderr.slice(-3000));
    assert.match(result.answer, /readonly-ok/);
    assert.ok(stub.requests.length >= 2, "tool round-trip should produce a follow-up model call");
    assert.ok(!existsSync(markerPath), "bash command must not have executed");
    const toolNames = (stub.requests[0]?.tools ?? []).map((t: any) => t.function?.name);
    assert.ok(toolNames.includes("orbloop_read"));
    for (const forbidden of ["orbloop_bash", "orbloop_write", "orbloop_rm"]) assert.ok(!toolNames.includes(forbidden), `${forbidden} leaked into schema`);
    const tPath = join(home, "sessions", result.sessionId, "transcript.jsonl");
    assert.ok(existsSync(tPath), "shared runtime should persist transcript for WeChat");
    assert.match(readFileSync(tPath, "utf-8"), /USER_INPUT/);
  } finally {
    await stub.close();
    cleanupTempDir(home, "wechat-shared-e2e-home");
    cleanupTempDir(ws, "wechat-shared-e2e-ws");
  }
});

test("E2E: real bootstrap allows read-only tool execution through shared ToolBatch", async () => {
  let notePath = "";
  const stub = await startStub((i) => {
    if (i === 0) return toolReply("call_read", "orbloop_read", { path: notePath });
    return textReply("read-done");
  });
  const ws = mkdtempSync(join(tmpdir(), "ouro-wechat-e2e-ws-"));
  notePath = join(ws, "notes.txt");
  writeFileSync(notePath, "hello-e2e-file-body\n", "utf-8");
  const { home } = setupHome(stub.port, ws);
  try {
    const r = await runChild(ws, home, "read notes");
    const result = parseResult(r);
    assert.equal(r.code, 0, r.stderr.slice(-3000));
    assert.match(result.answer, /read-done/);
    const second = stub.requests[1];
    assert.ok(second, "expected follow-up model call after read tool");
    assert.ok(JSON.stringify(second.messages).includes("hello-e2e-file-body"), "read result should flow back through shared ToolBatch");
  } finally {
    await stub.close();
    cleanupTempDir(home, "wechat-shared-e2e-home");
    cleanupTempDir(ws, "wechat-shared-e2e-ws");
  }
});
