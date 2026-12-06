import assert from "node:assert/strict";
import { test } from "./harness.js";
import { ContextAssembler } from "../src/context/assembler.js";

const contract = (policy: any) => ({
  identity: { source: "test", name: "a", version: "v1", displayName: "a", description: "" },
  type: "Specialist",
  contextPolicy: policy,
}) as any;

const history = Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `m${i + 1}`, agentId: "u" } as any));

function sources(prompt: string) {
  return {
    systemPrompt: prompt,
    claudeMdRules: [],
    projectContext: [],
    conversationHistory: history,
    activeTasks: [],
    sharedState: {},
  };
}

test("snapshot policy injects only the last maxSnapshotMessages turns", () => {
  const asm = new ContextAssembler();
  const out = asm.assemble(contract({ level: "snapshot", maxSnapshotMessages: 3 }), sources("sys"));
  assert.equal(out.length, 4, "system + 3 history messages");
  assert.equal(out[0].content, "sys");
  assert.equal(out.at(-1)!.content, "m20");
  assert.equal(out[1].content, "m18");
});

test("none injects no history; clean keeps recent history and swaps in cleanSystemPrompt", () => {
  const a = new ContextAssembler().assemble(contract({ level: "none" }), sources("sys"));
  assert.equal(a.length, 1);

  const b = new ContextAssembler().assemble(contract({ level: "clean", cleanSystemPrompt: "clean prompt" }), sources("sys"));
  assert.equal(b.length, 11, "system + last 10 history messages");
  assert.equal(b[0].content, "clean prompt");
  assert.equal(b[1].content, "m11");
  assert.equal(b.at(-1)!.content, "m20");
});

test("system messages keep the agentId field (it used to be dropped)", () => {
  const out = new ContextAssembler().assemble(contract({ level: "snapshot" }), sources("sys"));
  assert.equal(out[0].agentId, "framework");
});
