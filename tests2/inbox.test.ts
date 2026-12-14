// =============================================================================
// Inbox unit tests — cross-instance message passing.
// Run: npx tsx tests/inbox.test.ts
// Uses a temp dir via the rootDir override; never touches the real ~/.ouroboros.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox, noteKind, noteWakes, noteSurfaced, DEFAULT_READ_RETENTION_MS, type InboxMessage } from "../src/coordination/inbox.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ouro-inbox-"));
}

test("send() writes a full-field message into the target's inbox dir", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "phone" }, dir);
  const r = a.send("bbbb2222bbbb", "please check the build");
  assert.equal(r.ok, true);
  assert.ok(r.id);

  const raw = readFileSync(join(dir, "bbbb2222bbbb", "inbox", `${r.id}.json`), "utf-8");
  const msg = JSON.parse(raw) as InboxMessage;
  assert.equal(msg.id, r.id);
  assert.equal(msg.from.sessionId, "aaaa1111aaaa");
  assert.equal(msg.from.name, "alice");
  assert.equal(msg.from.device, "phone");
  assert.equal(msg.to, "bbbb2222bbbb");
  assert.equal(msg.text, "please check the build");
  assert.equal(msg.readAt, null);
  assert.ok(msg.sentAt > 0);
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("readOwnInbox returns unread once, then nothing after markRead", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  a.send("bbbb2222bbbb", "first");
  await sleep(5); // distinct sentAt so "oldest-first" is a real ordering
  a.send("bbbb2222bbbb", "second");
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);

  const unread = b.readOwnInbox(false);
  assert.equal(unread.length, 2);
  assert.equal(unread[0].text, "first"); // oldest-first
  assert.equal(unread[1].text, "second");

  assert.equal(b.countUnread(), 2);
  b.markAllRead();
  assert.equal(b.countUnread(), 0);
  assert.equal(b.readOwnInbox(true).length, 0);

  // messages still on disk (read, not deleted)
  const msgs = b.readOwnInbox(false);
  assert.equal(msgs.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("readOwnInbox(markRead=true) stamps readAt so the message surfaces exactly once", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  a.send("bbbb2222bbbb", "hello");
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);

  const seen = b.readOwnInbox(true);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].readAt !== null, "readAt must be stamped when markRead=true");
  // second call returns nothing — exactly-once surfacing
  assert.equal(b.readOwnInbox(true).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("pruneRead deletes old read messages, keeps unread and recent read; corrupt files are kept", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  const r1 = a.send("bbbb2222bbbb", "first");
  const r2 = a.send("bbbb2222bbbb", "second");
  const r3 = a.send("bbbb2222bbbb", "third");
  b.markMessageRead(r1.id!);
  b.markMessageRead(r2.id!);

  // Move the clock past the retention window: both read messages are old; unread r3 stays.
  const res = b.pruneRead(DEFAULT_READ_RETENTION_MS, Date.now() + DEFAULT_READ_RETENTION_MS + 1000);
  assert.equal(res.deleted, 2);
  assert.equal(res.kept, 1);
  assert.deepEqual(b.readOwnInbox(false).map((m) => m.text), ["third"]);

  const inboxDir = join(dir, "bbbb2222bbbb", "inbox");
  writeFileSync(join(inboxDir, "corrupt.json"), "{not json", "utf-8");
  const res2 = b.pruneRead(0, Date.now() + 10_000_000);
  assert.equal(res2.kept, 2, "unread + corrupt files are not deleted");
  assert.ok(existsSync(join(inboxDir, "corrupt.json")));
  rmSync(dir, { recursive: true, force: true });
});

test("kind: task/result/question wake; status/chat are non-waking; legacy defaults to task", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  a.send("bbbb2222bbbb", "do it", "task");
  a.send("bbbb2222bbbb", "50% done", "status");
  a.send("bbbb2222bbbb", "result body", "result");
  a.send("bbbb2222bbbb", "lol", "chat");
  const msgs = b.readOwnInbox(false);
  assert.deepEqual(
    msgs.map((m) => `${m.text}:${m.kind}`).sort(),
    ["do it:task", "50% done:status", "result body:result", "lol:chat"].sort(),
  );
  assert.equal(msgs.filter(noteWakes).length, 2, "only task + result may wake");
  assert.equal(msgs.filter((m) => noteWakes(m)).map((m) => m.kind).sort().join(","), "result,task");
  assert.equal(noteSurfaced({ kind: "chat" }), false, "chat is dropped even from a waking prompt");
  assert.equal(noteSurfaced({ kind: "status" }), true, "status stays visible as labeled background");
  assert.equal(noteSurfaced({ kind: "task" }), true);

  // hand-crafted legacy note without kind
  const inboxDir = join(dir, "bbbb2222bbbb", "inbox");
  writeFileSync(join(inboxDir, "legacy.json"), JSON.stringify({
    id: "legacy", from: { sessionId: "aaaa1111aaaa", name: "alice", device: "d" },
    to: "bbbb2222bbbb", text: "old note", sentAt: Date.now(), readAt: null,
  }), "utf-8");
  const legacy = b.readOwnInbox(false).find((m) => m.id === "legacy")!;
  assert.equal(noteKind(legacy), "task");
  assert.equal(noteWakes(legacy), true);

  // ask/reply default kinds are question/result
  const ask = a.sendAsk("bbbb2222bbbb", "which?");
  assert.ok(ask.thread);
  const reply = b.sendReply("aaaa1111aaaa", ask.thread!, "this one");
  assert.ok(reply.ok);
  const askMsg = b.readOwnInbox(false).find((m) => m.type === "ask")!;
  assert.equal(askMsg.kind, "question");
  rmSync(dir, { recursive: true, force: true });
});

test("path traversal targets are rejected", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  for (const evil of ["../x", "..", "x/y", "x..y", "../../../tmp", "aaa"]) {
    const r = a.send(evil, "boom");
    assert.equal(r.ok, false, `target "${evil}" must be rejected`);
    assert.ok(r.error);
  }
  // nothing written outside the sandbox: only the sender's own inbox dir exists
  const entries = readdirSync(dir);
  assert.deepEqual(entries, ["aaaa1111aaaa"]);
  rmSync(dir, { recursive: true, force: true });
});

test("sendAsk/sendReply carry type, thread and replyTo; awaitReply matches by thread", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "phone" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);

  const r = a.sendAsk("bbbb2222bbbb", "what line count?");
  assert.ok(r.ok && r.thread);

  // the ask file in B's inbox carries the protocol fields
  const msgs = b.readOwnInbox(false);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, "ask");
  assert.equal(msgs[0].thread, r.thread);
  assert.equal(msgs[0].replyTo, "aaaa1111aaaa");
  assert.equal(msgs[0].from.sessionId, "aaaa1111aaaa");

  // B replies on the same thread; A awaits it
  assert.ok(b.sendReply("aaaa1111aaaa", r.thread, "42 lines").ok);
  const reply = await a.awaitReply(r.thread, 2000, undefined, 20);
  assert.ok(reply);
  assert.equal(reply!.text, "42 lines");

  // reply was consumed (marked read) — not surfaced again
  assert.equal(a.readOwnInbox(false).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("nextUnreadAsk returns the oldest unread ask, ignoring notes/replies/read ones", () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  a.send("bbbb2222bbbb", "note first"); // note — ignored
  const ask1 = a.sendAsk("bbbb2222bbbb", "q1");
  a.sendReply("bbbb2222bbbb", "some-thread", "reply — ignored");
  assert.ok(ask1.thread);
  assert.equal(b.nextUnreadAsk()!.thread, ask1.thread);

  // claim ask1; a second ask surfaces next
  const claim = b.nextUnreadAsk()!;
  assert.equal(claim.id, b.nextUnreadAsk()!.id, "must not self-consume");
  b.markMessageRead(claim.id);
  const ask2 = a.sendAsk("bbbb2222bbbb", "q2");
  assert.ok(ask2.thread);
  assert.equal(b.nextUnreadAsk()!.thread, ask2.thread);
  rmSync(dir, { recursive: true, force: true });
});

test("awaitReply ignores other threads, times out with null, aborts on isAborted", async () => {
  const dir = tempDir();
  const a = new Inbox({ sessionId: "aaaa1111aaaa", name: "alice", device: "test-dev" }, dir);
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  const r = a.sendAsk("bbbb2222bbbb", "q");
  assert.ok(r.thread);

  // a reply on a DIFFERENT thread must not be matched
  b.sendReply("aaaa1111aaaa", "other-thread", "wrong");
  const timedOut = await a.awaitReply(r.thread, 120, undefined, 20);
  assert.equal(timedOut, null);
  // the wrong reply is still unread in A (not consumed)
  assert.equal(a.readOwnInbox(false).length, 1);

  // the correct reply then matches
  b.sendReply("aaaa1111aaaa", r.thread, "right");
  const got = await a.awaitReply(r.thread, 2000, undefined, 20);
  assert.ok(got);
  assert.equal(got!.text, "right");

  // abort: isAborted() flips true mid-poll → returns null quickly
  let aborted = false;
  setTimeout(() => { aborted = true; }, 50);
  const start = Date.now();
  const a2 = await a.awaitReply("never-arrives", 5000, () => aborted, 10);
  assert.equal(a2, null);
  assert.ok(Date.now() - start < 2000, "must abort before the 5s timeout");
  rmSync(dir, { recursive: true, force: true });
});

test("readOwnInbox trusts the FILENAME over a mismatched content id (messagePath must never 404)", () => {
  const dir = tempDir();
  const b = new Inbox({ sessionId: "bbbb2222bbbb", name: "bob", device: "test-dev" }, dir);
  // Hand-craft a file whose content id disagrees with its filename — simulates
  // an externally rewritten inbox file.
  const inboxDir = join(dir, "bbbb2222bbbb", "inbox");
  const realName = "real-file-name-123";
  const forged = {
    id: "forged-content-id-999",
    from: { sessionId: "aaaa1111aaaa", name: "alice", device: "d" },
    to: "bbbb2222bbbb",
    text: "hello",
    sentAt: Date.now(),
    readAt: null,
  };
  mkdirSync(inboxDir, { recursive: true });
  writeFileSync(join(inboxDir, `${realName}.json`), JSON.stringify(forged), "utf-8");

  const unread = b.readOwnInbox(false);
  assert.equal(unread.length, 1);
  assert.equal(unread[0].id, realName, "id must come from the filename, not file content");
  // messagePath with that id resolves to the file that actually exists.
  assert.ok(existsSync(b.messagePath(unread[0].id)), "messagePath must point at a real file");
  rmSync(dir, { recursive: true, force: true });
});
