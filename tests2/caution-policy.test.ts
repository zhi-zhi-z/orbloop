// v1.6 caution policy: refined caution patterns + confirm-by-default enforcement.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashSandbox } from "../src/virtualization/bash-sandbox.js";
import { getCautionPolicy, normalizeCautionPolicy, cautionRequiresExplicitApproval } from "../src/security/caution-policy.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-caution-"));
process.env.OUROBOROS_DATA_HOME = HOME;

await import("../src/repl.js");
const seam = (globalThis as any).__ouroborosTest;
const { setBashClassifier } = await import("../src/tools/builtin-tools.js");

test("caution policy defaults to confirm; env overrides; invalid falls back", () => {
  assert.equal(normalizeCautionPolicy(undefined), "confirm");
  assert.equal(normalizeCautionPolicy("bogus"), "confirm");
  assert.equal(normalizeCautionPolicy("warn"), "warn");
  assert.equal(getCautionPolicy(undefined, {}), "confirm");
  assert.equal(getCautionPolicy("warn", {}), "warn");
  assert.equal(getCautionPolicy("warn", { OUROBOROS_CAUTION_POLICY: "block" }), "block");
  assert.equal(getCautionPolicy("block", { OUROBOROS_CAUTION_POLICY: "bogus" }), "confirm");
  assert.equal(cautionRequiresExplicitApproval("confirm"), true);
  assert.equal(cautionRequiresExplicitApproval("block"), true);
  assert.equal(cautionRequiresExplicitApproval("warn"), false);
});

test("caution patterns: redirects are safe; destructive publish/delete/clean are caution", () => {
  const sb = new BashSandbox(process.cwd());
  assert.equal(sb.classifyCommand("echo hi > out.txt").class, "safe", "ordinary redirection must not prompt");
  assert.equal(sb.classifyCommand("echo hi").class, "safe");
  for (const cmd of ["docker rm -f web", "npm publish", "pnpm publish --access public", "git clean -fdx", "git branch -D feature", "rm -rf build"]) {
    assert.equal(sb.classifyCommand(cmd).class, "caution", cmd);
  }
  for (const cmd of ["rm -rf /", "git push --force origin main", "sudo ls"]) {
    assert.equal(sb.classifyCommand(cmd).class, "dangerous", cmd);
  }
});

function setupLoop(provider: any, executed: { n: number }) {
  seam.resetHistory();
  seam.setSessionId("caution-test");
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setDeps({
    provider,
    toolRegistry: { listAll: () => [], resolve: (fqn: string) => ({ fqn, dangerous: fqn === "ouroboros:bash" }) },
    toolExecutor: { execute: async () => { executed.n++; return { success: true, output: "published" }; } },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
}

function publishProvider(counter: { calls: number }) {
  return {
    call: () => {
      counter.calls++;
      return (async function* () {
        if (counter.calls === 1) {
          yield { type: "tool_use_stop", id: "t1", name: "ouroboros:bash", parsedArgs: { command: "npm publish" } };
          yield { type: "usage", totalTokens: 5, promptTokens: 4, completionTokens: 1 };
        } else {
          yield { type: "text_delta", delta: "done" };
          yield { type: "usage", totalTokens: 5, promptTokens: 4, completionTokens: 1 };
        }
      })();
    },
  };
}

test("confirm (default): caution is NOT auto-allowed by bypass in non-interactive mode", async () => {
  const old = process.env.OUROBOROS_CAUTION_POLICY;
  delete process.env.OUROBOROS_CAUTION_POLICY;
  setBashClassifier((cmd) => new BashSandbox(process.cwd()).classifyCommand(cmd));
  try {
    seam.setPermissionMode("bypass");
    const executed = { n: 0 };
    const counter = { calls: 0 };
    setupLoop(publishProvider(counter), executed);
    await seam.queryLoop("publish the package");
    assert.equal(executed.n, 0, "caution command must not run under bypass without explicit approval");
  } finally {
    setBashClassifier(null);
    seam.setPermissionMode("ask");
    if (old === undefined) delete process.env.OUROBOROS_CAUTION_POLICY; else process.env.OUROBOROS_CAUTION_POLICY = old;
  }
});

test("warn: legacy behavior auto-allows caution in bypass; block denies", async () => {
  const old = process.env.OUROBOROS_CAUTION_POLICY;
  setBashClassifier((cmd) => new BashSandbox(process.cwd()).classifyCommand(cmd));
  try {
    process.env.OUROBOROS_CAUTION_POLICY = "warn";
    seam.setPermissionMode("bypass");
    const executedWarn = { n: 0 };
    setupLoop(publishProvider({ calls: 0 }), executedWarn);
    await seam.queryLoop("publish with warn");
    assert.equal(executedWarn.n, 1, "warn keeps old bypass auto-allow");

    process.env.OUROBOROS_CAUTION_POLICY = "block";
    seam.setPermissionMode("bypass");
    const executedBlock = { n: 0 };
    setupLoop(publishProvider({ calls: 0 }), executedBlock);
    await seam.queryLoop("publish blocked");
    assert.equal(executedBlock.n, 0, "block hard-denies even in bypass");
  } finally {
    setBashClassifier(null);
    seam.setPermissionMode("ask");
    if (old === undefined) delete process.env.OUROBOROS_CAUTION_POLICY; else process.env.OUROBOROS_CAUTION_POLICY = old;
  }
});
