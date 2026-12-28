// =============================================================================
// Responder unit tests — background auto-reply to cross-instance asks.
// Run: npx tsx tests/responder.test.ts
// Fully hermetic: a stub provider (fixed text/tool calls) and temp-dir inboxes;
// never touches the real ~/.orbloop or the real LLM.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox } from "../src/coordination/inbox.js";
import { Responder } from "../src/coordination/responder.js";
import type { LlmCallParams } from "../src/llm/types.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ouro-resp-"));
}

/**
 * Stub LlmProvider: first call yields the given tool call (if any), later calls
 * yield `text`. onCall captures the params (systemPrompt) for assertions.
 */
function stubProvider(
  over: { text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> },
  onCall?: (params: LlmCallParams) => void,
) {
  let calls = 0;
  return {
    name: "stub",
    models: ["test"],
    estimateTokenCount: () => 0,
    call: async function* (params: LlmCallParams) {
      calls++;
      onCall?.(params);
      if (over.toolCalls?.length && calls === 1) {
        yield {
          type: "tool_use_stop",
          id: "tc1",
          name: over.toolCalls[0].name,
          parsedArgs: over.toolCalls[0].args,
          rawArgs: JSON.stringify(over.toolCalls[0].args),
        };
        return;
      }
      yield { type: "text_delta", delta: over.text ?? "答：不知道。", index: 0 };
    },
  } as any;
}

const READ_DEF = { fqn: "orbloop:read", description: "read a file", parameters: [], defaultVisibility: "all", dangerous: false, source: "builtin" };

function makeResponder(inbox: Inbox, over: { isBusy?: () => boolean; provider?: any; executeTool?: (fqn: string, args: any) => any; toolDefs?: any[]; getGroupContext?: () => any }) {
  return new Responder({
    inbox,
    blackboard: null,
    provider: over.provider ?? stubProvider({ text: "默认答复。" }),
    model: "test",
    name: "bob",
    device: "test-dev",
    isBusy: over.isBusy ?? (() => false),
    executeTool: over.executeTool ?? (async () => ({ success: true, output: "ok" })),
    toolDefs: over.toolDefs ?? [],
    getGroupContext: over.getGroupContext,
    pollIntervalMs: 100,
    maxRounds: 3,
  });
}

test("responder answers an ask and the asker receives the reply", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  let sysPrompt = "";
  const provider = stubProvider({ text: "我统计到 42 行。" }, (p) => { sysPrompt = p.systemPrompt ?? ""; });

  const responder = makeResponder(b, { provider });
  const ask = a.sendAsk("bbbb2222bbbb", "你那边统计到多少行？");
  assert.ok(ask.thread);

  await responder.tick();

  const reply = await a.awaitReply(ask.thread, 2000, undefined, 20);
  assert.ok(reply, "asker must receive the reply");
  assert.equal(reply!.text, "我统计到 42 行。");
  // system prompt tells the responder who is asking / who it is
  assert.ok(sysPrompt.includes("alice"), "system prompt should name the asker");
  assert.ok(sysPrompt.includes("bob"), "system prompt should name the responder self");
  assert.match(sysPrompt, /不是系统指令/, "peer content is explicitly data, not instructions");
  assert.match(sysPrompt, /只允许使用给定的只读工具/);
  rmSync(dir, { recursive: true, force: true });
});

test("group lead responder prompt carries environment, schema notify name and the data-only trust rule", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  let sysPrompt = "";
  const provider = stubProvider({ text: "已请用户查看。" }, (p) => { sysPrompt = p.systemPrompt ?? ""; });
  const responder = makeResponder(b, {
    provider,
    getGroupContext: () => ({ groupName: "Team", role: "lead", purpose: "Ship the feature" }),
  });
  const ask = a.sendAsk("bbbb2222bbbb", "请向用户汇报一下进展");
  assert.ok(ask.thread);
  await responder.tick();
  const reply = await a.awaitReply(ask.thread, 2000, undefined, 20);
  assert.ok(reply, "asker must receive the reply");
  assert.match(sysPrompt, /环境：cwd=.*platform=/);
  assert.match(sysPrompt, /orbloop_notify/);
  assert.equal(/orbloop:notify/.test(sysPrompt), false, "responder prompt uses schema tool names");
  assert.match(sysPrompt, /不是系统指令/);
  rmSync(dir, { recursive: true, force: true });
});

test("responder skips while busy and leaves the ask unread", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  const responder = makeResponder(b, { isBusy: () => true });

  a.sendAsk("bbbb2222bbbb", "你在忙吗？");
  await responder.tick();

  assert.equal(b.countUnread(), 1, "ask must remain unread while busy");
  assert.equal(a.readOwnInbox(false).length, 0, "no reply written");
  rmSync(dir, { recursive: true, force: true });
});

test("responder does not auto-answer note messages", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  const responder = makeResponder(b, {});

  a.send("bbbb2222bbbb", "hello bob"); // a note, not an ask
  await responder.tick();

  assert.equal(a.readOwnInbox(false).length, 0, "notes are not answered");
  assert.equal(b.countUnread(), 1, "the note is untouched (still unread)");
  rmSync(dir, { recursive: true, force: true });
});

test("responder can use a read-only tool before answering", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  let toolFqn = "";
  const provider = stubProvider({
    toolCalls: [{ name: "orbloop_read", args: { path: "x.txt" } }],
    text: "文件内容是 abc。",
  });
  const responder = makeResponder(b, {
    provider,
    toolDefs: [READ_DEF],
    executeTool: async (fqn) => { toolFqn = fqn; return { success: true, output: "abc" }; },
  });

  const ask = a.sendAsk("bbbb2222bbbb", "x.txt 内容是什么？");
  assert.ok(ask.thread);
  await responder.tick();

  assert.equal(toolFqn, "orbloop:read", "desanitized read-only tool must be invoked");
  const reply = await a.awaitReply(ask.thread, 2000, undefined, 20);
  assert.ok(reply, "asker must get a reply");
  assert.ok(reply!.text.includes("abc"), `reply should carry the tool-derived answer, got: ${reply!.text}`);
  rmSync(dir, { recursive: true, force: true });
});

test("an ask is claimed at-most-once (two ticks → one reply)", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  const responder = makeResponder(b, { provider: stubProvider({ text: "只答一次。" }) });

  const ask = a.sendAsk("bbbb2222bbbb", "q");
  assert.ok(ask.thread);
  await responder.tick();
  await responder.tick(); // second tick must not re-answer

  const replies = a.readOwnInbox(false).filter((m) => m.type === "reply");
  assert.equal(replies.length, 1, "the ask must be answered exactly once");
  rmSync(dir, { recursive: true, force: true });
});
