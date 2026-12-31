// =============================================================================
// Turn output guarantee (issue #99), driven through the REAL ReAct loop.
//
// The #99 session called tools for 11 model replies and said nothing to the
// user: 9 replies were `tool_calls` with an empty body, the only screen feedback
// was `Working...`, and the turn ended on `Saved · orbloop continue …` — which
// reads like a conclusion. The blind spot is exactly the shape `isEmptyCompletion`
// excludes (#57: "no text AND no tool call"), so nothing corrected it and
// nothing spoke.
//
// What these tests pin — output only, no model call, nothing in the prompt:
//   * a turn that ends with no body byte gets ONE fixed line with its own
//     numbers (steps / tool calls / last result's first line) and the reason it
//     ended — and every exit path (finish_task, step limit, empty-reply hard
//     stop, give-up after error recovery) reaches that same line;
//   * a normal turn with body text adds neither line;
//   * N consecutive silent steps get ONE status line per N (not one per step),
//     naming the tool and the previous result; N is configurable, 0 turns it off;
//   * the terminal and the desktop chat receive the SAME composed string.
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-turn-output-"));

const repl = await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");
const {
  SILENT_STEP_DEFAULT,
  SILENT_STEP_ENV,
  displayToolCalls,
  firstLineOf,
  noBodyTurnNotice,
  shouldAnnounceSilentStep,
  silentStepNotice,
  silentStepThreshold,
  toolTarget,
} = await import("../src/runtime/turn-output.js");

const CLOSE_MARK = "本轮没有任何正文";
const HEART_MARK = "步没有正文";

/** Collect the chat-side lines queryLoop emits (engine `error` events). */
function captureChat() {
  const messages: string[] = [];
  repl.setEngineSink((ev: any) => { if (ev?.type === "error") messages.push(String(ev.message ?? "")); });
  return { messages, stop() { repl.setEngineSink(null); } };
}

/** Collect what the terminal gets while one turn runs (`ln()` writes to stdout). */
function captureScreen() {
  const chunks: string[] = [];
  const out = process.stdout as any;
  const original = out.write;
  out.write = function tee(chunk: any, ...rest: any[]) {
    chunks.push(String(chunk));
    return original.apply(process.stdout, [chunk, ...rest]);
  };
  return { text: () => chunks.join(""), stop() { out.write = original; } };
}

/** Screen rows that carry a given phrase (ANSI already gone in the assertion). */
function rowsWith(text: string, phrase: string): string[] {
  return text.split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).filter((l) => l.includes(phrase));
}

function setEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

const readRegistry = {
  listAll: () => [
    { fqn: "orbloop:read", source: "builtin", defaultVisibility: "Coordinator", parameters: [], description: "read", dangerous: false },
  ],
  resolve: (fqn: string) => ({ fqn, dangerous: false }),
};

/** Only `finish_task`: the explicit "the turn is over" control tool. */
const finishRegistry = {
  listAll: () => [
    { fqn: "orbloop:finish_task", source: "builtin", defaultVisibility: "all", parameters: [], description: "", dangerous: false },
  ],
  resolve: (fqn: string) => (fqn === "orbloop:finish_task" ? { fqn, dangerous: false } : undefined),
};

function setupLoop(provider: any, toolRegistry: any = readRegistry, toolExecutor: any = { execute: async () => ({ success: true, output: "ok" }) }) {
  seam.resetHistory();
  seam.setSessionId("turn-output-test");
  seam.setCtxWin(10_000_000); // keep compression out of these tests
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
    toolRegistry,
    toolExecutor,
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  });
}

/** A silent step: tool call, no text at all (the #99 shape). */
function silentToolStep(id: number, tool = "orbloop:read") {
  return () => (async function* () {
    yield { type: "tool_use_start", id: `t${id}`, name: tool };
    yield { type: "tool_use_stop", id: `t${id}`, name: tool, parsedArgs: { path: `silent-${id}.txt` } };
    yield { type: "finish", finishReason: "tool_calls" };
  })();
}

/** The same call over and over — what the in-turn repeat detector must stop. */
let sameSeq = 0;
function sameToolStep() {
  const id = `s${++sameSeq}`;
  return () => (async function* () {
    yield { type: "tool_use_start", id, name: "orbloop:read" };
    yield { type: "tool_use_stop", id, name: "orbloop:read", parsedArgs: { path: "same.txt" } };
    yield { type: "finish", finishReason: "tool_calls" };
  })();
}

/** A step that speaks and then calls a tool. */
function narratedToolStep(id: number) {
  return () => (async function* () {
    yield { type: "text_delta", delta: "先读一下这个文件。" };
    yield { type: "tool_use_start", id: `n${id}`, name: "orbloop:read" };
    yield { type: "tool_use_stop", id: `n${id}`, name: "orbloop:read", parsedArgs: { path: `narrated-${id}.txt` } };
    yield { type: "finish", finishReason: "tool_calls" };
  })();
}

function textStep(text: string) {
  return () => (async function* () {
    yield { type: "text_delta", delta: text };
    yield { type: "finish", finishReason: "stop" };
  })();
}

/** Scripted provider: step i runs scripts[i], the last one repeats. */
function scripted(steps: Array<(params: any) => AsyncGenerator<any>>) {
  const calls: number[] = [];
  let i = 0;
  return {
    calls,
    call: (params: any) => {
      calls.push(i);
      return steps[Math.min(i++, steps.length - 1)](params);
    },
  };
}

// ---- the module ------------------------------------------------------------

test("silent-step threshold: default 3, configurable, 0 disables, garbage falls back", () => {
  assert.equal(SILENT_STEP_DEFAULT, 3);
  assert.equal(silentStepThreshold({}), 3);
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: "" }), 3);
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: "5" }), 5);
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: " 2 " }), 2);
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: "0" }), 0, "0 turns the line off");
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: "abc" }), 3);
  assert.equal(silentStepThreshold({ [SILENT_STEP_ENV]: "-4" }), 3);
});

test("the status line fires once per N steps, not on every silent step", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => shouldAnnounceSilentStep(n, 3)),
    [false, false, true, false, false, true],
  );
  assert.deepEqual([2, 4].map((n) => shouldAnnounceSilentStep(n, 2)), [true, true]);
  assert.equal(shouldAnnounceSilentStep(3, 0), false, "0 = off");
  assert.equal(shouldAnnounceSilentStep(0, 3), false, "no step counted yet");
});

test("firstLineOf / toolTarget / displayToolCalls: one readable line, no namespace noise", () => {
  assert.equal(firstLineOf("\n\n  第一行  \n第二行"), "第一行");
  assert.equal(firstLineOf(""), "");
  assert.equal(firstLineOf(undefined), "");
  assert.equal(firstLineOf("x".repeat(400)).length, 121, "capped with an ellipsis");

  // "在试什么": the argument the call aims at, so ten webfetch steps differ.
  assert.equal(toolTarget({ path: "src/a.ts" }), "src/a.ts");
  assert.equal(toolTarget({ url: "https://example.com/a", depth: 2 }), "https://example.com/a");
  assert.equal(toolTarget({ command: "git  status\n--short" }), "git status --short", "control bytes flattened");
  assert.equal(toolTarget({ offset: 10, query: "needle" }), "needle", "preferred key beats first key");
  assert.equal(toolTarget({ offset: 10 }), "", "no string argument → no target");
  assert.equal(toolTarget(null), "");
  assert.equal(toolTarget({ path: "y".repeat(200) }).length, 61, "capped to one phrase");

  assert.equal(
    displayToolCalls([{ name: "orbloop:bash", args: { command: "git status" } }, { name: "orbloop:read", args: { path: "a.ts" } }, { name: "write" }, { name: "rm" }]),
    "bash git status、read a.ts、write…",
  );
  assert.equal(displayToolCalls([]), "工具");
});

test("silentStepNotice: what is running, which todo, and what the last result was", () => {
  const line = silentStepNotice({
    step: 6,
    silentSteps: 3,
    calls: [{ name: "orbloop:read", args: { path: "src/repl.ts" } }],
    todo: "修 #99 收尾",
    lastResult: { name: "read", success: false, firstLine: "ENOENT: no such file" },
  });
  assert.match(line, /连续 3 步没有正文/);
  assert.match(line, /第 6 步正在执行 read src\/repl\.ts/);
  assert.match(line, /当前待办：修 #99 收尾/);
  assert.match(line, /上一条结果（read 失败）：「ENOENT: no such file」/);
  assert.equal(line.includes("\n"), false, "one screen line");
  // No previous result yet → the tail is simply absent, not a dangling label.
  const bare = silentStepNotice({ step: 1, silentSteps: 3, calls: [{ name: "read" }], lastResult: null });
  assert.equal(bare.includes("上一条结果"), false);
  assert.equal(bare.includes("当前待办"), false);
  assert.match(bare, /第 1 步正在执行 read/);
});

test("noBodyTurnNotice: fixed sentence + this turn's own numbers, per exit path", () => {
  const base = { steps: 4, llmCalls: 4, toolCalls: 7, lastResult: { name: "read", success: true, firstLine: "42 lines" } };

  const completed = noBodyTurnNotice({ ...base, exit: "completed" });
  assert.match(completed, /本轮没有任何正文/);
  assert.match(completed, /本轮 4 步 \/ 7 次工具调用/);
  assert.match(completed, /最后一条结果（read 成功）：「42 lines」/);
  assert.equal(completed.includes("\n"), false, "one screen line");

  assert.match(noBodyTurnNotice({ ...base, exit: "limit", limitReason: "max steps reached (4)" }), /步数\/预算上限停下（max steps reached \(4\)）/);
  assert.match(noBodyTurnNotice({ ...base, exit: "empty_completion" }), /连续空回复被硬停/);
  assert.match(noBodyTurnNotice({ ...base, exit: "error" }), /错误恢复失败后放弃/);
  assert.match(noBodyTurnNotice({ ...base, exit: "interrupted" }), /被中断/);
  assert.match(noBodyTurnNotice({ ...base, exit: "loop_detected" }), /死循环/);

  // The count definition only earns its space when the numbers disagree.
  const skewed = noBodyTurnNotice({ ...base, steps: 4, llmCalls: 3, exit: "completed" });
  assert.match(skewed, /（LLM 回复 3 次）/);
  assert.equal(completed.includes("LLM 回复"), false, "steps === llmCalls → no extra counter");
});

// ---- wiring: every exit path reaches the same close-out --------------------

test("exit paths share one close-out: normal end, step limit, empty hard stop, error give-up", async () => {
  const cases: Array<{ name: string; expect: RegExp; provider: any; registry?: any; env?: Record<string, string> }> = [
    {
      // finish_task without a summary is a normal end with no body byte.
      name: "normal (finish_task)",
      expect: /本轮正常结束/,
      registry: finishRegistry,
      provider: scripted([async function* () {
        yield { type: "tool_use_start", id: "f1", name: "orbloop_finish_task" };
        yield { type: "tool_use_stop", id: "f1", name: "orbloop_finish_task", parsedArgs: {} };
        yield { type: "finish", finishReason: "tool_calls" };
      }]),
    },
    {
      name: "step limit",
      expect: /步数\/预算上限停下（max steps reached \(2\)）/,
      provider: scripted([silentToolStep(1), silentToolStep(2)]),
      env: { ORBLOOP_MAX_STEPS: "2" },
    },
    {

      name: "empty-reply hard stop",
      expect: /连续空回复被硬停/,
      provider: scripted([async function* () { yield { type: "finish", finishReason: "stop" }; }]),
    },
    {
      name: "give-up after error recovery",
      expect: /错误恢复失败后放弃/,
      provider: { call: () => { throw Object.assign(new Error("401 Unauthorized: invalid api key"), { status: 401 }); } },
    },
  ];

  for (const c of cases) {
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0", ...(c.env ?? {}) });
    const chat = captureChat();
    const screen = captureScreen();
    try {
      setupLoop(c.provider, c.registry);
      await seam.queryLoop(`exit path: ${c.name}`);
    } finally {
      screen.stop();
      chat.stop();
      setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
    }

    const printed = rowsWith(screen.text(), CLOSE_MARK);
    assert.equal(printed.length, 1, `${c.name}: exactly one close-out line on the terminal, got ${printed.length}`);
    assert.match(printed[0], c.expect, `${c.name}: the line says why the turn ended`);
    // The same composed string reaches the desktop chat channel (#93/#97 rule).
    const chatLine = chat.messages.find((m) => m.includes(CLOSE_MARK));
    assert.ok(chatLine, `${c.name}: the desktop sink must receive the close-out too`);
    assert.ok(printed[0].includes(chatLine) || chatLine.includes(CLOSE_MARK), `${c.name}: both surfaces carry the same copy`);
  }
});

test("a silent turn's close-out carries the turn's numbers and the last result", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: "3", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const chat = captureChat();
  const screen = captureScreen();
  try {
    setupLoop(scripted([silentToolStep(1), silentToolStep(2), silentToolStep(3)]));
    await seam.queryLoop("look around silently");
  } finally {
    screen.stop();
    chat.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const line = rowsWith(screen.text(), CLOSE_MARK)[0] ?? "";
  // 3 steps ran; the third model reply's tool call was dropped by the limit, so
  // the numbers legitimately disagree (steps 3 / tool calls 2) — that is exactly
  // the reconciliation the line exists for.
  assert.match(line, /本轮 3 步 \/ 2 次工具调用/, "steps and tool invocations are the turn's own counts");
  assert.match(line, /最后一条结果（read 成功）：「ok」/, "the last tool result's first line is quoted");
  assert.match(line, /步数\/预算上限停下（max steps reached \(3\)）/, "a limit stop says which limit");
});

test("a normal turn with body text gets no close-out and no status line", async () => {
  setEnv({ ORBLOOP_SILENT_STEP_NOTICE: "3", ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const screen = captureScreen();
  try {
    // One narrated tool step, then the answer: text exists, so nothing is added.
    setupLoop(scripted([narratedToolStep(1), textStep("发行时间是 2019-03-29。")]));
    await seam.queryLoop("查一首歌的发行时间");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_SILENT_STEP_NOTICE: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const text = screen.text();
  assert.equal(text.includes(CLOSE_MARK), false, "a turn that spoke must not get a fallback line");
  assert.equal(text.includes(HEART_MARK), false, "a narrated step resets the silent counter");
  assert.ok(text.includes("发行时间是 2019-03-29。"), "the reply itself is untouched");
});

test("6 silent steps: one status line every 3 steps, nothing in between", async () => {
  setEnv({ ORBLOOP_SILENT_STEP_NOTICE: "3", ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const screen = captureScreen();
  try {
    setupLoop(scripted([
      silentToolStep(1), silentToolStep(2), silentToolStep(3),
      silentToolStep(4), silentToolStep(5), silentToolStep(6),
      textStep("查完了：发行时间是 2019-03-29。"),
    ]));
    await seam.queryLoop("silently look around");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_SILENT_STEP_NOTICE: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const lines = rowsWith(screen.text(), HEART_MARK);
  assert.equal(lines.length, 2, `one line at step 3 and one at step 6, got ${lines.length}: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /连续 3 步没有正文：第 3 步正在执行 read silent-3\.txt/, "the step says which file it is reading");
  assert.match(lines[0], /上一条结果（read 成功）：「ok」/);
  assert.match(lines[1], /连续 6 步没有正文：第 6 步正在执行 read silent-6\.txt/);
  // Steps 4 and 5 are silent too — the line must not repeat for each of them.
  assert.equal(lines.filter((l) => /第 4 步|第 5 步/.test(l)).length, 0);
  // The turn did answer in the end, so it gets no fallback close-out.
  assert.equal(screen.text().includes(CLOSE_MARK), false);
});

test("the status line names the current todo and quotes a sanitized first line", async () => {
  setEnv({ ORBLOOP_SILENT_STEP_NOTICE: "3", ORBLOOP_MAX_STEPS: "4", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const screen = captureScreen();
  try {
    setupLoop(
      scripted([silentToolStep(1), silentToolStep(2), silentToolStep(3)]),
      readRegistry,
      // A real tool line: colour codes, a control byte and a second line.
      { execute: async () => ({ success: true, output: "\x1b[31m构建失败\x1b[0m\x07\n第二行细节" }) },
    );
    seam.setTodos([{ id: "t1", content: "修 #99 收尾", status: "in_progress" }, { id: "t2", content: "写测试", status: "pending" }]);
    await seam.queryLoop("silently look around");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_SILENT_STEP_NOTICE: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const text = screen.text();
  const line = rowsWith(text, HEART_MARK)[0] ?? "";
  assert.match(line, /当前待办：修 #99 收尾/, "the todo in progress explains what the silent work serves");
  assert.match(line, /上一条结果（read 成功）：「构建失败」/, "ANSI/control bytes are stripped, only the first line is quoted");
  assert.equal(line.includes("\x1b"), false, "no colour codes in the line orbloop writes in its own voice");
  assert.match(rowsWith(text, CLOSE_MARK)[0] ?? "", /最后一条结果（read 成功）：「构建失败」/, "the close-out quotes the same clean first line");
});

test("ORBLOOP_SILENT_STEP_NOTICE=0 silences the status line; 2 doubles it", async () => {
  for (const [value, expected] of [["0", 0], ["2", 3]] as const) {
    setEnv({ ORBLOOP_SILENT_STEP_NOTICE: value, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
    const screen = captureScreen();
    try {
      setupLoop(scripted([
        silentToolStep(1), silentToolStep(2), silentToolStep(3), silentToolStep(4), silentToolStep(5), silentToolStep(6),
        textStep("done"),
      ]));
      await seam.queryLoop("silently look around");
    } finally {
      screen.stop();
      setEnv({ ORBLOOP_SILENT_STEP_NOTICE: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
    }
    assert.equal(rowsWith(screen.text(), HEART_MARK).length, expected, `ORBLOOP_SILENT_STEP_NOTICE=${value}`);
  }
});

test("the close-out reaches the terminal with no engine sink attached at all", async () => {
  // #93/#97 lesson: errToChat() is a no-op in the CLI. A line routed only there
  // disappears exactly for the terminal user this bug was reported by.
  setEnv({ ORBLOOP_MAX_STEPS: "2", ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  repl.setEngineSink(null);
  const screen = captureScreen();
  try {
    setupLoop(scripted([silentToolStep(1), silentToolStep(2)]));
    await seam.queryLoop("look around silently");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const lines = rowsWith(screen.text(), CLOSE_MARK);
  assert.equal(lines.length, 1, "the terminal gets the line without any desktop channel");
  assert.match(lines[0], /本轮 2 步 \/ 1 次工具调用/);
});

test("the same close-out also covers loop stop and user interrupt", async () => {
  setEnv({ ORBLOOP_SILENT_STEP_NOTICE: "3", ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const cases: Array<{ name: string; expect: RegExp; provider: any }> = [
    {
      // 5 identical calls → the in-turn repeat detector ends the turn.
      name: "repeated tool calls",
      expect: /死循环/,
      provider: scripted(Array.from({ length: 5 }, () => sameToolStep())),
    },
    {
      // A user interrupt surfaces as an abort, not as a provider failure.
      name: "abort",
      expect: /被中断/,
      provider: { call: () => { throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" }); } },
    },
  ];

  for (const c of cases) {
    const screen = captureScreen();
    const chat = captureChat();
    try {
      setupLoop(c.provider);
      await seam.queryLoop(`exit path: ${c.name}`);
    } finally {
      screen.stop();
      chat.stop();
    }
    const lines = rowsWith(screen.text(), CLOSE_MARK);
    assert.equal(lines.length, 1, `${c.name}: exactly one close-out line, got ${JSON.stringify(lines)}`);
    assert.match(lines[0], c.expect, `${c.name}: the line names the real reason`);
    assert.ok(chat.messages.some((m) => m.includes(CLOSE_MARK)), `${c.name}: the desktop channel gets it too`);
  }
  setEnv({ ORBLOOP_SILENT_STEP_NOTICE: undefined, ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
});

test("finish_task WITH a summary is a turn that spoke: no close-out", async () => {
  setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  const screen = captureScreen();
  try {
    setupLoop(scripted([async function* () {
      yield { type: "tool_use_start", id: "f1", name: "orbloop_finish_task" };
      yield { type: "tool_use_stop", id: "f1", name: "orbloop_finish_task", parsedArgs: { summary: "发行时间是 2019-03-29。" } };
      yield { type: "finish", finishReason: "tool_calls" };
    }]), finishRegistry);
    await seam.queryLoop("查一首歌的发行时间");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  assert.equal(screen.text().includes(CLOSE_MARK), false, "a summary is the turn's own closing words");
});

test("an exception thrown inside the loop body still reaches the close-out", async () => {
  // The REASON+ACT block lives inside the loop's try (repl.ts), whose catch
  // always breaks or continues — so a throwing step cannot skip the close-out.
  setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: "0", ORBLOOP_TURN_TIMEOUT_MS: "0", ORBLOOP_LLM_TIMEOUT_MS: "0" });
  let resolutions = 0;
  const exploding = {
    listAll: readRegistry.listAll,
    resolve: (fqn: string) => {
      if (++resolutions > 1) throw new Error("registry exploded mid-loop");
      return { fqn, dangerous: false };
    },
  };
  const screen = captureScreen();
  try {
    setupLoop(scripted([silentToolStep(1)]), exploding);
    await seam.queryLoop("look around, then explode");
  } finally {
    screen.stop();
    setEnv({ ORBLOOP_MAX_STEPS: undefined, ORBLOOP_TURN_MAX_TOKENS: undefined, ORBLOOP_TURN_TIMEOUT_MS: undefined, ORBLOOP_LLM_TIMEOUT_MS: undefined });
  }
  const lines = rowsWith(screen.text(), CLOSE_MARK);
  assert.equal(lines.length, 1, "the crash path is still a turn exit");
  assert.match(lines[0], /错误恢复失败后放弃/);
});

