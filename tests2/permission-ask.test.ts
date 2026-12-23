// Direct tests for the extracted permission asker: modes, cache, desktop
// delegate, caution policy, JIT grants and serialization (non-TTY paths).
import { test } from "node:test";
import assert from "node:assert/strict";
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
  delete process.env.OUROBOROS_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  const a = createPermissionAsker(deps(state, jit)).ask;
  lines.length = 0;
  assert.equal(await a("ouroboros_bash", { command: "rm x" }), false);
  assert.match(lines.join("\n"), /non-interactive stdin/);
  state.permissionCache.add("ouroboros_bash");
  assert.equal(await a("ouroboros_bash", { command: "rm x" }), true, "session cache allows");
  state.permissionCache.clear();
  state.permissionMode = "bypass";
  assert.equal(await a("ouroboros_bash", { command: "rm x" }), true, "bypass auto-allows");
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"), "bypass grants wildcard JIT token");
  assert.equal(requested[0].scope, "session");
  state.permissionCache.clear(); jit.clear();
  state.permissionMode = "accept-edits";
  assert.equal(await a("ouroboros_write", { path: "a" }), true, "accept-edits auto-allows write");
  assert.ok(jit.has("ouroboros:write"));
  assert.equal(await a("ouroboros_bash", {}), false, "accept-edits does not allow bash");
  state.permissionMode = "ask"; state.permissionCache.clear(); jit.clear();
  state.services.config.security.cautionPolicy = "block";
  assert.equal(await a("ouroboros_bash", {}, null, "danger"), false, "caution block denies");
  state.permissionCache.add("*");
  assert.equal(await a("ouroboros_bash", {}, null, "danger"), false, "caution block overrides cache");
  state.services.config.security.cautionPolicy = "confirm";
  assert.equal(await a("ouroboros_bash", {}, null, "danger"), false, "non-TTY confirm still denies");
});

test("ask: desktop delegate maps allow/session/all to cache+JIT; confirm uses one-shot; errors deny", async () => {
  delete process.env.OUROBOROS_CAUTION_POLICY;
  const { state, requested } = makeState();
  const jit = new Map<string, any>();
  let decision: any = true;
  state.services.permissionDelegate = async () => decision;
  const a = createPermissionAsker(deps(state, jit)).ask;
  assert.equal(await a("ouroboros_bash", {}), true);
  assert.ok(jit.has("ouroboros:bash"));
  assert.equal(requested.at(-1).scope, "one-shot");
  decision = "session";
  assert.equal(await a("ouroboros_read", {}), true);
  assert.equal(state.permissionCache.has("ouroboros_read"), true);
  assert.equal(requested.at(-1).scope, "session");
  decision = "all";
  assert.equal(await a("ouroboros_write", {}), true);
  assert.equal(state.permissionCache.has("*"), true);
  assert.ok(jit.has("*"));
  state.permissionCache.clear();
  decision = false;
  assert.equal(await a("ouroboros_write", {}), false);
  // caution=confirm: any approval becomes one-shot only (even "session")
  state.permissionCache.clear(); jit.clear(); decision = "session";
  assert.equal(await a("ouroboros_bash", {}, null, "danger"), true);
  assert.equal(jit.has("ouroboros:bash"), true);
  assert.equal(requested.at(-1).scope, "one-shot");
  assert.equal(state.permissionCache.size, 0);
  state.services.permissionDelegate = async () => { throw new Error("delegate failed"); };
  assert.equal(await a("ouroboros_bash", {}), false, "delegate error denies");
});

test("askLocked serializes concurrent prompts through _permChain", async () => {
  const { state } = makeState();
  const order: number[] = [];
  state.services.permissionDelegate = async () => { order.push(order.length); await new Promise((r) => setTimeout(r, 10)); return false; };
  const asker = createPermissionAsker(deps(state, new Map()));
  await Promise.all([asker.askLocked("ouroboros_bash", {}), asker.askLocked("ouroboros_write", {})]);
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
  assert.equal(await asker.ask("ouroboros_bash", { command: "rm x" }, null, "recursive delete inside workspace"), true);
  assert.equal(seen!.caution, "recursive delete inside workspace");
  assert.equal(seen!.explicitOnly, true);
  seen = null;
  assert.equal(await asker.ask("ouroboros_write", { path: "a" }), true);
  assert.equal(seen!.caution, undefined);
  assert.equal(seen!.explicitOnly, false);
});
