// Direct tests for the extracted permission asker: modes, cache, desktop
// delegate, caution policy, JIT grants and serialization (non-TTY paths).
//
// Issue #59 lives here: one approval must never widen into `tool:"*"` + session,
// `[A]` needs a second explicit confirm, and a session-wide grant never covers
// write/edit/rm/bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPermissionAsker } from "../src/security/permission-ask.js";
import { SESSION_ALL_EXCLUDED_TOOL_KEYS } from "../src/security/grant-scope.js";

function makeState(over: any = {}): any {
  const requested: any[] = [];
  return {
    requested,
    state: {
      permissionMode: "ask", permissionCache: new Set<string>(), _permChain: Promise.resolve(),
      services: {
        config: { security: {} },
        permissionDelegate: null,
        // Mirrors JitPermissionManager.request: the grant descriptor is what the
        // audit line records, so tests assert on it directly.
        jitPermissions: {
          request: (agentId: string, tool: string, reason: string, scope: string, options?: any) => {
            const grant = options?.grant ?? {};
            requested.push({ agentId, tool, reason, scope, ...grant });
            return { tokenId: `tok-${tool}`, tool, scope, ...grant };
          },
        },
      },
      ...over,
    },
  };
}
const lines: string[] = [];
const deps = (state: any, jitTokens = new Map<string, any>()): any => ({ state, jitTokens, write: (s: string) => lines.push(s), stdin: { isTTY: false }, stdout: { write: () => true } });

test("ask: non-TTY denies by default; cache/mode auto-allow issue JIT tokens; caution block/confirm respected", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  const a = createPermissionAsker(deps(state, jit)).ask;
  lines.length = 0;
  assert.equal(await a("orbloop_bash", { command: "rm x" }), false);
  assert.match(lines.join("\n"), /non-interactive stdin/);
  assert.equal(jit.size, 0, "a denial must not leave a token behind");
  state.permissionCache.add("orbloop_bash");
  assert.equal(await a("orbloop_bash", { command: "rm x" }), true, "session cache allows the exact tool");
  state.permissionCache.clear();
  state.permissionMode = "bypass";
  assert.equal(await a("orbloop_bash", { command: "rm x" }), true, "bypass auto-allows");
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"), "bypass grants wildcard JIT token");
  assert.equal(requested[0].scope, "session");
  // bypass is an explicit config mode, so its wildcard really covers everything.
  assert.deepEqual(requested[0].excludedTools, [], "bypass token carries no carve-outs");
  assert.equal(requested[0].grantedScope, "all");
  state.permissionCache.clear(); jit.clear(); requested.length = 0;
  state.permissionMode = "accept-edits";
  assert.equal(await a("orbloop_write", { path: "a" }), true, "accept-edits auto-allows write");
  assert.ok(jit.has("orbloop:write"));
  assert.equal(requested[0].tool, "orbloop:write", "accept-edits grants just that tool");
  assert.equal(requested[0].grantedScope, "tool");
  assert.equal(await a("orbloop_bash", {}), false, "accept-edits does not allow bash");
  state.permissionMode = "ask"; state.permissionCache.clear(); jit.clear();
  state.services.config.security.cautionPolicy = "block";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "caution block denies");
  state.permissionCache.add("*");
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "caution block overrides cache");
  state.services.config.security.cautionPolicy = "confirm";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "non-TTY confirm still denies");
});

test("ask: desktop delegate maps allow/session/all to cache+JIT; all needs a second confirm; confirm uses one-shot; errors deny", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  const calls: Array<{ tool: string; confirmAll?: boolean }> = [];
  let decision: any = true;
  state.services.permissionDelegate = async (tool: string, _args: any, _caution?: string, _explicitOnly?: boolean, confirmAll?: boolean) => {
    calls.push({ tool, confirmAll });
    return decision;
  };
  const a = createPermissionAsker(deps(state, jit)).ask;
  assert.equal(await a("orbloop_bash", {}), true);
  assert.ok(jit.has("orbloop:bash"));
  assert.equal(requested.at(-1).scope, "one-shot");
  decision = "session";
  assert.equal(await a("orbloop_read", {}), true);
  assert.equal(state.permissionCache.has("orbloop_read"), true);
  assert.equal(requested.at(-1).scope, "session");
  // "session" is one exact tool: it must not open write/bash.
  assert.equal(state.permissionCache.has("*"), false, "a single-tool grant never sets the wildcard");
  decision = "all";
  calls.length = 0;
  assert.equal(await a("orbloop_curl", {}), true);
  assert.deepEqual(calls.map((c) => c.confirmAll), [undefined, true], "the all-tools choice is asked twice");
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"));
  assert.equal(requested.at(-1).grantedScope, "all");
  assert.equal(requested.at(-1).triggerTool, "orbloop_curl");
  assert.deepEqual(requested.at(-1).excludedTools, [...SESSION_ALL_EXCLUDED_TOOL_KEYS]);
  state.permissionCache.clear(); jit.clear();
  decision = false;
  assert.equal(await a("orbloop_write", {}), false);
  assert.equal(jit.size, 0, "deny leaves no token");
  // caution=confirm: any approval becomes one-shot only (even "session")
  state.permissionCache.clear(); jit.clear(); decision = "session";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), true);
  assert.equal(jit.has("orbloop:bash"), true);
  assert.equal(requested.at(-1).scope, "one-shot");
  assert.equal(state.permissionCache.size, 0);
  state.services.permissionDelegate = async () => { throw new Error("delegate failed"); };
  assert.equal(await a("orbloop_bash", {}), false, "delegate error denies");
});

test("desktop all-tools is refused unless the confirm dialog also answers all, and never for write/bash (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  async function run(answers: any[], tool = "orbloop_curl") {
    const { state, requested } = makeState();
    const jit = new Map<string, any>();
    const calls: Array<{ confirmAll?: boolean }> = [];
    let i = 0;
    state.services.permissionDelegate = async (_t: string, _a: any, _c?: string, _e?: boolean, confirmAll?: boolean) => {
      calls.push({ confirmAll });
      return answers[Math.min(i++, answers.length - 1)];
    };
    const ok = await createPermissionAsker(deps(state, jit)).ask(tool, {});
    return { ok, state, jit, requested, calls, printed: lines.join("\n") };
  }
  // One click ("all") alone must not grant anything: the confirm dialog answered
  // "allow once" is NOT a confirmation (it would be recorded wider than shown).
  const single = await run(["all", true]);
  assert.equal(single.ok, false, "an unconfirmed all-tools choice is denied");
  assert.equal(single.jit.size, 0, "no token is issued without the second confirmation");
  assert.equal(single.state.permissionCache.has("*"), false, "no wildcard is cached");
  assert.deepEqual(single.calls.map((c) => !!c.confirmAll), [false, true]);
  // Cancel on the confirm dialog → deny, nothing granted.
  const cancelled = await run(["all", false]);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.jit.size, 0);
  assert.equal(cancelled.requested.length, 0, "a cancelled confirmation writes no audit line");
  // Confirmed twice → granted, with the carve-outs the dialog named.
  const confirmed = await run(["all", "all"]);
  assert.equal(confirmed.ok, true);
  assert.deepEqual(confirmed.requested.at(-1).excludedTools, [...SESSION_ALL_EXCLUDED_TOOL_KEYS]);
  assert.match(confirmed.requested.at(-1).reason, /ALL other tools \(session\) except write \/ edit \/ rm \/ bash/);
  assert.match(confirmed.printed, /✓ 已允许 其它所有工具（本会话，1 小时；含 curl \/ docker \/ db \/ groups，write \/ edit \/ rm \/ bash 仍逐次询问）/);
  // "all" while write/bash ask is refused outright: that grant does not cover them.
  const write = await run(["all", "all"], "orbloop_write");
  assert.equal(write.ok, false);
  assert.equal(write.jit.size, 0);
  assert.equal(write.state.permissionCache.has("*"), false);
  assert.equal(write.calls.length, 1, "no confirm dialog is even opened for a protected tool");
});

test("askLocked serializes concurrent prompts through _permChain", async () => {
  const { state } = makeState();
  const order: number[] = [];
  state.services.permissionDelegate = async () => { order.push(order.length); await new Promise((r) => setTimeout(r, 10)); return false; };
  const asker = createPermissionAsker(deps(state, new Map()));
  await Promise.all([asker.askLocked("orbloop_bash", {}), asker.askLocked("orbloop_write", {})]);
  assert.deepEqual(order, [0, 1]);
  assert.ok(state._permChain instanceof Promise);
});

test("desktop delegate receives caution + explicitOnly for the readable permission dialog", async () => {
  const { state } = makeState();
  state.services.config.security.cautionPolicy = "confirm";
  let seen: { caution?: string; explicitOnly?: boolean } | null = null;
  state.services.permissionDelegate = async (_tool: string, _args: any, caution?: string, explicitOnly?: boolean) => {
    seen = { caution, explicitOnly };
    return true;
  };
  const asker = createPermissionAsker(deps(state, new Map()));
  assert.equal(await asker.ask("orbloop_bash", { command: "rm x" }, null, "recursive delete inside workspace"), true);
  assert.equal(seen!.caution, "recursive delete inside workspace");
  assert.equal(seen!.explicitOnly, true);
  seen = null;
  assert.equal(await asker.ask("orbloop_write", { path: "a" }), true);
  assert.equal(seen!.caution, undefined);
  assert.equal(seen!.explicitOnly, false);
});

/** Fake TTY stdin, so the interactive y/a/A/n branch can be pressed in a test. */
function fakeTty(): any {
  const stdin: any = new EventEmitter();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (v: boolean) => { stdin.isRaw = v; };
  stdin.resume = () => {};
  stdin.pause = () => {};
  return stdin;
}

async function press(tool: string, keys: string[], args: any = { url: "https://example.test" }) {
  const out: string[] = [];
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  const stdin = fakeTty();
  const asker = createPermissionAsker({ state, jitTokens: jit, write: (s: string) => out.push(s), stdin, stdout: { write: (s: string) => out.push(s) } } as any);
  const pending = asker.ask(tool, args, { pause: () => {}, resume: () => {} } as any);
  let settled = false;
  // Let the promise settle between keypresses so a two-step prompt is really read
  // in two steps instead of both keys landing in the same tick.
  pending.then(() => { settled = true; }, () => { settled = true; });
  for (const key of keys) {
    await new Promise((r) => setTimeout(r, 5));
    stdin.emit("data", Buffer.from(key));
  }
  const ok = await pending;
  return { ok, state, jit, requested, printed: out.join("\n"), settled };
}

test("[a] grants only that one tool: the token is never tool:\"*\" and other tools keep asking (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const one = await press("orbloop_curl", ["a"]);
  assert.equal(one.ok, true);
  assert.equal(one.state.permissionCache.has("orbloop_curl"), true);
  assert.equal(one.state.permissionCache.has("*"), false, "a single-tool grant never sets the wildcard");
  assert.equal(one.requested.at(-1).tool, "orbloop:curl");
  assert.notEqual(one.requested.at(-1).tool, "*", "the audit line must not be widened to a wildcard");
  assert.equal(one.requested.at(-1).grantedScope, "tool");
  assert.deepEqual(one.requested.at(-1).grantedTools, ["orbloop:curl"]);
  assert.equal(one.requested.at(-1).triggerTool, "orbloop_curl");
  assert.equal(one.requested.at(-1).scope, "session");
  assert.match(one.requested.at(-1).reason, /^User granted: curl \(this tool only\)$/);
  assert.match(one.printed, /已允许 curl（本会话，仅此工具；其它工具仍会询问）/);
  // A different tool is still prompted (no TTY here → denied, proving no bypass).
  const { state } = makeState();
  const jit = new Map<string, any>();
  state.permissionCache.add("orbloop_curl");
  const a = createPermissionAsker(deps(state, jit)).ask;
  lines.length = 0;
  assert.equal(await a("orbloop_write", { path: "x" }), false, "write still asks after a curl grant");
  assert.match(lines.join("\n"), /non-interactive stdin/);
  assert.equal(jit.size, 0);
});

test("[A] needs a second explicit confirm; first keypress grants nothing (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  const out: string[] = [];
  const stdin = fakeTty();
  const asker = createPermissionAsker({ state, jitTokens: jit, write: (s: string) => out.push(s), stdin, stdout: { write: (s: string) => out.push(s) } } as any);
  const pending = asker.ask("orbloop_curl", {}, { pause: () => {}, resume: () => {} } as any);
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  stdin.emit("data", Buffer.from("A"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, false, "one keypress must not resolve the prompt");
  assert.equal(state.permissionCache.has("*"), false, "nothing is cached before the confirmation");
  assert.equal(jit.size, 0, "nothing is signed before the confirmation");
  assert.equal(requested.length, 0, "nothing is audited before the confirmation");
  assert.match(out.join("\n"), /确认放开「其它所有工具」？/);
  assert.match(out.join("\n"), /范围：本会话 1 小时内的所有工具，但 write \/ edit \/ rm \/ bash 除外/);
  assert.match(out.join("\n"), /含 curl \/ docker \/ db \/ groups 等有副作用的工具/);
  assert.match(out.join("\n"), /mkdir 这类未标记危险的写操作本来就不询问/);
  assert.match(out.join("\n"), /按 .*y.* 确认（大写 Y 同） \/ 回车、空格、其它任意键取消/, "the confirm keys are stated literally");
  assert.match(out.join("\n"), /\[A\].*其它所有工具（本会话；含 curl \/ docker \/ db \/ groups/, "the offer names what it covers");
  assert.match(out.join("\n"), /lways this tool（仅此工具）/, "the a/A keys read differently");
  stdin.emit("data", Buffer.from("y"));
  assert.equal(await pending, true);
  assert.equal(state.permissionCache.has("*"), true);
  assert.equal(requested.at(-1).tool, "*");
  assert.equal(requested.at(-1).grantedScope, "all");
  assert.equal(requested.at(-1).triggerTool, "orbloop_curl");
  assert.deepEqual(requested.at(-1).excludedTools, [...SESSION_ALL_EXCLUDED_TOOL_KEYS]);
  assert.equal(requested.at(-1).reason, "User granted ALL other tools (session) except write / edit / rm / bash (prompted for: curl)");
  assert.match(out.join("\n"), /✓ 已允许 其它所有工具（本会话，1 小时；含 curl \/ docker \/ db \/ groups，write \/ edit \/ rm \/ bash 仍逐次询问）/);
});

test("[A] confirm accepts only a literal y: Enter, Space, newline and empty input all cancel (#59 review)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  // Enter/Space trim to "" and used to fall through `isYes` — i.e. a stray <CR>
  // after [A] granted every tool, while the prompt said "其它任意键取消".
  for (const key of ["\r", " ", "\n", "", "\t", "n", "q"]) {
    const r = await press("orbloop_curl", ["A", key]);
    assert.equal(r.ok, false, `confirm key ${JSON.stringify(key)} must cancel`);
    assert.equal(r.state.permissionCache.size, 0, `confirm key ${JSON.stringify(key)}: no cache entry`);
    assert.equal(r.jit.size, 0, `confirm key ${JSON.stringify(key)}: no token`);
    assert.equal(r.requested.length, 0, `confirm key ${JSON.stringify(key)}: no audit line`);
    assert.match(r.printed, /已取消：「其它所有工具」授权未确认，本次调用被拒绝/);
  }
  // The documented literal keys do confirm (lower and upper case y).
  for (const key of ["y", "Y"]) {
    const r = await press("orbloop_curl", ["A", key]);
    assert.equal(r.ok, true, `confirm key ${JSON.stringify(key)} grants`);
    assert.deepEqual(r.requested.at(-1).excludedTools, [...SESSION_ALL_EXCLUDED_TOOL_KEYS]);
  }
});

test("[A] cancelled at the confirm step denies and writes no token (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const all = await press("orbloop_curl", ["A", "n"]);
  assert.equal(all.ok, false, "cancelling the second step denies the call");
  assert.equal(all.state.permissionCache.size, 0, "no cache entry survives a cancelled grant");
  assert.equal(all.jit.size, 0, "no token survives a cancelled grant");
  assert.equal(all.requested.length, 0, "no audit line survives a cancelled grant");
  assert.match(all.printed, /已取消：「其它所有工具」授权未确认，本次调用被拒绝/);
});

test("write/edit/rm/bash never accept an all-tools grant while they are the tool asking (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  for (const tool of ["orbloop_write", "orbloop_edit", "orbloop_rm", "orbloop_bash"]) {
    const r = await press(tool, ["A", "a"]);
    assert.equal(r.ok, true, `${tool}: [a] still grants the tool itself`);
    assert.equal(r.state.permissionCache.has("*"), false, `${tool}: [A] must not start a session-wide grant`);
    assert.equal(r.jit.has(tool.replace("_", ":")), true, `${tool}: only that tool is signed`);
    assert.equal(r.jit.size, 1);
    assert.equal(r.requested.at(-1).grantedScope, "tool");
    assert.match(r.printed, /「其它所有工具」授权不含 write \/ edit \/ rm \/ bash/);
    assert.doesNotMatch(r.printed, /其它所有工具（本会话/, "no [A] offer for the carve-out tools");
  }
});

test("a session-wide grant still leaves write/bash asking (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const granted = await press("orbloop_curl", ["A", "y"]);
  assert.equal(granted.ok, true);
  const { state } = granted;
  const jit = new Map<string, any>();
  const a = createPermissionAsker(deps(state, jit)).ask;
  lines.length = 0;
  assert.equal(await a("orbloop_write", { path: "x" }), false, "write asks even with * cached");
  assert.match(lines.join("\n"), /non-interactive stdin/);
  assert.equal(jit.size, 0);
  lines.length = 0;
  assert.equal(await a("orbloop_bash", { command: "echo hi > x" }), false, "bash asks even with * cached");
  assert.match(lines.join("\n"), /non-interactive stdin/);
  lines.length = 0;
  // …while a tool outside the carve-outs is still covered by the same grant.
  assert.equal(await a("orbloop_webfetch", { url: "https://example.test" }), true);
  assert.equal(lines.length, 0, "covered tools do not re-prompt");
});

test("rejecting a prompt produces no token at all (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  for (const keys of [["n"], ["x"], ["A", "n"]]) {
    const r = await press("orbloop_curl", keys);
    assert.equal(r.ok, false);
    assert.equal(r.jit.size, 0, `keys ${keys.join("")}: no token`);
    assert.equal(r.state.permissionCache.size, 0, `keys ${keys.join("")}: no cache entry`);
    assert.equal(r.requested.length, 0, `keys ${keys.join("")}: no audit record`);
  }
});

test("askExplicit (protected delete): asks despite [A]/[a]/bypass cache, never writes the cache, one-shot only", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  // What a real session can already hold: an [A] session-wide grant, an [a]
  // "always this tool" for the prompt name itself, and the bypass config mode.
  state.permissionCache.add("*");
  state.permissionCache.add("delete_protected_path");
  state.permissionCache.add("orbloop_rm");
  state.permissionMode = "bypass";
  const before = [...state.permissionCache].sort();
  const calls: Array<{ tool: string; args: any; explicitOnly?: boolean }> = [];
  state.services.permissionDelegate = async (tool: string, args: any, _caution?: string, explicitOnly?: boolean) => {
    calls.push({ tool, args, explicitOnly });
    return "all"; // a client that offers a wider answer anyway must grant nothing wider
  };
  const a = createPermissionAsker(deps(state, jit)).askExplicit;
  const path = "/ws/node_modules";
  assert.equal(await a("delete_protected_path", { path }, null, "受保护删除目标（node_modules）"), true);
  assert.equal(calls.length, 1, "still asks: [A]/[a]/bypass never answer this question");
  assert.equal(calls[0].explicitOnly, true, "desktop is told explicitOnly → no all/session options");
  assert.deepEqual(calls[0].args, { path }, "every call carries the concrete path");
  assert.deepEqual([...state.permissionCache].sort(), before, "the asker neither writes nor clears the cache");
  assert.equal(requested.at(-1).scope, "one-shot", "the signed token is one-shot, never session");
  assert.equal(jit.has("*"), false, "no wildcard token from this prompt");

  // Second call asks again (nothing was cached by the first).
  assert.equal(await a("delete_protected_path", { path: "/ws/node_modules/pkg" }), true);
  assert.equal(calls.length, 2, "the next protected delete is a new question");
  assert.equal(calls[1].args.path, "/ws/node_modules/pkg", "with its own target");

  // No delegate and no TTY → deny, never auto-allow.
  state.services.permissionDelegate = null;
  assert.equal(await a("delete_protected_path", { path }), false, "non-TTY denies");
});

test("askExplicitLocked serializes the protected-delete questions through _permChain too", async () => {
  const { state } = makeState();
  const order: number[] = [];
  state.services.permissionDelegate = async () => { order.push(order.length); await new Promise((r) => setTimeout(r, 10)); return true; };
  const asker = createPermissionAsker(deps(state, new Map()));
  const [a, b] = await Promise.all([
    asker.askExplicitLocked("delete_protected_path", { path: "/ws/node_modules" }, null, "受保护删除目标（node_modules）"),
    asker.askExplicitLocked("delete_protected_path", { path: "/ws/node_modules/pkg" }, null, "受保护删除目标（node_modules）"),
  ]);
  assert.deepEqual([a, b], [true, true], "both confirmed");
  assert.deepEqual(order, [0, 1], "the second question waits for the first (single stdin listener)");
  assert.ok(state._permChain instanceof Promise);
});
