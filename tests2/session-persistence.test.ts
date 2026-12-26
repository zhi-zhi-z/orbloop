// =============================================================================
// 会话落盘 / 恢复 / fork / rewind / checkpoint / lifecycle
//
// 全部状态写在 mkdtemp 出来的临时目录里：不读也不写真实的 ~/.orbloop。
// 断言全部打到 src/session/*.ts 的真实现（不复制实现、不 mock 被测模块）。
//
// 这些用例把曾经的真实缺陷钉成回归网（checkpoint 同毫秒撞 id、pinned 下 fork
// 复用父会话）：断言就是契约本身。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TranscriptWriter } from "../src/session/transcript.js";
import { TranscriptReader } from "../src/session/transcript-reader.js";
import { resumeSession } from "../src/session/resume.js";
import { forkSession } from "../src/session/fork.js";
import { rewindTo } from "../src/session/rewind.js";
import { CheckpointManager } from "../src/session/checkpoint.js";
import { sessionBelongsToWorkspace } from "../src/session/workspace-scope.js";
import {
  finalizeSession,
  generateSessionId,
  initSession,
  shortSessionId,
} from "../src/session/lifecycle.js";
import { EventBus } from "../src/bus/event-bus.js";
import { getDefaults } from "../src/config/defaults.js";
import { detectCapabilities } from "../src/terminal/detector.js";
import type { OrbloopConfig } from "../src/types/config.js";
import type { FormattedMessage } from "../src/types/messages.js";
import type { OrbloopEvent } from "../src/types/events.js";

// ---- helpers ----------------------------------------------------------------

function tempDir(prefix = "ouro-session-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir: string): void {
  // TranscriptWriter 目前不真正 close(fd)；Windows 上删一个仍被进程持有的文件
  // 可能 EBUSY。清理失败不改变用例结论（临时目录由进程退出后交给 OS）。
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

function configWithSessionsDir(dir: string): OrbloopConfig {
  const cfg = getDefaults();
  cfg.storage.sessionsDir = dir;
  return cfg;
}

function event(type: string, payload: Record<string, unknown>, sessionId = "sess-under-test"): OrbloopEvent {
  return {
    eventId: randomUUID(),
    type,
    timestamp: performance.now(),
    sessionId,
    causalChainId: randomUUID(),
    payload,
  } as OrbloopEvent;
}

function writeJsonl(path: string, events: unknown[]): void {
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
}

/**
 * resumeSession 会在 workDir 里跑 `git diff --name-only`（检查外部改动）。
 * 在非 git 目录里 git 会往 stderr 打一大段 usage，污染测试输出；这里把临时
 * workDir 初始化成一个空仓库（git 不可用时保持原样，用例本身不依赖它）。
 */
function initEmptyGitRepo(dir: string): void {
  try { execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" }); } catch { /* 无 git */ }
}

/** 生命周期/fork 都看 ORBLOOP_SESSION_ID（desktop 的 pinned identity）。测试里先摘掉。 */
async function withoutPinnedSession(fn: () => void | Promise<void>): Promise<void> {
  const prev = process.env.ORBLOOP_SESSION_ID;
  delete process.env.ORBLOOP_SESSION_ID;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ORBLOOP_SESSION_ID;
    else process.env.ORBLOOP_SESSION_ID = prev;
  }
}

// ---- 1. Transcript writer / reader ------------------------------------------

test("transcript: append/appendBatch 后逐行 JSON 可完整回放，行号从 1 开始", () => {
  const dir = tempDir();
  const file = join(dir, "transcript.jsonl");
  const writer = new TranscriptWriter(file);
  try {
    const e1 = event("USER_INPUT", { text: "hello", raw: "hello" });
    const e2 = event("LLM_RESPONSE_COMPLETE", { fullText: "hi", finishReason: "stop" });
    const e3 = event("TOOL_CALL", { id: "c1", name: "orbloop:read", args: { path: "a.ts" } });
    const e4 = event("TOOL_RESULT", { toolCallId: "c1", success: true, output: "OK" });

    writer.append(e1);
    writer.appendBatch([e2, e3, e4]);
    writer.appendBatch([]); // 空批不写行

    assert.strictEqual(writer.count, 4);

    const reader = new TranscriptReader(file);
    assert.strictEqual(reader.count(), 4);
    assert.deepStrictEqual(reader.readAll(), [e1, e2, e3, e4]);

    const seen: Array<[string, number]> = [];
    const n = reader.replay((ev, line) => seen.push([ev.type, line]));
    assert.strictEqual(n, 4);
    assert.deepStrictEqual(seen.map((s) => s[1]), [1, 2, 3, 4]);
    assert.deepStrictEqual(seen.map((s) => s[0]), [
      "USER_INPUT",
      "LLM_RESPONSE_COMPLETE",
      "TOOL_CALL",
      "TOOL_RESULT",
    ]);
  } finally {
    writer.close();
    cleanup(dir);
  }
});

test("transcript reader: 缺失文件返回空；损坏行被跳过而不是整段读失败", () => {
  const dir = tempDir();
  const missing = new TranscriptReader(join(dir, "nope.jsonl"));
  assert.deepStrictEqual(missing.readAll(), []);
  assert.strictEqual(missing.count(), 0);

  const file = join(dir, "transcript.jsonl");
  const good = event("USER_INPUT", { text: "kept", raw: "kept" });
  writeFileSync(file, `${JSON.stringify(good)}\n{not-json}\n\n`, "utf-8");
  const reader = new TranscriptReader(file);
  assert.deepStrictEqual(reader.readAll(), [good]);
  cleanup(dir);
});

// ---- 2. Resume: 从 transcript 重建消息 --------------------------------------

test("resume: 按 USER_INPUT→TOOL_CALL→RESPONSE→TOOL_RESULT 顺序重建消息与共享状态", () => {
  const root = tempDir();
  initEmptyGitRepo(root);
  const sessionsDir = join(root, "sessions");
  const sid = "20261206-120000-res1";
  const sessionDir = join(sessionsDir, sid);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "meta.json"),
    JSON.stringify({ sessionId: sid, createdAt: "2026-12-06T00:00:00.000Z" }),
    "utf-8",
  );

  const usage = { promptTokens: 11, completionTokens: 7 };
  writeJsonl(join(sessionDir, "transcript.jsonl"), [
    event("USER_INPUT", { text: "read a.ts", raw: "read a.ts" }, sid),
    event("TOOL_CALL", { id: "call-1", name: "orbloop:read", args: { path: "a.ts" } }, sid),
    event("LLM_RESPONSE_COMPLETE", { fullText: "let me read it", finishReason: "tool_calls", usage }, sid),
    event("TOOL_RESULT", {
      toolCallId: "call-1",
      success: true,
      output: "FILE-CONTENT",
      fqn: "orbloop:read",
      name: "orbloop:read",
    }, sid),
    event("LLM_RESPONSE_COMPLETE", { fullText: "done", finishReason: "stop" }, sid),
    event("SHARED_STATE_CHANGED", { key: "phase", oldValue: "read", newValue: "done", writtenBy: "a" }, sid),
    event("STATE_CHANGE", { previous: "active", current: "rewound", reason: "manual" }, sid),
  ]);

  try {
    const r = resumeSession(sid, sessionsDir, root);
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.error, undefined);
    assert.strictEqual(r.sessionId, sid);
    assert.deepStrictEqual(r.sharedState, { phase: "done" });
    assert.deepStrictEqual(r.messages.map((m) => m.role), [
      "user",
      "assistant",
      "tool",
      "assistant",
      "system",
    ]);

    const [user, assistantWithCall, toolMsg, finalAssistant, rewindNote] = r.messages;
    assert.strictEqual(user.content, "read a.ts");

    assert.strictEqual(assistantWithCall.content, "let me read it");
    assert.deepStrictEqual(assistantWithCall.usage, usage);
    assert.deepStrictEqual(assistantWithCall.toolCalls, [{
      id: "call-1",
      type: "function",
      function: { name: "orbloop_read", arguments: JSON.stringify({ path: "a.ts" }) },
    }]);

    assert.strictEqual(toolMsg.content, "FILE-CONTENT");
    assert.strictEqual(toolMsg.toolCallId, "call-1");
    assert.strictEqual(toolMsg.toolName, "orbloop:read");
    assert.strictEqual(toolMsg.fqn, "orbloop:read");
    assert.strictEqual(toolMsg.success, true);
    assert.strictEqual(finalAssistant.content, "done");
    assert.match(String(rewindNote.content), /Session rewound: manual/);
  } finally {
    cleanup(root);
  }
});

test("resume: 旧 transcript（没有 TOOL_CALL）从 TOOL_RESULT 合成 toolCalls，工具消息不丢", () => {
  const root = tempDir();
  initEmptyGitRepo(root);
  const sessionsDir = join(root, "sessions");
  const sid = "20261206-120001-legacy";
  const sessionDir = join(sessionsDir, sid);
  mkdirSync(sessionDir, { recursive: true });
  writeJsonl(join(sessionDir, "transcript.jsonl"), [
    event("USER_INPUT", { text: "run it", raw: "run it" }, sid),
    event("LLM_RESPONSE_COMPLETE", { fullText: "running", finishReason: "tool_calls" }, sid),
    event("TOOL_RESULT", {
      toolCallId: "legacy-1",
      success: true,
      output: "exit 0",
      fqn: "orbloop:bash",
      name: "orbloop:bash",
    }, sid),
  ]);

  try {
    const r = resumeSession(sid, sessionsDir, root);
    assert.strictEqual(r.success, true);
    const assistant = r.messages.find((m) => m.role === "assistant")!;
    assert.deepStrictEqual(assistant.toolCalls, [{
      id: "legacy-1",
      type: "function",
      function: { name: "orbloop_bash", arguments: "{}" },
    }]);
  } finally {
    cleanup(root);
  }
});

test("resume: 会话目录不存在 → success=false 且带明确错误；无 transcript 视为空会话", () => {
  const root = tempDir();
  initEmptyGitRepo(root);
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const missing = resumeSession("does-not-exist", sessionsDir, root);
  assert.strictEqual(missing.success, false);
  assert.match(String(missing.error), /Session directory not found/);
  assert.deepStrictEqual(missing.messages, []);

  const emptySid = "20261206-120002-empty";
  mkdirSync(join(sessionsDir, emptySid), { recursive: true });
  const empty = resumeSession(emptySid, sessionsDir, root);
  assert.strictEqual(empty.success, true);
  assert.deepStrictEqual(empty.messages, []);
  assert.deepStrictEqual(empty.sharedState, {});
  assert.deepStrictEqual(empty.externalChanges, []);
  cleanup(root);
});

// ---- 3. Checkpoint 往返 -----------------------------------------------------

test("checkpoint: create → restore 完整往返（messages/sharedState/budgets/modifiedFiles/label）", () => {
  const dir = tempDir();
  try {
    const mgr = new CheckpointManager(dir);
    const messages: FormattedMessage[] = [
      { role: "user", content: "one" },
      { role: "assistant", content: "two", toolCalls: [{ id: "c", type: "function", function: { name: "n", arguments: "{}" } }] },
    ];
    const created = mgr.create({
      messages,
      sharedState: { a: 1, nested: { x: [1, 2] } },
      budgets: {},
      label: "before-edit",
      modifiedFiles: ["src/a.ts"],
    });

    const restored = mgr.restore(created.checkpointId);
    assert.ok(restored);
    assert.strictEqual(restored.checkpointId, created.checkpointId);
    assert.strictEqual(restored.label, "before-edit");
    assert.deepStrictEqual(restored.messages, messages);
    assert.deepStrictEqual(restored.sharedState, { a: 1, nested: { x: [1, 2] } });
    assert.deepStrictEqual(restored.budgets, {});
    assert.deepStrictEqual(restored.modifiedFiles, ["src/a.ts"]);
    assert.ok(restored.createdAt > 0);

    const listed = mgr.list();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].id, created.checkpointId);
    assert.strictEqual(listed[0].label, "before-edit");

    assert.strictEqual(mgr.restore("missing-ckpt"), null);
  } finally {
    cleanup(dir);
  }
});

test("checkpoint: 损坏的快照 restore 返回 null，list 仍能列出（label=unknown）", () => {
  const dir = tempDir();
  try {
    const mgr = new CheckpointManager(dir);
    const c = mgr.create({ messages: [], sharedState: {}, budgets: {}, label: "ok" });
    // 弄坏 messages.json，restore 必须失败而不是抛
    writeFileSync(join(dir, "checkpoints", c.checkpointId, "messages.json"), "{oops", "utf-8");
    assert.strictEqual(mgr.restore(c.checkpointId), null);

    // 手工造一个 meta.json 损坏的目录，list 不能整体抛
    const badDir = join(dir, "checkpoints", "ckpt-broken");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "meta.json"), "not json", "utf-8");
    const list = mgr.list();
    assert.ok(list.some((x) => x.id === "ckpt-broken" && x.label === "unknown"));
  } finally {
    cleanup(dir);
  }
});

// 回归：checkpoint id 曾经只有 `ckpt-${Date.now()}`，同一毫秒内连建两个会得到
// 同一个目录；用假时钟把“同一毫秒”做成确定性复现。
test(
  "checkpoint: 同一毫秒创建的两个 checkpoint 必须有不同 id 且互不覆盖",
  () => {
    const dir = tempDir();
    const realNow = Date.now;
    const frozen = 1_800_000_000_000;
    try {
      Date.now = () => frozen;
      const mgr = new CheckpointManager(dir);
      const first = mgr.create({ messages: [{ role: "user", content: "first" }], sharedState: {}, budgets: {}, label: "first" });
      const second = mgr.create({ messages: [{ role: "user", content: "second" }], sharedState: {}, budgets: {}, label: "second" });

      assert.notStrictEqual(second.checkpointId, first.checkpointId, "同毫秒的 checkpoint id 不能相同");
      assert.strictEqual(mgr.list().length, 2, "两个 checkpoint 都要留在 list 里");
      assert.strictEqual(mgr.restore(first.checkpointId)?.label, "first", "第一个不能被第二个覆盖");
      assert.strictEqual(mgr.restore(first.checkpointId)?.messages[0]?.content, "first");
    } finally {
      Date.now = realNow;
      cleanup(dir);
    }
  },
);

// ---- 4. Rewind --------------------------------------------------------------

test("rewind: 恢复 messages/sharedState/contentLines，并往 transcript 与 bus 各写一条审计事件", () => {
  const dir = tempDir();
  try {
    const mgr = new CheckpointManager(dir);
    const ckpt = mgr.create({
      messages: [
        { role: "user", content: "before" },
        { role: "assistant", content: "answer" },
      ],
      sharedState: { keep: 1, alsoKeep: "yes" },
      budgets: {},
      label: "good-state",
    });

    const transcriptPath = join(dir, "transcript.jsonl");
    const writer = new TranscriptWriter(transcriptPath);
    writer.append(event("USER_INPUT", { text: "after", raw: "after" }));

    const bus = new EventBus("sess-rewind");
    const busEvents: any[] = [];
    bus.on("STATE_CHANGE", (e) => busEvents.push(e));

    const stateRef = {
      contentLines: ["stale"],
      sharedState: { keep: 999, stale: true } as Record<string, unknown>,
      messages: [{ role: "user", content: "current" }] as any[],
    };

    const res = rewindTo(ckpt.checkpointId, mgr, bus, writer, "sess-rewind", stateRef);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.messagesRestored, 2);
    assert.deepStrictEqual(stateRef.messages, [
      { role: "user", content: "before" },
      { role: "assistant", content: "answer" },
    ]);
    assert.deepStrictEqual(stateRef.sharedState, { keep: 1, alsoKeep: "yes" });
    assert.deepStrictEqual(stateRef.contentLines, [
      "[Rewound to checkpoint: good-state]",
      "[user] before",
      "[assistant] answer",
    ]);

    const lastLine = readFileSync(transcriptPath, "utf-8").trim().split("\n").pop()!;
    const audit = JSON.parse(lastLine);
    assert.strictEqual(audit.type, "STATE_CHANGE");
    assert.strictEqual(audit.payload.current, "rewound");
    assert.match(audit.payload.reason, /good-state/);

    assert.strictEqual(busEvents.length, 1);
    assert.strictEqual(busEvents[0].payload.current, "rewound");
    assert.match(busEvents[0].payload.reason, new RegExp(ckpt.checkpointId));

    writer.close();
  } finally {
    cleanup(dir);
  }
});

test("rewind 边界：不存在的 checkpoint 不改状态、不写 transcript，返回明确失败", () => {
  const dir = tempDir();
  try {
    const mgr = new CheckpointManager(dir);
    const transcriptPath = join(dir, "transcript.jsonl");
    const writer = new TranscriptWriter(transcriptPath);
    writer.append(event("USER_INPUT", { text: "unchanged", raw: "unchanged" }));
    const before = readFileSync(transcriptPath, "utf-8");

    const bus = new EventBus("sess-rewind-2");
    const busEvents: any[] = [];
    bus.on("STATE_CHANGE", (e) => busEvents.push(e));

    const stateRef = {
      contentLines: ["keep me"],
      sharedState: { a: 1 },
      messages: [{ role: "user", content: "current" }] as any[],
    };
    const res = rewindTo("no-such-ckpt", mgr, bus, writer, "sess-rewind-2", stateRef);

    assert.strictEqual(res.success, false);
    assert.match(String(res.error), /Checkpoint not found/);
    assert.strictEqual(res.messagesRestored, 0);
    assert.deepStrictEqual(stateRef.contentLines, ["keep me"]);
    assert.deepStrictEqual(stateRef.sharedState, { a: 1 });
    assert.deepStrictEqual(stateRef.messages, [{ role: "user", content: "current" }]);
    assert.strictEqual(readFileSync(transcriptPath, "utf-8"), before);
    assert.strictEqual(busEvents.length, 0);

    writer.close();
  } finally {
    cleanup(dir);
  }
});

// ---- 5. Lifecycle -----------------------------------------------------------

test("lifecycle: generateSessionId 格式可排序、目录/meta 落盘、finalize 写 endedAt", async () => {
  await withoutPinnedSession(() => {
    const root = tempDir();
    try {
      const sessionsDir = join(root, "sessions");
      const cfg = configWithSessionsDir(sessionsDir);
      const state = initSession(cfg, detectCapabilities(), root);

      assert.match(state.meta.sessionId, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
      assert.strictEqual(shortSessionId(state.meta.sessionId), state.meta.sessionId.slice(0, 8));
      assert.strictEqual(state.transcriptLineCount, 0);
      assert.strictEqual(state.endedAt, null);
      assert.ok(existsSync(state.paths.sessionDir));
      assert.ok(existsSync(state.paths.sidechainsDir));
      assert.ok(existsSync(state.paths.metaPath));

      // configSnapshot 是深拷贝：之后改 config 不影响已落盘的 meta
      cfg.model.model = "mutated-after-init";
      const onDisk = JSON.parse(readFileSync(state.paths.metaPath, "utf-8"));
      assert.strictEqual(onDisk.sessionId, state.meta.sessionId);
      assert.strictEqual(onDisk.configSnapshot.model.model, "deepseek-v4-flash");
      assert.strictEqual(onDisk.workDir, root);

      const done = finalizeSession(state);
      assert.ok(typeof done.endedAt === "number");
      const finalized = JSON.parse(readFileSync(state.paths.metaPath, "utf-8"));
      assert.strictEqual(typeof finalized.endedAt, "string");
      assert.ok(!Number.isNaN(Date.parse(finalized.endedAt)));

      // generateSessionId 连续生成不依赖目录，格式稳定
      const a = generateSessionId();
      const b = generateSessionId();
      assert.match(a, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
      assert.match(b, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
    } finally {
      cleanup(root);
    }
  });
});

test("lifecycle: pinned 重入（同一个 sessionId 重启）保留 createdAt/owner/usage/title/role", async () => {
  const root = tempDir();
  try {
    const sessionsDir = join(root, "sessions");
    const cfg = configWithSessionsDir(sessionsDir);
    let sid = "";
    await withoutPinnedSession(() => {
      sid = initSession(cfg, detectCapabilities(), root).meta.sessionId;
    });

    const metaPath = join(sessionsDir, sid, "meta.json");
    const original = JSON.parse(readFileSync(metaPath, "utf-8"));
    const durable = {
      ...original,
      createdAt: "2026-01-02T03:04:05.000Z",
      owner: { agentId: "builtin:coordinator:v1", name: "小 B" },
      usage: { cumulative: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, last: null },
      title: "旧标题",
      role: "reviewer",
    };
    writeFileSync(metaPath, JSON.stringify(durable, null, 2), "utf-8");

    const prev = process.env.ORBLOOP_SESSION_ID;
    process.env.ORBLOOP_SESSION_ID = sid;
    try {
      const relaunched = initSession(cfg, detectCapabilities(), root);
      assert.strictEqual(relaunched.meta.sessionId, sid, "pinned 必须复用同一个会话目录");
      assert.strictEqual(relaunched.meta.createdAt, durable.createdAt, "createdAt 不能被重启清掉");
      assert.deepStrictEqual(relaunched.meta.owner, durable.owner);
      assert.deepStrictEqual(relaunched.meta.usage, durable.usage);
      assert.strictEqual(relaunched.meta.title, durable.title);
      assert.strictEqual(relaunched.meta.role, durable.role);
    } finally {
      if (prev === undefined) delete process.env.ORBLOOP_SESSION_ID;
      else process.env.ORBLOOP_SESSION_ID = prev;
    }
  } finally {
    cleanup(root);
  }
});

test("lifecycle: pinned continue refuses another workspace and leaves original meta intact", async () => {
  const root = tempDir();
  try {
    const sessionsDir = join(root, "sessions");
    const cfg = configWithSessionsDir(sessionsDir);
    const dirA = join(root, "work-a");
    const dirB = join(root, "work-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    let sid = "";
    await withoutPinnedSession(() => {
      sid = initSession(cfg, detectCapabilities(), dirA).meta.sessionId;
    });
    const sessionDir = join(sessionsDir, sid);
    assert.strictEqual(sessionBelongsToWorkspace(sessionDir, dirA), true);
    assert.strictEqual(sessionBelongsToWorkspace(sessionDir, dirB), false);
    const metaPath = join(sessionsDir, sid, "meta.json");
    const prev = process.env.ORBLOOP_SESSION_ID;
    try {
      process.env.ORBLOOP_SESSION_ID = sid;
      assert.throws(
        () => initSession(cfg, detectCapabilities(), dirB),
        /belongs to another workspace/i,
        "continue must not cross workspaces",
      );
      assert.strictEqual(
        JSON.parse(readFileSync(metaPath, "utf-8")).workDir,
        dirA,
        "refused continue must not rewrite meta.workDir",
      );
      // The same workspace still re-opens the pinned session.
      assert.strictEqual(initSession(cfg, detectCapabilities(), dirA).meta.sessionId, sid);

      // A pinned id that is path syntax is rejected before any directory is touched.
      const escape = `orbloop-escape-${randomUUID()}`;
      process.env.ORBLOOP_SESSION_ID = `..\\..\\${escape}`;
      assert.throws(() => initSession(cfg, detectCapabilities(), dirA), /invalid session id/i);
      assert.strictEqual(existsSync(join(tmpdir(), escape)), false, "invalid pinned id must not create dirs");
    } finally {
      if (prev === undefined) delete process.env.ORBLOOP_SESSION_ID;
      else process.env.ORBLOOP_SESSION_ID = prev;
    }
  } finally {
    cleanup(root);
  }
});

// ---- 6. Fork ----------------------------------------------------------------

test("fork: 新会话目录独立、消息/共享状态深拷贝并带 fork 标记", async () => {
  await withoutPinnedSession(() => {
    const root = tempDir();
    try {
      const sessionsDir = join(root, "sessions");
      const cfg = configWithSessionsDir(sessionsDir);
      const parent = initSession(cfg, detectCapabilities(), root);

      const messages: FormattedMessage[] = [
        { role: "user", content: "parent question" },
        { role: "assistant", content: "parent answer", toolCalls: [{ id: "c1", type: "function", function: { name: "orbloop_read", arguments: "{}" } }] },
      ];
      const shared = { phase: "parent", nested: { deep: [1, 2, 3] } };

      const fork = forkSession(cfg, detectCapabilities(), root, messages, shared);

      assert.notStrictEqual(fork.newSessionId, parent.meta.sessionId, "fork 必须开新会话");
      assert.notStrictEqual(fork.path, parent.paths.sessionDir);
      assert.ok(existsSync(fork.path));
      assert.strictEqual(fork.messageCount, messages.length + 1);

      const forkMessages = JSON.parse(readFileSync(join(fork.path, "fork_messages.json"), "utf-8"));
      assert.deepStrictEqual(forkMessages[0], {
        role: "system",
        content: "[Forked from session. Shared state and memory preserved. Budget reset.]",
      });
      assert.deepStrictEqual(forkMessages.slice(1), messages);

      const forkState = JSON.parse(readFileSync(join(fork.path, "fork_shared_state.json"), "utf-8"));
      assert.deepStrictEqual(forkState, shared);

      // 独立演进：fork 完成后改动父侧输入/共享状态，不应回写 fork 的文件
      messages[0].content = "mutated after fork";
      (shared.nested.deep as number[]).push(4);
      const forkMessagesAfter = JSON.parse(readFileSync(join(fork.path, "fork_messages.json"), "utf-8"));
      const forkStateAfter = JSON.parse(readFileSync(join(fork.path, "fork_shared_state.json"), "utf-8"));
      assert.strictEqual(forkMessagesAfter[1].content, "parent question");
      assert.deepStrictEqual(forkStateAfter.nested.deep, [1, 2, 3]);

      // fork 会话是独立目录：父会话的 transcript 不属于它
      assert.strictEqual(existsSync(join(fork.path, "transcript.jsonl")), false);
      const forkMeta = JSON.parse(readFileSync(join(fork.path, "meta.json"), "utf-8"));
      assert.strictEqual(forkMeta.sessionId, fork.newSessionId);
    } finally {
      cleanup(root);
    }
  });
});

// 回归：forkSession 曾经走 initSession 并继承 ORBLOOP_SESSION_ID（desktop 的
// pinned identity），于是在 pinned 引擎里 /fork 会拿父会话 id 建“新会话”，
// 直接覆盖父目录里的 fork_messages.json。fork 必须永远分配新 sessionId。
test(
  "fork: pinned 引擎里 fork 仍必须分配新 sessionId（不能复用父会话）",
  async () => {
    const root = tempDir();
    try {
      const cfg = configWithSessionsDir(join(root, "sessions"));
      let parentId = "";
      await withoutPinnedSession(() => {
        parentId = initSession(cfg, detectCapabilities(), root).meta.sessionId;
      });

      const prev = process.env.ORBLOOP_SESSION_ID;
      process.env.ORBLOOP_SESSION_ID = parentId;
      try {
        const fork = forkSession(cfg, detectCapabilities(), root, [], {});
        assert.notStrictEqual(fork.newSessionId, parentId, "fork 不能复用父会话 id");
        assert.ok(fork.path.endsWith(fork.newSessionId));
      } finally {
        if (prev === undefined) delete process.env.ORBLOOP_SESSION_ID;
        else process.env.ORBLOOP_SESSION_ID = prev;
      }
    } finally {
      cleanup(root);
    }
  },
);
