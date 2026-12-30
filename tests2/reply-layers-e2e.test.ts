// =============================================================================
// Reply layers E2E — a REAL REPL turn against a local OpenAI-compatible stub.
//
// This is the whole point of the change, so it is checked end to end instead of
// only in the unit modules: one turn must show three visually separate layers
//   1. the user's line          `◇ You > …`
//   2. the model's reply        `● …` on its first line only
//   3. system output            a blank line, then `  · turn: …`, `  Saved …`
// and the reply's later lines / code fences must keep their bytes.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";

import { REPO_ROOT, spawnTsx } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const BODY = "第一段说明。\n```sh\nnpm start\n```";

/** Minimal SSE stub: one text reply per request, no tool call, with usage. */
async function startStub(bodies: readonly string[] = [BODY]): Promise<{ port: number; close: () => Promise<void> }> {
  let served = 0;
  const chunk = (choices: any[], usage?: any) => ({
    id: "chatcmpl-layers", object: "chat.completion.chunk", created: 1, model: "stub-model",
    choices, ...(usage ? { usage } : {}),
  });
  const server: Server = createServer((req, res) => {
    req.on("data", () => { /* body ignored */ });
    req.on("end", () => {
      const body = bodies[Math.min(served++, bodies.length - 1)];
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const out = [
        chunk([{ index: 0, delta: { role: "assistant", content: body }, finish_reason: null }]),
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
        chunk([], { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
      ];
      for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function writeProjectConfig(ws: string, port: number): void {
  mkdirSync(join(ws, ".orbloop"), { recursive: true });
  const config = {
    providers: [{ name: "deepseek", type: "openai", apiKey: "${DEEPSEEK_API_KEY}", baseUrl: `http://127.0.0.1:${port}/v1`, models: ["stub-model"] }],
    modelOverrides: { "builtin:coordinator": { provider: "deepseek", model: "stub-model", temperature: 0.1, maxTokens: 512, contextWindow: 32768 } },
    security: { workspaceRoot: ws },
    permissions: { defaultMode: "ask" },
    // No session-end summary call: this test is about the screen, not recipes.
    recipes: { autoLearn: false, sessionAutoLearn: false },
    cost: { maxTurnUsd: 10, maxSessionUsd: 20, maxDailyUsd: 20 },
  };
  writeFileSync(join(ws, ".orbloop", "config.yaml"), yaml.dump(config), "utf-8");
}

test("a real REPL turn keeps user line, reply and system output in three visual layers", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-layers-e2e-"));
  const ws = join(root, "ws");
  const stub = await startStub();
  mkdirSync(ws, { recursive: true });
  writeProjectConfig(ws, stub.port);

  const child = spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
    cwd: ws,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: join(root, "data"),
      DEEPSEEK_API_KEY: "test-stub-key",
      NO_COLOR: "1",
      // Pin the glyph tier to `unicode` on both platforms: this test reads the
      // solid mark, not the tier probe (which answer-mark.test.ts pins).
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d: Buffer | string) => { out += stripAnsi(String(d)); });
  child.stderr?.on("data", (d: Buffer | string) => { err += stripAnsi(String(d)); });

  try {
    const started = Date.now();
    while (Date.now() - started < 90_000 && !/You\s*>/.test(out)) await new Promise((r) => setTimeout(r, 150));
    assert.match(out, /◇\s*You\s*>/, `REPL never reached its prompt\nSTDOUT:\n${out}\nSTDERR:\n${err.slice(-2000)}`);

    child.stdin?.write("explain this project\n");
    const deadline = Date.now() + 90_000;
    // The stats line and the save line are separate writes: wait for both, or the
    // assertions below race the tail of the turn (visible under c8's slowdown).
    while (Date.now() < deadline && !(/turn: \d+ tokens/.test(out) && /Saved · orbloop continue/.test(out))) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.match(out, /turn: \d+ tokens/, `the turn's stats never arrived\nSTDOUT:\n${out}\nSTDERR:\n${err.slice(-2000)}`);

    // Layer 1 → 2: the reply starts on its own line with the solid mark.
    assert.match(out, /\n● 第一段说明。/, "the reply's first line must start with the solid mark");
    assert.equal(out.split("● ").length - 1, 1, "exactly one mark per reply");
    // The mark is on the FIRST line only: the fence and its content keep their bytes.
    assert.equal(out.includes("● ```sh"), false, "no mark on a later line");
    assert.ok(out.includes("\n```sh\nnpm start\n```"), "the code block is byte-identical and copyable");
    // Layer 2 → 3: exactly one blank line, then the stats block with its prefix.
    assert.match(out, /\n\n {2}· turn: \d+ tokens\n/, "system output is separated from the reply by one blank line");
    assert.match(out, /\n {2}Saved · orbloop continue /, "the save line is a system line too (indent, no doubled dot)");
    assert.equal(out.includes("⧗"), false, "the old stats glyph is gone from the turn tail");
    assert.equal(out.includes("[orbloop:error]"), false, `a clean turn prints no error line\nSTDERR:\n${err.slice(-1500)}`);

    child.stdin?.end();
    const exited = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 60_000);
      child.on("close", (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exited, 0, `REPL must exit cleanly on EOF\nSTDOUT:\n${out.slice(-1500)}\nSTDERR:\n${err.slice(-1500)}`);
  } finally {
    await stopChild(child);
    await stub.close();
    cleanupTempDir(root, "reply-layers-e2e");
  }
});

// 空回复（只有空白）不是一个回答：它不能抢占「模型」这一层。第一次只回三个空格，
// 循环按空回复纠偏重试，第二次才给正文 —— 全程只能有一个 `●`，而且必须属于正文。
test("a whitespace-only reply takes no mark and still leaves system output on its own block", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-layers-empty-"));
  const ws = join(root, "ws");
  const stub = await startStub(["   ", BODY]);
  mkdirSync(ws, { recursive: true });
  writeProjectConfig(ws, stub.port);

  const child = spawnTsx([join(REPO_ROOT, "src", "repl.ts")], {
    cwd: ws,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: join(root, "data"),
      DEEPSEEK_API_KEY: "test-stub-key",
      NO_COLOR: "1",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d: Buffer | string) => { out += stripAnsi(String(d)); });
  child.stderr?.on("data", (d: Buffer | string) => { err += stripAnsi(String(d)); });

  try {
    const started = Date.now();
    while (Date.now() - started < 90_000 && !/You\s*>/.test(out)) await new Promise((r) => setTimeout(r, 150));
    assert.match(out, /◇\s*You\s*>/, `REPL never reached its prompt\nSTDOUT:\n${out}\nSTDERR:\n${err.slice(-2000)}`);

    child.stdin?.write("say something\n");
    const deadline = Date.now() + 90_000;
    // Two model calls, so two stats lines: the empty step's and the retry's.
    const statsSoFar = () => (out.match(/· turn: \d+ tokens/g) ?? []).length;
    while (Date.now() < deadline && statsSoFar() < 2) await new Promise((r) => setTimeout(r, 150));
    assert.equal(statsSoFar() >= 2, true, `the turn's stats never arrived\nSTDOUT:\n${out}\nSTDERR:\n${err.slice(-2000)}`);

    // The whitespace reply kept its own bytes, with nothing in front of them.
    assert.match(out, /\n {3}\n/, `the whitespace reply is preserved as sent\nSTDOUT:\n${out}`);
    // It is an empty completion, and that notice is a system line: one blank
    // line in front of the system block, then indent + severity glyph.
    assert.match(out, /\n\n {2}· turn: \d+ tokens\n {2}⚠ Empty completion 1\/3/, `the empty-completion notice is a system line\nSTDOUT:\n${out}`);
    assert.equal(/\n\n\n {2}· turn:/.test(out), false, "exactly one blank line, not two");
    // Only the real reply carries the mark, and only on its first line.
    assert.equal(out.split("● ").length - 1, 1, `exactly one mark per turn\nSTDOUT:\n${out}`);
    assert.match(out, /\n● 第一段说明。/, "the mark belongs to the retry that actually had text");
    assert.equal(out.slice(0, out.indexOf("Empty completion")).includes("●"), false, "the whitespace reply printed no mark");

    child.stdin?.end();
    const exited = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 60_000);
      child.on("close", (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exited, 0, `REPL must exit cleanly on EOF\nSTDOUT:\n${out.slice(-1500)}\nSTDERR:\n${err.slice(-1500)}`);
  } finally {
    await stopChild(child);
    await stub.close();
    cleanupTempDir(root, "reply-layers-e2e-empty");
  }
});
