// Engine API integration tests (moved engine* surface): real filesystem/service
// implementations where possible, isolated data home + temp workspace.
process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve, parse } from "node:path";
import { dataPath } from "../src/data-home.js";
import { CheckpointManager } from "../src/session/checkpoint.js";
import { TranscriptWriter } from "../src/session/transcript.js";
import { MemoryStorage } from "../src/memory/storage.js";
import { WorkflowRegistry } from "../src/workflows/registry.js";
import { JitPermissionManager } from "../src/security/jit-permissions.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-engine-api-"));
process.env.ORBLOOP_DATA_HOME = HOME;
const cwdBefore = process.cwd();
const tempDirs: string[] = [HOME];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam exposed");
const api = await import("../src/engine/api.js");
const state = (): any => seam.state();
const reset = (): any => { const s = seam.resetRuntimeState(); s.services.config = { security: {}, permissions: {} }; return s; };

test.after(() => {
  try { process.chdir(cwdBefore); } catch {}
  for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
});

test("engine/api.ts loads and engine* moved functions remain callable", () => {
  reset();
  state().coordCtxWin = 100;
  state().todoList = [{ id: 1, content: "do the thing", status: "pending" }];
  assert.equal(typeof api.engineGetWorkspace().root, "string");
  const occ = api.engineContextOccupancy();
  assert.equal(occ.ctxWin, 100);
  assert.equal(occ.ctxUsage, 0);
  state().conversationHistory = [{ role: "user", content: "hello world" } as any];
  const occ2 = api.engineContextOccupancy();
  assert.ok(occ2.ctxUsage > 0 && occ2.ctxUsage <= 1);
  assert.equal(state().ctxUsage, occ2.ctxUsage, "occupancy syncs runtime ctxUsage");
  const tree = api.engineTaskTree();
  assert.equal(tree.sessionId, state().sessionId);
  assert.equal(tree.live, true);
  assert.equal(tree.plan[0].content, "do the thing");
  assert.deepEqual(api.engineListInstances(), []);
  assert.ok(Array.isArray(api.engineListWorkflows()));
  assert.ok(Array.isArray(api.engineSessionFiles()));
});

test("engine/api.ts has no runtime import of repl; repl injects the context", () => {
  const src = readFileSync(new URL("../src/engine/api.ts", import.meta.url), "utf-8");
  assert.ok(!/from\s+["']\.\.\/repl\.js["']/.test(src), "api must not import repl at runtime");
  assert.match(src, /configureEngineApi/);
});

test("engineCheckWorkspace: validates a candidate without switching the active root", () => {
  reset();
  const ws = tmp("ouro-ws-");
  const before = api.engineGetWorkspace().root;
  assert.equal(api.engineCheckWorkspace("").ok, false);
  const missing = api.engineCheckWorkspace(join(ws, "nope"));
  assert.equal(missing.ok, false);
  assert.match(missing.error || "", /does not exist/);
  const file = join(ws, "not-a-dir.txt");
  writeFileSync(file, "x");
  assert.equal(api.engineCheckWorkspace(file).ok, false, "a file is not a workspace directory");
  assert.equal(api.engineCheckWorkspace(parse(ws).root).ok, false, "filesystem root is not a workspace");
  assert.equal(api.engineCheckWorkspace(homedir()).ok, false, "home dir itself is not a workspace");
  const ok = api.engineCheckWorkspace(ws);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.root, resolve(ws));
  assert.equal(api.engineGetWorkspace().root, before, "validation must not change the active root");
  assert.equal((api as any).engineSetWorkspace, undefined, "workspace_set is removed (no half-switch)");
});

test("checkpoint create/list/rewind: durable transcript boundary + backup, missing checkpoint error", () => {
  const s = reset();
  const sid = "ckpt-session";
  s.sessionId = sid;
  s.conversationHistory = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
  ] as any;
  const sdir = dataPath("sessions", sid);
  mkdirSync(sdir, { recursive: true });
  const tw = new TranscriptWriter(join(sdir, "transcript.jsonl"));
  try {
    tw.append({ eventId: "e1", type: "USER_INPUT", payload: { text: "first question" } } as any);
    tw.append({ eventId: "e2", type: "LLM_RESPONSE_COMPLETE", payload: { fullText: "first answer" } } as any);
    s.services.transcript = tw;
    s.services.checkpointManager = new CheckpointManager(sdir);
    s.services.bus = { emit() {} } as any;

    const c = api.engineCreateCheckpoint("before edits");
    assert.equal(c.ok, true, c.error);
    assert.ok(c.checkpoint?.id);
    assert.equal(c.checkpoint?.label, "before edits");
    const listed = api.engineListCheckpoints();
    assert.equal(listed.ok, true);
    assert.ok(listed.checkpoints?.some((x: any) => x.id === c.checkpoint!.id && x.label === "before edits"), "created checkpoint listed");
    const auto = api.engineCreateCheckpoint();
    assert.equal(auto.ok, true);
    assert.match(auto.checkpoint!.label, /^desktop-\d+$/);

    s.conversationHistory.push({ role: "user", content: "later question" });
    tw.append({ eventId: "e3", type: "USER_INPUT", payload: { text: "later question" } } as any);
    const rw = api.engineRewind(c.checkpoint!.id);
    assert.equal(rw.ok, true, rw.error);
    assert.equal(rw.durable, true);
    assert.equal(rw.messagesRestored, 2);
    assert.equal(rw.messages?.length, 2);
    assert.equal(s.conversationHistory.length, 2);
    assert.equal(s.conversationHistory[1].content, "first answer");
    assert.ok(rw.transcriptBackupPath && existsSync(rw.transcriptBackupPath), "rewind backup exists");
    assert.ok(rw.warning === undefined || typeof rw.warning === "string");
    const after = readFileSync(join(sdir, "transcript.jsonl"), "utf-8");
    assert.equal(after.split("\n").filter(Boolean).length, 3, "2 boundary lines + rewind STATE_CHANGE event");
    assert.match(after, /STATE_CHANGE/);
    assert.ok(existsSync(join(sdir, "session-state.json")), "rewind saves run-state");

    const missing = api.engineRewind("no-such-checkpoint");
    assert.equal(missing.ok, false);
    assert.match(missing.error || "", /not found/i);
  } finally { tw.close(); }

  s.services.checkpointManager = null as any;
  assert.equal(api.engineCreateCheckpoint("x").ok, false, "manager missing handled");
  assert.equal(api.engineListCheckpoints().ok, false);
});

test("engineClearHistory: live clear archives transcript/state + empties memory; foreign clears disk only; busy rejected", () => {
  const s = reset();
  const sid = "clear-live";
  s.sessionId = sid;
  s.conversationHistory = [{ role: "user", content: "old" }] as any;
  s.userInputs = ["old"];
  s.ctxUsage = 0.5;
  s.tokenRate = 12;
  s.activeGoal = "goal";
  s.activeGoalSession = "goal-s";
  s.goalRow = { id: 1 } as any;
  const sdir = dataPath("sessions", sid);
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, "transcript.jsonl"), '{"old":1}\n');
  writeFileSync(join(sdir, "session-state.json"), '{"old":2}\n');

  s.mainQueryActive = true;
  const busy = api.engineClearHistory(sid);
  assert.equal(busy.ok, false);
  assert.match(busy.error || "", /正在回复/);
  assert.ok(existsSync(join(sdir, "transcript.jsonl")), "busy clear must not archive");
  s.mainQueryActive = false;

  const r = api.engineClearHistory(sid);
  assert.equal(r.ok, true);
  assert.equal(r.live, true);
  assert.equal(s.conversationHistory.length, 0);
  assert.equal(s.userInputs.length, 0);
  assert.equal(s.ctxUsage, 0);
  assert.equal(s.tokenRate, 0);
  assert.equal(s.activeGoal, "");
  assert.equal(s.activeGoalSession, "");
  assert.equal(s.goalRow, null);
  assert.equal(readFileSync(join(sdir, "transcript.jsonl"), "utf-8"), "", "fresh empty transcript");
  const files = readdirSync(sdir);
  assert.ok(files.some((f) => f.startsWith("transcript.jsonl.bak-")), "transcript backup kept");
  assert.ok(files.some((f) => f.startsWith("session-state.json.bak-")), "state backup kept");
  assert.ok(existsSync(join(sdir, "session-state.json")), "new run-state saved");

  const foreign = "clear-foreign";
  const fdir = dataPath("sessions", foreign);
  mkdirSync(fdir, { recursive: true });
  writeFileSync(join(fdir, "transcript.jsonl"), '{"foreign":1}\n');
  const fr = api.engineClearHistory(foreign);
  assert.equal(fr.ok, true);
  assert.equal(fr.live, false);
  assert.equal(s.sessionId, sid, "foreign clear does not change live identity");
  assert.equal(readFileSync(join(fdir, "transcript.jsonl"), "utf-8"), "");
  assert.ok(readdirSync(fdir).some((f) => f.startsWith("transcript.jsonl.bak-")));
});

test("engineFork: copies messages into fork files + minimal resumable transcript; failure returns error", () => {
  const s = reset();
  const sid = "fork-parent";
  s.sessionId = sid;
  s.services.config = { storage: { sessionsDir: join(HOME, "sessions") } } as any;
  s.conversationHistory = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ] as any;
  mkdirSync(dataPath("sessions", sid), { recursive: true });

  const r = api.engineFork();
  assert.equal(r.ok, true, r.error);
  assert.ok(r.newSessionId && r.newSessionId !== sid);
  assert.equal(r.messageCount, 3, "2 messages + fork marker");
  const ndir = dataPath("sessions", r.newSessionId!);
  assert.ok(existsSync(join(ndir, "fork_messages.json")));
  assert.ok(existsSync(join(ndir, "fork_shared_state.json")));
  const forkMsgs = JSON.parse(readFileSync(join(ndir, "fork_messages.json"), "utf-8"));
  assert.equal(forkMsgs[0].role, "system");
  assert.match(forkMsgs[0].content, /Forked/);
  const lines = readFileSync(join(ndir, "transcript.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => e.type), ["USER_INPUT", "LLM_RESPONSE_COMPLETE"]);
  assert.equal(lines[1].payload.fullText, "hello");
  assert.equal(s.sessionId, sid, "fork leaves the live session unchanged");

  s.services.config = null as any;
  const bad = api.engineFork();
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
});

test("memory list/update/delete: real MemoryStorage entries, filters and error paths", () => {
  const s = reset();
  const storage = new MemoryStorage(tmp("ouro-mem-"), "mem-s1");
  storage.write({ fact: "alpha unique fact", category: "general", scope: "session:mem-s1", source: { agentId: "a", sessionId: "mem-s1" }, confidence: "auto_high" });
  storage.write({ fact: "beta global fact", category: "general", scope: "global", source: { agentId: "a", sessionId: "mem-s1" }, confidence: "user_confirmed" });
  storage.flushToDisk();
  s.services.memoryStorage = storage;

  const all = api.engineListMemory();
  assert.equal(all.entries.length, 2);
  assert.equal(all.counts.working + all.counts.longterm, 2);
  const alpha = all.entries.find((e: any) => e.content === "alpha unique fact");
  assert.ok(alpha, "alpha listed");
  assert.equal(alpha.tier, "working");
  assert.equal(all.entries.find((e: any) => e.content === "beta global fact").tier, "longterm");
  const filtered = api.engineListMemory("alpha");
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].id, alpha.id);

  const up = api.engineUpdateMemory(alpha.id, { fact: "alpha edited fact", category: "general" });
  assert.equal(up.ok, true, up.error);
  assert.ok(api.engineListMemory("edited").entries.some((e: any) => e.content === "alpha edited fact"));
  assert.equal(api.engineUpdateMemory("nope", { fact: "x" }).ok, false);
  const del = api.engineDeleteMemory(alpha.id);
  assert.equal(del.ok, true, del.error);
  assert.equal(api.engineDeleteMemory(alpha.id).ok, false);
  assert.ok(!api.engineListMemory().entries.some((e: any) => e.id === alpha.id));

  s.services.memoryStorage = null as any;
  assert.deepEqual(api.engineListMemory(), { entries: [], counts: { working: 0, longterm: 0 } });
  assert.equal(api.engineUpdateMemory("x", { fact: "y" }).ok, false);
  assert.equal(api.engineDeleteMemory("x").ok, false);
});

test("workflow create/list: writes project YAML, reloads registry, rejects invalid/duplicate", () => {
  const s = reset();
  const ws = tmp("ouro-ws-flow-");
  process.chdir(ws);
  try {
    s.services.workflowRegistry = new WorkflowRegistry([]);
    assert.equal(api.engineCreateWorkflow({ name: "   ", steps: [{ prompt: "x" }] }).ok, false);
    assert.equal(api.engineCreateWorkflow({ name: "No Steps", steps: [] }).ok, false);
    const created = api.engineCreateWorkflow({ name: "Demo Flow", description: "demo desc", steps: [{ prompt: "say hi" }] });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.trigger, "/demo-flow");
    assert.ok(created.path && existsSync(created.path) && created.path.startsWith(resolve(ws)));
    const dup = api.engineCreateWorkflow({ name: "Demo Flow", steps: [{ prompt: "again" }] });
    assert.equal(dup.ok, false);
    assert.match(dup.error || "", /already exists/i);
    const list = api.engineListWorkflows();
    const row = list.find((w: any) => w.name === "Demo Flow");
    assert.ok(row, "created workflow appears in list");
    assert.deepEqual(row.triggers, ["/demo-flow"]);
    assert.equal(row.description, "demo desc");
    s.services.workflowRegistry = null as any;
    assert.equal(api.engineCreateWorkflow({ name: "Broken", steps: [{ prompt: "x" }] }).ok, false);
    assert.deepEqual(api.engineListWorkflows(), []);
  } finally { process.chdir(cwdBefore); }
});

test("file preview: text/truncation, binary sniff, image dataUrl/oversize, directories/missing", () => {
  reset();
  const dir = tmp("ouro-preview-");
  const textPath = join(dir, "note.txt");
  writeFileSync(textPath, "hello preview");
  const t = api.engineFilePreview(textPath);
  assert.equal(t.kind, "text");
  assert.equal(t.preview, "hello preview");
  assert.equal(t.truncated, false);
  assert.equal(t.isImage, false);
  assert.equal(t.name, "note.txt");
  assert.equal(typeof t.mtimeMs, "number");

  const bigText = join(dir, "big.txt");
  writeFileSync(bigText, "A".repeat(70 * 1024));
  const bt = api.engineFilePreview(bigText);
  assert.equal(bt.kind, "text");
  assert.equal(bt.truncated, true);
  assert.equal(bt.preview?.length, 64 * 1024);

  const binPath = join(dir, "blob.bin");
  writeFileSync(binPath, Buffer.alloc(1000, 0));
  const b = api.engineFilePreview(binPath);
  assert.equal(b.kind, "binary");
  assert.equal(b.isImage, false);
  assert.match(b.preview || "", /binary file/);

  const pngPath = join(dir, "tiny.png");
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  const p = api.engineFilePreview(pngPath);
  assert.equal(p.kind, "image");
  assert.equal(p.isImage, true);
  assert.match(p.dataUrl || "", /^data:image\/png;base64,/);

  const bigPng = join(dir, "huge.PNG");
  writeFileSync(bigPng, Buffer.alloc(1536 * 1024 + 10, 1));
  const bp = api.engineFilePreview(bigPng);
  assert.equal(bp.kind, "image");
  assert.equal(bp.isImage, true);
  assert.equal(bp.dataUrl, undefined);
  assert.match(bp.preview || "", /too large/);
  assert.equal(bp.size, 1536 * 1024 + 10);

  const subdir = join(dir, "folder");
  mkdirSync(subdir);
  const d = api.engineFilePreview(subdir);
  assert.equal(d.kind, "missing");
  assert.match(d.error || "", /not a file/);
  const missing = api.engineFilePreview(join(dir, "nope.txt"));
  assert.equal(missing.kind, "missing");
  assert.ok(missing.error);
});

test("engineTranslate: provider stream success, empty/no-provider/timeout/errors", async () => {
  const s = reset();
  assert.equal((await api.engineTranslate("   ", "en")).ok, false);
  assert.equal((await api.engineTranslate("hi", "en")).ok, false, "no provider");
  let captured: any = null;
  s.services.provider = {
    call: (params: any) => {
      captured = params;
      return (async function* () {
        yield { type: "text_delta", delta: "你好" };
        yield { type: "text_delta", delta: "！" };
      })();
    },
  };
  const ok = await api.engineTranslate("hello", "zh");
  assert.deepEqual(ok, { ok: true, text: "你好！" });
  assert.match(captured.messages[0].content, /Simplified Chinese/);
  assert.equal(captured.messages[1].content, "hello");

  s.services.provider = { call: () => (async function* () { yield { type: "other" }; })() };
  assert.equal((await api.engineTranslate("hello", "en")).ok, false, "empty translation");
  s.services.provider = { call: () => (async function* () { throw new Error("upstream boom"); })() };
  const err = await api.engineTranslate("hello", "en");
  assert.equal(err.ok, false);
  assert.match(err.error || "", /upstream boom/);
  s.services.provider = { call: () => (async function* () { const e: any = new Error("aborted"); e.name = "AbortError"; throw e; })() };
  const ab = await api.engineTranslate("hello", "en");
  assert.equal(ab.ok, false);
  assert.match(ab.error || "", /超时/);
});

test("instances/JIT: list + revoke; null services degrade safely", () => {
  const s = reset();
  s.services.blackboard = { list: () => [{ sessionId: "a", state: "idle" }] } as any;
  assert.deepEqual(api.engineListInstances(), [{ sessionId: "a", state: "idle" }]);
  s.services.blackboard = null as any;
  assert.deepEqual(api.engineListInstances(), []);

  s.services.jitPermissions = new JitPermissionManager();
  const tok = s.services.jitPermissions.request("a", "orbloop:read", "test", "session");
  assert.equal(api.engineListJitTokens().length, 1);
  assert.equal(api.engineRevokeJitToken(tok.tokenId).ok, true);
  assert.equal(api.engineRevokeJitToken(tok.tokenId).ok, false);
  assert.equal(api.engineListJitTokens().length, 0);
  s.services.jitPermissions = null as any;
  assert.deepEqual(api.engineListJitTokens(), []);
  assert.equal(api.engineRevokeJitToken("x").ok, false);
});
