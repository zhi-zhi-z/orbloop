// Direct tests for the extracted permission asker: modes, cache, desktop
// delegate, caution policy, JIT grants and serialization (non-TTY paths).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPermissionAsker } from "../src/security/permission-ask.js";

function makeState(over: any = {}): any {
  const requested: any[] = [];
  return {
    requested,
    state: {
      permissionMode: "ask", permissionCache: new Set<string>(), _permChain: Promise.resolve(),
      services: {
        config: { security: {} },
        permissionDelegate: null,
        jitPermissions: { request: (agentId: string, tool: string, reason: string, scope: string) => { requested.push({ agentId, tool, reason, scope }); return { tokenId: `tok-${tool}`, tool, scope }; } },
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
  state.permissionCache.add("orbloop_bash");
  assert.equal(await a("orbloop_bash", { command: "rm x" }), true, "session cache allows");
  state.permissionCache.clear();
  state.permissionMode = "bypass";
  assert.equal(await a("orbloop_bash", { command: "rm x" }), true, "bypass auto-allows");
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"), "bypass grants wildcard JIT token");
  assert.equal(requested[0].scope, "session");
  state.permissionCache.clear(); jit.clear();
  state.permissionMode = "accept-edits";
  assert.equal(await a("orbloop_write", { path: "a" }), true, "accept-edits auto-allows write");
  assert.ok(jit.has("orbloop:write"));
  assert.equal(await a("orbloop_bash", {}), false, "accept-edits does not allow bash");
  state.permissionMode = "ask"; state.permissionCache.clear(); jit.clear();
  state.services.config.security.cautionPolicy = "block";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "caution block denies");
  state.permissionCache.add("*");
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "caution block overrides cache");
  state.services.config.security.cautionPolicy = "confirm";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), false, "non-TTY confirm still denies");
});

test("ask: desktop delegate maps allow/session/all to cache+JIT; confirm uses one-shot; errors deny", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  let decision: any = true;
  state.services.permissionDelegate = async () => decision;
  const a = createPermissionAsker(deps(state, jit)).ask;
  assert.equal(await a("orbloop_bash", {}), true);
  assert.ok(jit.has("orbloop:bash"));
  assert.equal(requested.at(-1).scope, "one-shot");
  decision = "session";
  assert.equal(await a("orbloop_read", {}), true);
  assert.equal(state.permissionCache.has("orbloop_read"), true);
  assert.equal(requested.at(-1).scope, "session");
  decision = "all";
  assert.equal(await a("orbloop_write", {}), true);
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"));
  state.permissionCache.clear();
  decision = false;
  assert.equal(await a("orbloop_write", {}), false);
  // caution=confirm: any approval becomes one-shot only (even "session")
  state.permissionCache.clear(); jit.clear(); decision = "session";
  assert.equal(await a("orbloop_bash", {}, null, "danger"), true);
  assert.equal(jit.has("orbloop:bash"), true);
  assert.equal(requested.at(-1).scope, "one-shot");
  assert.equal(state.permissionCache.size, 0);
  state.services.permissionDelegate = async () => { throw new Error("delegate failed"); };
  assert.equal(await a("orbloop_bash", {}), false, "delegate error denies");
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

test("A names the tool that raised the prompt and states its scope; a says other tools still ask (#59)", async () => {
  delete process.env.ORBLOOP_CAUTION_POLICY;
  async function press(key: string) {
    const out: string[] = [];
    const { state, requested } = makeState();
    const jit = new Map<string, any>();
    const stdin = fakeTty();
    const asker = createPermissionAsker({ state, jitTokens: jit, write: (s: string) => out.push(s), stdin, stdout: { write: (s: string) => out.push(s) } } as any);
    const pending = asker.ask("orbloop_curl", { url: "https://example.test" }, { pause: () => {}, resume: () => {} } as any);
    stdin.emit("data", Buffer.from(key));
    assert.equal(await pending, true);
    return { state, jit, requested, printed: out.join("\n") };
  }
  // A grants every tool, so the audit reason has to say which tool asked, and the
  // line has to state the scope the user just accepted.
  const all = await press("A");
  assert.equal(all.state.permissionCache.has("*"), true);
  assert.equal(all.requested.at(-1).tool, "*");
  assert.equal(all.requested.at(-1).reason, "User granted ALL tools (prompted for: curl)");
  assert.match(all.printed, /已允许 ALL tools this session（1 小时，含 write\/edit\/bash 等所有工具）/);
  assert.match(all.printed, /lways this tool（其它工具仍会询问）/, "the a/A keys must read differently before the key is pressed");
  // a stays a single-tool grant, and says so.
  const one = await press("a");
  assert.equal(one.state.permissionCache.has("orbloop_curl"), true);
  assert.equal(one.state.permissionCache.has("*"), false);
  assert.equal(one.requested.at(-1).tool, "orbloop:curl");
  assert.match(one.printed, /已允许 curl（本会话，其它工具仍会询问）/);
});
