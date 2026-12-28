// =============================================================================
// Golden prompt fixture for Phase 2 (prompt extraction).
//
// Locks the exact system prompt + normalized dynamic block/messages for three
// deterministic scenarios BEFORE extracting the prompt builder. After the move,
// the same fixture must still match byte-for-byte. Update only intentionally:
//   UPDATE_PROMPT_FIXTURE=1 npx tsx --test tests2/prompt-golden.test.ts
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-golden-"));

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

const FIXTURE = join(REPO_ROOT, "tests2", "fixtures", "turn-prompt-golden.json");
const TIME_RE = /Current time: [^\n]+/g;

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

function resetSeam(sessionId: string) {
  seam.resetHistory();
  seam.setSessionId(sessionId);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setDeps({ toolRegistry: emptyRegistry, toolExecutor: fakeExec, memoryStorage: fakeMem });
}

function captureProvider(captured: any[]) {
  const provider = {
    call: (params: any) => {
      captured.push(params);
      return (async function* () { yield { type: "text_delta", delta: "done" }; })();
    },
  };
  seam.setDeps({ provider });
}

function normalizeContent(content: string): string {
  // Observed environment facts (absolute roots, OS, shell binary) differ per
  // machine/runner but are still asserted structurally by
  // environment-context.test.ts; the golden only locks the prompt assembly.
  return content
    .replace(TIME_RE, "Current time: <TIME>")
    .replaceAll(REPO_ROOT, "<REPO>")
    .replaceAll(homedir(), "<HOME>")
    .replaceAll(tmpdir(), "<TMP>")
    .replace(/^platform: .*$/gm, "platform: <PLATFORM>")
    .replace(/^shell: .*$/gm, "shell: <SHELL>");
}

function normalize(params: any) {
  return {
    systemPrompt: String(params.systemPrompt),
    messages: (params.messages ?? []).map((m: any) => ({
      role: m.role,
      content: typeof m.content === "string" ? normalizeContent(m.content) : m.content,
    })),
  };
}

async function capturePlain(): Promise<any> {
  resetSeam("golden-plain");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("task alpha");
  return { plain: normalize(captured[0]) };
}

async function captureSecondTurn(): Promise<any> {
  resetSeam("golden-second");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("task alpha");
  await seam.queryLoop("继续");
  return { first: normalize(captured[0]), second: normalize(captured[1]) };
}

async function captureAutonomous(): Promise<any> {
  resetSeam("golden-auto");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("autonomous patrol", { source: "autonomous" });
  return { autonomous: normalize(captured[0]) };
}

test("golden prompt snapshot matches the extracted prompt builder byte-for-byte", async () => {
  const actual = {
    ...(await capturePlain()),
    ...(await captureSecondTurn()),
    ...(await captureAutonomous()),
  };
  if (process.env.UPDATE_PROMPT_FIXTURE === "1") {
    writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n", "utf-8");
    return;
  }
  assert.ok(existsSync(FIXTURE), `missing prompt fixture: ${FIXTURE}`);
  const expected = JSON.parse(readFileSync(FIXTURE, "utf-8"));
  assert.deepEqual(actual, expected, "prompt output changed — this must be an intentional, separately-tested behavior change");
});
