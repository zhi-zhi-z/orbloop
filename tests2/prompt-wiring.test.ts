// =============================================================================
// Prompt wiring through the real queryLoop (v1.25.12).
//
// The pure prompt-builder tests cover section composition; this file proves the
// REPL actually wires the dynamic inputs (tool-mode flags, workflow registry,
// one-shot resume flag) into the prompts sent to the provider.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-wire-"));

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

function makeProvider(captured: any[]) {
  return {
    call: (params: any) => {
      captured.push(params);
      return (async function* () { yield { type: "text_delta", delta: "done" }; })();
    },
  };
}

function resetSeam(sessionId: string): void {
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
  seam.setDeps({
    toolRegistry: emptyRegistry,
    toolExecutor: fakeExec,
    memoryStorage: fakeMem,
    workflowRegistry: null,
  });
  seam.state().autoLearnEnabled = false;
  seam.state().sessionAutoLearnEnabled = false;
}

const dynamicOf = (params: any): string =>
  String(params?.messages?.find((m: any) => typeof m.content === "string" && m.content.includes("DYNAMIC CONTEXT"))?.content ?? "");

test("real queryLoop sends the normal prompt with trust/section contract and without legacy catalogs", async () => {
  resetSeam("wire-normal");
  const captured: any[] = [];
  seam.setDeps({ provider: makeProvider(captured) });
  await seam.queryLoop("hello wire");
  const p = captured[0];
  assert.ok(p, "provider must be called");
  assert.match(p.systemPrompt, /TRUST & DATA/);
  assert.equal(p.systemPrompt.includes("## Available Tools"), false);
  assert.equal(p.systemPrompt.includes("NETWORK IN CHINA"), false);
  assert.equal(p.systemPrompt.includes("WINDOWS NOTES"), false);
  assert.equal(dynamicOf(p).includes("Recent Conversation"), false, "text history is not re-listed");
});

test("real autonomous queryLoop drops edit/plan/delegate/recipe/skill instructions", async () => {
  resetSeam("wire-auto");
  const captured: any[] = [];
  seam.setDeps({ provider: makeProvider(captured) });
  await seam.queryLoop("autonomous patrol", { source: "autonomous" });
  const p = captured[0];
  const sys = String(p?.systemPrompt ?? "");
  assert.match(sys, /AUTONOMOUS MODE/);
  assert.match(sys, /ONLY use these tools:/);
  for (const forbidden of ["orbloop_write", "orbloop_edit", "orbloop_bash", "orbloop_delegate", "orbloop_run_recipe", "orbloop_load_skill"]) {
    assert.equal(sys.includes(forbidden), false, `autonomous wire must not mention ${forbidden}`);
  }
});

test("real queryLoop injects installed recipes from the workflow registry as untrusted data", async () => {
  resetSeam("wire-recipes");
  seam.setDeps({
    workflowRegistry: {
      listAll: () => [{ definition: { trigger: "/review", description: "Review the diff before commit" } }],
    },
  });
  const captured: any[] = [];
  seam.setDeps({ provider: makeProvider(captured) });
  await seam.queryLoop("review my changes");
  const p = captured[0];
  const dyn = dynamicOf(p);
  assert.match(dyn, /## Available Recipes/);
  assert.match(dyn, /\[UNTRUSTED \(recipes\)\]/);
  assert.match(dyn, /\/review: Review the diff before commit/);
  assert.match(String(p.systemPrompt), /orbloop_run_recipe/);
});

test("resume notice is wired one-shot from real state, not from history length", async () => {
  resetSeam("wire-resume");
  const captured: any[] = [];
  seam.setDeps({ provider: makeProvider(captured) });
  seam.state().resumeNoticePending = true;
  await seam.queryLoop("welcome back");
  assert.match(dynamicOf(captured[0]), /This session was restored/);
  assert.equal(seam.state().resumeNoticePending, false, "the flag is consumed after the first prompt");

  await seam.queryLoop("next");
  const second = dynamicOf(captured[1]);
  assert.equal(second.includes("This session was restored"), false);
  assert.ok(seam.history().length > 4, "the conversation is long by now, but no false resume note");
});
