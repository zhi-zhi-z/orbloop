// Desktop MVP integration: local tokenized server + EngineBridge over the real
// engine.ts JSONL child (deterministic providers, temp data home/workspace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDesktopServer } from "../server.mjs";
import { EngineBridge, REPO_ROOT, buildEngineSpawn } from "../bridge.mjs";
import { engineEntryPath, tsxCliPath } from "../../bin/launch.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Windows temp paths differ in casing between APIs; compare canonicalised. */
function samePath(a, b) {
  const norm = (p) => realpathSync(p).replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const x = norm(a); const y = norm(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function baseUrl(desktop) { return desktop.url.split("?")[0].replace(/\/$/, ""); }
async function api(desktop, path, body) {
  const res = await fetch(`${baseUrl(desktop)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-desktop-token": desktop.token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

test("desktop server: auth, snapshot, chat stream via bridge, status, preview, session new/switch", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-srv-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "hello.txt"), "hello desktop\n", "utf-8");
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    assert.ok(desktop.token && desktop.token.length >= 16);
    assert.ok(desktop.url.startsWith("http://127.0.0.1:"));
    const base = baseUrl(desktop);

    // Page + API require the per-launch token.
    assert.equal((await fetch(`${base}/api/snapshot`)).status, 403);
    assert.equal((await fetch(`${base}/`)).status, 403);
    const page = await fetch(desktop.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Orbloop/);
    assert.equal((await fetch(`${base}/app.js`)).status, 200, "static assets are public so the page can load before JS reads the token");

    const snap = await api(desktop, "/api/snapshot");
    assert.equal(snap.status, 200);
    assert.ok(snap.data.sessionId);
    assert.equal(snap.data.engineAlive, true);
    const firstSession = snap.data.sessionId;

    const sessions = await api(desktop, "/api/sessions");
    assert.equal(sessions.status, 200);
    assert.ok(Array.isArray(sessions.data.sessions));

    const status = await api(desktop, "/api/status");
    assert.equal(status.status, 200);
    assert.equal(status.data.status.sessionId, firstSession);
    assert.equal(typeof status.data.status.model.name, "string");
    assert.ok(status.data.status.context.ctxWin > 0);

    // Streaming chat through bridge + SSE-backed API.
    const from = desktop.bridge.events.length;
    const q = await api(desktop, "/api/query", { text: "hello desktop" });
    assert.equal(q.status, 200);
    const done = await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q.data.id, { from, timeoutMs: 30_000, label: "chat done" });
    assert.equal(done.text, "protocol-ok");
    assert.ok(desktop.bridge.events.slice(from).some((e) => e.type === "text_delta" && e.delta === "protocol-ok"));

    const preview = await api(desktop, "/api/preview", { path: join(work, "hello.txt") });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.kind, "text");
    assert.match(preview.data.preview, /hello desktop/);
    const missing = await api(desktop, "/api/preview", { path: join(work, "nope.txt") });
    assert.equal(missing.data.kind, "missing");

    // New session then switch back (child resume); history must return.
    const fresh = await api(desktop, "/api/session/new", {});
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.data.snapshot.sessionId, firstSession);
    assert.deepEqual(fresh.data.snapshot.history, []);
    const back = await api(desktop, "/api/session/switch", { id: firstSession });
    assert.equal(back.status, 200);
    assert.equal(back.data.snapshot.sessionId, firstSession);
    assert.ok(back.data.snapshot.history.length > 0, "resumed session must return history");
    assert.ok(back.data.snapshot.history.some((m) => m.role === "assistant" && String(m.content).includes("protocol-ok")));
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop server: readable permission over API, allow-once writes and file_diff reviews it", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-perm-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-permission-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const from = desktop.bridge.events.length;
    const q = await api(desktop, "/api/query", { text: "write the probe" });
    assert.equal(q.status, 200);
    const req = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from, timeoutMs: 30_000, label: "permission request" });
    assert.equal(req.tool, "orbloop_write");
    assert.equal(req.summary.title, "Write file");
    assert.equal(req.summary.target, "probe-perm.txt");
    assert.ok(req.expiresAt > Date.now());
    assert.ok(req.summary.preview.includes("approved-by-desktop"));

    // UI/API can answer the pending request; allow-once writes the file.
    const decide = await api(desktop, "/api/permission", { id: req.id, allow: true, scope: "one-shot" });
    assert.equal(decide.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q.data.id, { from, timeoutMs: 30_000, label: "permission done" });
    const written = join(work, "probe-perm.txt");
    assert.equal(existsSync(written), true);
    assert.equal(readFileSync(written, "utf-8"), "approved-by-desktop\n");

    const diff = await api(desktop, "/api/file-diff", { path: written });
    assert.equal(diff.status, 200);
    assert.equal(diff.data.baseline, true);
    assert.equal(diff.data.ok, true);
    assert.match(diff.data.diff, /\+approved-by-desktop/);

    // file_diff for a file with no baseline is an honest no-baseline result.
    const noBase = await api(desktop, "/api/file-diff", { path: join(work, "never-seen.txt") });
    assert.equal(noBase.status, 200);
    assert.equal(noBase.data.baseline, false);
    assert.equal(noBase.data.ok, true);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop server: fork current session and delete non-active sessions (active + live-owner guards)", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-session-admin-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const from = desktop.bridge.events.length;
    const q = await api(desktop, "/api/query", { text: "hello forked session" });
    assert.equal(q.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q.data.id, { from, timeoutMs: 30_000, label: "fork seed done" });
    const originalId = desktop.bridge.sessionId;

    // Fork: a new session with the conversation history, original preserved.
    const forked = await api(desktop, "/api/session/fork", {});
    assert.equal(forked.status, 200);
    assert.equal(forked.data.result.ok, true);
    const forkedId = forked.data.result.newSessionId;
    assert.ok(forkedId);
    assert.notEqual(forkedId, originalId);
    assert.ok(forked.data.sessions.some((s) => s.id === forkedId), "fork must appear in session_list");
    assert.ok(forked.data.sessions.some((s) => s.id === originalId), "original must be preserved");
    assert.equal(desktop.bridge.sessionId, originalId, "fork does not silently switch the active engine");

    // The active session cannot be deleted.
    const delActive = await api(desktop, "/api/session/delete", { id: originalId });
    assert.equal(delActive.status, 409);
    assert.match(delActive.data.error || "", /active session/i);

    // Switch to the fork; history is replayed (same id via pinned continue).
    const switched = await api(desktop, "/api/session/switch", { id: forkedId });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.snapshot.sessionId, forkedId);
    assert.ok(switched.data.snapshot.history.some((m) => m.role === "assistant" && String(m.content).includes("protocol-ok")));

    // A session still held by another live instance must not be deleted.
    const instancesDir = join(home, "instances");
    mkdirSync(instancesDir, { recursive: true });
    const ownerFile = join(instancesDir, `${originalId}.json`);
    writeFileSync(ownerFile, JSON.stringify({ sessionId: originalId, name: "other-desktop", pid: 999999, state: "idle", heartbeat: Date.now(), device: "test" }), "utf-8");
    const delLive = await api(desktop, "/api/session/delete", { id: originalId });
    assert.equal(delLive.status, 409);
    assert.match(delLive.data.error || "", /still open in another instance/i);
    assert.equal(existsSync(join(home, "sessions", originalId)), true, "live-owned session must remain on disk");

    // Once the other owner is gone, an explicit delete permanently removes the session dir.
    rmSync(ownerFile, { force: true });
    const deleted = await api(desktop, "/api/session/delete", { id: originalId });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.deleted.ok, true);
    assert.ok(!deleted.data.sessions.some((s) => s.id === originalId));
    assert.equal(existsSync(join(home, "sessions", originalId)), false);
    assert.equal(existsSync(join(home, "sessions", forkedId)), true, "active fork must not be touched");

    // The now-active fork is still protected from deletion.
    const delActive2 = await api(desktop, "/api/session/delete", { id: forkedId });
    assert.equal(delActive2.status, 409);
    assert.match(delActive2.data.error || "", /active session/i);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine bridge spawn spec: cwd is the selected workspace, entry + tsx are absolute", () => {
  // The selected workspace IS the child cwd (the engine derives its workspace
  // from process.cwd()), while the scripts stay absolute so a foreign cwd is
  // safe. No second channel: ORBLOOP_WORKSPACE_ROOT is gone.
  const launch = mkdtempSync(join(tmpdir(), "ouro-desktop-spec-"));
  try {
    const spec = buildEngineSpawn({ workspace: launch, args: ["continue", "s1"], sessionId: "s1" });
    assert.equal(spec.cwd, launch, "engine child cwd must be the selected workspace");
    assert.equal(spec.options.cwd, launch, "spawn options carry the same cwd");
    assert.equal(spec.command, process.execPath);
    assert.equal(isAbsolute(spec.args[0]), true, `tsx path must be absolute: ${spec.args[0]}`);
    assert.equal(isAbsolute(spec.args[1]), true, `engine path must be absolute: ${spec.args[1]}`);
    assert.equal(spec.args[0], tsxCliPath(REPO_ROOT));
    assert.equal(spec.args[1], engineEntryPath(REPO_ROOT));
    assert.equal(spec.args[1], join(REPO_ROOT, "src", "engine.ts"));
    assert.deepEqual(spec.args.slice(2), ["continue", "s1"], "engine args pass through verbatim");
    assert.deepEqual(spec.options.stdio, ["pipe", "pipe", "pipe"]);
    assert.equal(spec.options.shell, false, "no shell:true argument rewriting");
    assert.equal(spec.options.env.ORBLOOP_ENGINE, "1");
    assert.equal(spec.options.env.ORBLOOP_SESSION_ID, "s1");
    assert.equal("ORBLOOP_WORKSPACE_ROOT" in spec.options.env, false, "no write-only workspace env channel");

    // No selection -> the launcher's own directory.
    const fallback = buildEngineSpawn({});
    assert.equal(fallback.cwd, resolve(process.cwd()));

    // A selection that is not a usable directory is REJECTED, never silently
    // replaced by the launcher's cwd.
    const missing = join(launch, "no-such-dir");
    assert.throws(() => buildEngineSpawn({ workspace: missing }), /workspace does not exist: .*no-such-dir/);
    const file = join(launch, "a-file.txt");
    writeFileSync(file, "x", "utf-8");
    assert.throws(() => buildEngineSpawn({ workspace: file }), /workspace is not a directory: .*a-file\.txt/);
    // ...and a bridge built with a bad selection refuses to construct/boot.
    assert.throws(() => new EngineBridge({ workspace: missing }), /workspace does not exist/);
    assert.throws(() => new EngineBridge({ workspace: file }), /workspace is not a directory/);

    // A bridge built without a selection defaults to the launcher's directory.
    const bridge = new EngineBridge({});
    assert.equal(bridge.workspace, resolve(process.cwd()));
  } finally {
    rmSync(launch, { recursive: true, force: true });
  }
});

test("engine bridge: a desktop launched in a foreign directory works THERE, not in the package", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-cwd-"));
  const home = join(root, "data");
  const launch = join(root, "launch");
  mkdirSync(join(launch, "src"), { recursive: true });
  // Decoy: a relative engine path would resolve against the child cwd and run this.
  writeFileSync(join(launch, "src", "engine.ts"), "console.log('DECOY_ENGINE_RAN');\n", "utf-8");
  const previousCwd = process.cwd();
  let bridge;
  try {
    process.chdir(launch);
    bridge = new EngineBridge({
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    await bridge.start();
    const id = await bridge.query("hello from the launcher dir");
    await bridge.waitFor((e) => e.type === "done" && e.id === id, { timeoutMs: 60_000, label: "cwd query done" });
    const meta = JSON.parse(readFileSync(join(home, "sessions", bridge.sessionId, "meta.json"), "utf-8"));
    assert.equal(samePath(meta.workDir, launch), true, `session workDir must be the launcher's dir, got ${meta.workDir}`);
    assert.doesNotMatch(bridge.stderrLog, /DECOY_ENGINE_RAN/, "the package entry point must be used, not the caller's relative path");
  } finally {
    try { await bridge?.stop(); } catch { /* cleanup */ }
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop workspace: launched in X, the selected workspace W IS the engine workspace", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-ws-"));
  const home = join(root, "data");
  const launch = join(root, "launch"); // X: where the desktop process starts
  const work = join(root, "work");     // W: the workspace the user selected
  mkdirSync(launch, { recursive: true });
  mkdirSync(work, { recursive: true });
  const outside = join(launch, "b.txt");
  const previousCwd = process.cwd();
  let desktop;
  try {
    process.chdir(launch);
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-workspace-provider.ts"),
        ORBLOOP_TEST_OUTSIDE_WRITE: outside,
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    assert.equal(samePath(desktop.bridge.workspace, work), true, "bridge.workspace is the selection");

    // The engine's own truth already agrees before any query runs.
    const st = await api(desktop, "/api/status");
    assert.equal(st.status, 200);
    assert.equal(samePath(st.data.status.workspace.root, work), true, `status.workspace.root must be W, got ${st.data.status.workspace.root}`);

    // Approve the per-tool prompts so the writes actually reach the workspace
    // gate; the gate itself must still refuse the out-of-workspace path.
    const asked = [];
    const answered = new Set();
    const onEvent = (ev) => {
      if (!ev || ev.type !== "permission_request" || !ev.id || answered.has(ev.id)) return;
      answered.add(ev.id);
      asked.push(String(ev.tool));
      api(desktop, "/api/permission", { id: ev.id, allow: true, scope: "one-shot" }).catch(() => {});
    };
    desktop.bridge.on("event", onEvent);

    const from = desktop.bridge.events.length;
    const q = await api(desktop, "/api/query", { text: "write inside, then outside" });
    assert.equal(q.status, 200);
    const done = await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q.data.id, { from, timeoutMs: 120_000, label: "workspace query done" });
    desktop.bridge.off("event", onEvent);

    // Relative write: lands in W (the child cwd), not in the launcher's dir.
    assert.equal(existsSync(join(work, "a.txt")), true, "relative write must land in the selected workspace");
    assert.equal(readFileSync(join(work, "a.txt"), "utf-8"), "written-in-workspace\n");
    // Absolute write outside W: refused by the workspace gate, nothing written.
    assert.ok(asked.length >= 2, `both writes must reach a permission decision, saw ${JSON.stringify(asked)}`);
    assert.equal(existsSync(outside), false, "outside write must not land");
    const denial = desktop.bridge.events.slice(from).reverse().find((e) => e.type === "tool_result" && e.success === false);
    assert.ok(denial, "the outside write must fail");
    assert.match(String(denial.error ?? denial.output ?? ""), /outside workspace/i);
    assert.match(String(done.text ?? ""), /outside workspace/i);

    // Session metadata pins W, not the launcher's cwd.
    const meta = JSON.parse(readFileSync(join(home, "sessions", desktop.bridge.sessionId, "meta.json"), "utf-8"));
    assert.equal(samePath(meta.workDir, work), true, `meta.workDir must be the workspace, got ${meta.workDir}`);
    assert.equal(existsSync(join(launch, "a.txt")), false, "nothing may be written into the launcher's dir");

    // The snapshot carries no second workspace source any more.
    const snap = await api(desktop, "/api/snapshot");
    assert.equal("workspace" in snap.data, false);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop renderer: the workspace label reads status.workspace.root only", () => {
  // No DOM harness in CI, so pin the data flow at the source level: the label
  // must come from the engine's status event, and the old independent
  // `state.workspace` / `snapshot.workspace` source must be gone.
  const appJs = readFileSync(join(REPO_ROOT, "desktop", "renderer", "app.js"), "utf-8");
  const ok = (cond, msg) => assert.equal(!!cond, true, msg);
  ok(appJs.includes(`function workspaceRoot() { return String(state.status?.workspace?.root || ""); }`), "the label reads status.workspace.root");
  ok(!appJs.includes("state.workspace"), "no renderer-side workspace copy");
  ok(!appJs.includes("snap.workspace"), "the snapshot no longer carries a workspace");
});
