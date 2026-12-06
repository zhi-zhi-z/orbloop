// =============================================================================
// ContextAssembler tests — the four-step injection order that the CLI's
// context/assembler.ts is responsible for:
//   1. system prompt (contract + CLAUDE.md rules, merge strategy applies)
//   2. shared project context
//   3. conversation history
//   4. active task state
//
// The original CLI had no dedicated test file for this module; this one was
// written to fill that gap while building tests2/.
//
// Run: npx tsx --test tests2/assembler.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { ContextAssembler, type AssemblySources } from "../src/context/assembler.js";
import type { AgentContract } from "../src/types/agents.js";
import type { UnifiedMessage } from "../src/types/context.js";
import type { TaskEntry } from "../src/types/orchestration.js";

function makeContract(name = "worker"): AgentContract {
  return {
    identity: {
      source: "builtin",
      name,
      version: "v1",
      displayName: name,
      description: "",
    },
    type: "Worker",
    capabilities: {
      canReadFiles: true,
      canWriteFiles: false,
      canExecuteBash: false,
      canDelegate: false,
      canModifyContext: false,
      providedTools: [],
      domainTags: [],
    },
    contextPolicy: { level: "clean" },
    systemPrompt: "SYSTEM-PROMPT",
  };
}

function historyMessage(content: string): UnifiedMessage {
  return {
    role: "user",
    content,
    agentId: "user",
    intent: "none",
    causalChainId: "c1",
    timestamp: 1,
    private: false,
  };
}

function makeSources(over: Partial<AssemblySources> = {}): AssemblySources {
  return {
    systemPrompt: "SYSTEM-PROMPT",
    claudeMdRules: ["RULE-A", "RULE-B"],
    projectContext: ["PROJ-1", "PROJ-2"],
    conversationHistory: [historyMessage("HISTORY")],
    activeTasks: [
      {
        taskId: "t1",
        description: "do the thing",
        status: "active",
        expectedDeliverable: "generic",
        createdAt: 1,
      } satisfies TaskEntry,
    ],
    sharedState: {},
    ...over,
  };
}

test("assemble: strict 4-step order (system → project → history → tasks)", () => {
  const asm = new ContextAssembler();
  const msgs = asm.assemble(makeContract(), makeSources());

  assert.equal(msgs.length, 4, "four sections");
  assert.match(String(msgs[0].content), /SYSTEM-PROMPT/);
  assert.match(String(msgs[0].content), /RULE-A/, "CLAUDE.md rules join the system prompt");
  assert.match(String(msgs[1].content), /^\[Project Context\]/);
  assert.match(String(msgs[1].content), /PROJ-1/);
  assert.equal(msgs[2].content, "HISTORY", "history is passed through in place");
  assert.match(String(msgs[3].content), /^\[Active Tasks\]/);
  assert.match(String(msgs[3].content), /\[active\] t1: do the thing/);
});

test("assemble: merge strategy append vs prepend vs override", () => {
  const contract = makeContract("append-agent");
  const asm = new ContextAssembler();
  const appended = String(asm.assemble(contract, makeSources(), "append")[0].content);
  assert.ok(
    appended.indexOf("SYSTEM-PROMPT") < appended.indexOf("RULE-A"),
    "append: contract prompt comes first",
  );

  asm.invalidate();
  const prepended = String(asm.assemble(contract, makeSources(), "prepend")[0].content);
  assert.ok(
    prepended.indexOf("RULE-A") < prepended.indexOf("SYSTEM-PROMPT"),
    "prepend: rules come first",
  );

  asm.invalidate();
  const overridden = String(asm.assemble(contract, makeSources(), "override")[0].content);
  assert.ok(overridden.includes("RULE-A"), "override keeps rules");
  assert.ok(!overridden.includes("SYSTEM-PROMPT"), "override drops the contract prompt when rules exist");
});

test("assemble: omits empty optional sections", () => {
  const asm = new ContextAssembler();
  const msgs = asm.assemble(
    makeContract("sparse"),
    makeSources({ projectContext: [], activeTasks: [] }),
  );
  assert.equal(msgs.length, 2, "system + history only");
  assert.equal(msgs[1].content, "HISTORY");
});

test("assemble: cached until invalidate(), then reflects new sources", () => {
  const asm = new ContextAssembler();
  const contract = makeContract("cache-agent");
  const first = asm.assemble(contract, makeSources());

  const again = asm.assemble(contract, makeSources({ projectContext: ["SHOULD-NOT-APPEAR"] }));
  assert.equal(again, first, "same agent + version returns the cached array");

  asm.invalidate();
  const refreshed = asm.assemble(contract, makeSources({ projectContext: ["FRESH-PROJ"] }));
  assert.match(String(refreshed[1].content), /FRESH-PROJ/, "invalidate() drops the cache");
  assert.ok(!String(refreshed[1].content).includes("SHOULD-NOT-APPEAR"));
});
