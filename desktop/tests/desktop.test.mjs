// Desktop MVP integration: local tokenized server + EngineBridge over the real
// engine.ts JSONL child (deterministic providers, temp data home/workspace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { isAbsolute, join, resolve, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { createDesktopServer } from "../server.mjs";
import { EngineBridge, REPO_ROOT, buildEngineSpawn } from "../bridge.mjs";
import { emptyDesktopState, loadDesktopState, recentWorkspacesForUi, recordWorkspace, resolveStartupWorkspace, saveDesktopState, stateFilePath, validRecentWorkspaces } from "../state.mjs";
import { engineEntryPath, tsxCliPath } from "../../bin/launch.js";

/** Windows can hold directory handles briefly after the engine child exits. */
function cleanupDir(dir, label = "desktop-test") {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  } catch (err) {
    console.warn(`[test-cleanup] ${label}: could not remove ${dir}: ${err?.message ?? err}`);
  }
}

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
    assert.match(await page.text(), /OrbLoop/);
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
    cleanupDir(root);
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
    cleanupDir(root);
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
    const delTraversal = await api(desktop, "/api/session/delete", { id: "..\\..\\evil" });
    assert.equal(delTraversal.status, 400, `path-traversal session id must be a client error: ${JSON.stringify(delTraversal.data)}`);
    assert.match(delTraversal.data.error || "", /invalid session id/i);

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
    cleanupDir(root);
  }
});

test("engine bridge spawn spec: cwd is the selected workspace, entry + tsx are absolute", async () => {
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
    assert.equal(spec.options.env.ORBLOOP_DESKTOP_WORKSPACE_CWD, "1", "desktop cwd must win over config security.workspaceRoot");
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
    assert.throws(() => buildEngineSpawn({ workspace: "" }), /empty path/i, "an explicit empty workspace is not a silent fallback");
    // ...and a bridge built with a bad selection refuses to construct/boot.
    assert.throws(() => new EngineBridge({ workspace: missing }), /workspace does not exist/);
    assert.throws(() => new EngineBridge({ workspace: file }), /workspace is not a directory/);
    assert.throws(() => new EngineBridge({ workspace: "" }), /empty path/i, "an explicit empty workspace is not a silent fallback");

    // Startup/child-less switches use the same root/home/system rules as a dialogs switch.
    const driveRoot = parse(launch).root;
    assert.throws(() => buildEngineSpawn({ workspace: driveRoot }), /filesystem root/i);
    assert.throws(() => new EngineBridge({ workspace: driveRoot }), /filesystem root/i);
    const userHome = homedir();
    if (!samePath(userHome, driveRoot)) {
      assert.throws(() => buildEngineSpawn({ workspace: userHome }), /home directory/i);
      assert.throws(() => new EngineBridge({ workspace: userHome }), /home directory/i);
    }
    const systemDir = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32") : "/usr";
    if (existsSync(systemDir)) {
      assert.throws(() => new EngineBridge({ workspace: systemDir }), /system directory|system config|program files/i);
    }
    if (process.platform === "win32") {
      const winDir = process.env.SystemRoot || "C:\\Windows";
      if (existsSync(winDir)) assert.throws(() => new EngineBridge({ workspace: winDir }), /system directory/i, "the Windows dir itself is not a workspace");
    }
    const idleBridge = new EngineBridge({ workspace: launch });
    await assert.rejects(() => idleBridge.switchWorkspace(userHome), /home directory|filesystem root/i);
    await assert.rejects(() => idleBridge.switchWorkspace(join(launch, "no-such-ws")), /does not exist/i);
    assert.equal(idleBridge.child, null, "a rejected switch must not spawn an engine");
    assert.equal(samePath(idleBridge.workspace, launch), true, "a rejected switch must not move the workspace");
    assert.equal(idleBridge.switching, false, "a rejected switch must release the lock");

    // A bridge built without a selection defaults to the launcher's directory.
    const bridge = new EngineBridge({});
    assert.equal(bridge.workspace, resolve(process.cwd()));
  } finally {
    cleanupDir(launch, "desktop-workspace");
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
    cleanupDir(root);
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
    cleanupDir(root);
  }
});

test("desktop workspace switch: restart into the picked dir as a NEW session; busy / filesystem root / home refused", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-switch-"));
  const home = join(root, "data");
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: dirA, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    // Alias (junction/symlink) and case variants of the CURRENT workspace are a
    // no-op: no engine restart and no forced new session.
    const aliasA = join(root, "alias-a");
    symlinkSync(dirA, aliasA, process.platform === "win32" ? "junction" : "dir");
    const aliasSnap = await desktop.bridge.switchWorkspace(aliasA);
    assert.equal(aliasSnap.sessionId, firstSession, "alias of the current workspace must be a no-op");
    if (process.platform === "win32") {
      const caseSnap = await desktop.bridge.switchWorkspace(dirA.toLowerCase());
      assert.equal(caseSnap.sessionId, firstSession, "case-variant of the current workspace must be a no-op");
    }

    // Seed a resumable A session so the workspace-scoped list can be checked.
    const seedFrom = desktop.bridge.events.length;
    const seedId = await desktop.bridge.query("seed workspace A");
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === seedId, { from: seedFrom, timeoutMs: 60_000, label: "seed A done" });
    await desktop.bridge.refreshSessions();
    assert.ok(desktop.bridge.sessions.some((s) => s.id === firstSession), "the A session is listed while in A");

    // A running query blocks the switch (no engine is killed mid-run).
    desktop.bridge.busy = true;
    await assert.rejects(() => desktop.bridge.switchWorkspace(dirB), /running/i);
    desktop.bridge.busy = false;
    assert.equal(samePath(desktop.bridge.workspace, dirA), true, "a refused switch must not move the workspace");

    // The engine's own paths.ts rules decide what may be a workspace.
    const driveRoot = parse(dirA).root;
    await assert.rejects(() => desktop.bridge.switchWorkspace(driveRoot), /filesystem root/i);
    const userHome = homedir();
    if (!samePath(userHome, driveRoot)) {
      await assert.rejects(() => desktop.bridge.switchWorkspace(userHome), /home directory/i);
    }
    // Rejections roll back: still in A, still answering.
    assert.equal(samePath(desktop.bridge.workspace, dirA), true);
    assert.equal(samePath(desktop.bridge.status.workspace.root, dirA), true);

    // A real switch: new session, engine child really runs in B.
    const snap = await desktop.bridge.switchWorkspace(dirB);
    assert.equal(samePath(snap.status.workspace.root, dirB), true, "status.workspace.root must follow the switch");
    assert.notEqual(snap.sessionId, firstSession, "a workspace switch starts a NEW session");
    assert.deepEqual(snap.history, [], "no cross-workspace resume");
    assert.equal(samePath(desktop.bridge.workspace, dirB), true);
    const id = await desktop.bridge.query("hello from b");
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === id, { timeoutMs: 90_000, label: "post-switch query" });
    const meta = JSON.parse(readFileSync(join(home, "sessions", desktop.bridge.sessionId, "meta.json"), "utf-8"));
    assert.equal(samePath(meta.workDir, dirB), true, "the restarted engine must run in the new workspace");

    // The old workspace's session must not appear in B nor be resumable from B.
    await desktop.bridge.refreshSessions();
    assert.equal(desktop.bridge.sessions.some((s) => s.id === firstSession), false, "A session must be hidden in B");
    assert.ok(desktop.bridge.sessions.some((s) => s.id === desktop.bridge.sessionId), "B session must be listed in B");
    const foreign = await api(desktop, "/api/session/switch", { id: firstSession });
    assert.equal(foreign.status, 409, `cross-workspace switch must be refused: ${JSON.stringify(foreign.data)}`);
    assert.match(foreign.data.error || "", /another workspace/i);
    await assert.rejects(() => desktop.bridge.switchSession(firstSession), /another workspace/i);
    const metaA = JSON.parse(readFileSync(join(home, "sessions", firstSession, "meta.json"), "utf-8"));
    assert.equal(samePath(metaA.workDir, dirA), true, "a refused cross-workspace resume must not rewrite meta.workDir");

    // Path-syntax session ids are rejected before any filesystem access.
    const invalid = await api(desktop, "/api/session/switch", { id: "..\\..\\evil" });
    assert.equal(invalid.status, 400, `path-traversal session id must be a client error: ${JSON.stringify(invalid.data)}`);
    assert.match(invalid.data.error || "", /invalid session id/i);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop workspace: config security.workspaceRoot cannot override the selected cwd", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-ws-config-"));
  const home = join(root, "data");
  const picked = join(root, "picked");
  const configured = join(root, "configured-elsewhere");
  mkdirSync(join(picked, ".orbloop"), { recursive: true });
  mkdirSync(configured, { recursive: true });
  writeFileSync(
    join(picked, ".orbloop", "config.yaml"),
    `security:\n  workspaceRoot: ${JSON.stringify(configured)}\n`,
    "utf-8",
  );
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: picked, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const st = await api(desktop, "/api/status");
    assert.equal(st.status, 200);
    assert.equal(samePath(st.data.status.workspace.root, picked), true, "status.workspace.root must follow the picked cwd, not project config");
    assert.equal(samePath(st.data.status.workspace.root, configured), false, "project security.workspaceRoot must not redirect the workspace");
    const ws = await desktop.bridge.request({ cmd: "workspace_get" }, (e) => e.type === "workspace");
    assert.equal(samePath(ws.root, picked), true, "workspace_get must report the picked cwd");
    const meta = JSON.parse(readFileSync(join(home, "sessions", desktop.bridge.sessionId, "meta.json"), "utf-8"));
    assert.equal(samePath(meta.workDir, picked), true, "session meta.workDir must be the picked cwd");
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop workspace switch: validation/stop is locked; a query during switch is rejected, not killed", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-switch-lock-"));
  const home = join(root, "data");
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: dirA, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const firstSession = desktop.bridge.sessionId;
    const originalRequest = desktop.bridge.request.bind(desktop.bridge);
    let delayed = false;
    desktop.bridge.request = async (cmd, pred, opts) => {
      const result = await originalRequest(cmd, pred, opts);
      if (cmd && cmd.cmd === "workspace_check" && !delayed) { delayed = true; await sleep(800); }
      return result;
    };
    try {
      const switching = desktop.bridge.switchWorkspace(dirB);
      while (!desktop.bridge.events.some((e) => e.type === "workspace_check")) await sleep(10);
      const checkEv = desktop.bridge.events.find((e) => e.type === "workspace_check");
      assert.ok(checkEv && typeof checkEv.id === "string" && checkEv.id.length > 0, "workspace_check must echo its correlation id");

      // While the switch holds the lock, a query is rejected with a visible error
      // instead of being accepted and then killed by stop().
      const rejected = await api(desktop, "/api/query", { text: "must not be accepted mid-switch" });
      assert.equal(rejected.status, 409, `expected 409, got ${rejected.status}: ${JSON.stringify(rejected.data)}`);
      assert.match(rejected.data.error || "", /switching/i);
      assert.equal(desktop.bridge.busy, false, "a rejected query must not leave the bridge busy");

      const snap = await switching;
      assert.notEqual(snap.sessionId, firstSession, "the switch still completes as a new session");
      assert.equal(desktop.bridge.switching, false, "the lock is released after the switch");
      assert.equal(samePath(snap.status.workspace.root, dirB), true);

      // The bridge is usable again after the lock is released.
      const from = desktop.bridge.events.length;
      const qid = await desktop.bridge.query("after switch");
      await desktop.bridge.waitFor((e) => e.type === "done" && e.id === qid, { from, timeoutMs: 60_000, label: "post-lock query" });
    } finally {
      desktop.bridge.request = originalRequest;
    }
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop renderer: the workspace label reads status.workspace.root only", () => {
  // No DOM harness in CI, so pin the data flow at the source level: the label
  // must come from the engine's status event, and the old independent
  // `state.workspace` / `snapshot.workspace` source must be gone. The switch is
  // Electron-only and can only open the native dialog (no renderer-supplied path).
  const appJs = readFileSync(join(REPO_ROOT, "desktop", "renderer", "app.js"), "utf-8");
  const ok = (cond, msg) => assert.equal(!!cond, true, msg);
  ok(appJs.includes(`function workspaceRoot() { return String(state.status?.workspace?.root || ""); }`), "the label reads status.workspace.root");
  ok(!appJs.includes("state.workspace"), "no renderer-side workspace copy");
  ok(!appJs.includes("snap.workspace"), "the snapshot no longer carries a workspace");
  ok(appJs.includes("window.desktopShell.pickWorkspace"), "the switch calls the preload bridge");
  ok(appJs.includes(`if (!isElectron || typeof pick !== "function") { btn.hidden = true;`), "web mode hides the switch button");
  ok(appJs.includes("state.switching = true;"), "the switch locks the composer/session controls");
  ok(appJs.includes("if (!text || state.busy || state.switching) return;"), "send is blocked while switching");
  ok(appJs.includes("state.viewEpoch = (state.viewEpoch || 0) + 1;"), "switch invalidates in-flight file views");
  ok(appJs.includes("if (!input.value.trim()) input.value = text;"), "a rejected send restores the prompt");

  const html = readFileSync(join(REPO_ROOT, "desktop", "renderer", "index.html"), "utf-8");
  ok(/id="switch-workspace"[^>]*hidden/.test(html), "the switch starts hidden and is enabled by the Electron shell");
  const css = readFileSync(join(REPO_ROOT, "desktop", "renderer", "styles.css"), "utf-8");
  ok(css.includes(".workspace-picker[hidden] { display: none; }"), "web-mode picker is actually hidden: CSS display:flex must not override [hidden]");
  ok(appJs.includes("运行中，先停止再切换工作区") && appJs.includes("blockedHint"), "busy/switching state is explained via the picker title (disabled button cannot toast)");
  // T1 workspace picker: folder icon + folder basename + action label; the long
  // engine path is only a tooltip/fallback, and the picker keeps the existing
  // no-renderer-path IPC contract.
  ok(html.includes(`class="workspace-picker"`), "sidebar uses a workspace picker control");
  ok(html.includes(`id="workspace-name"`), "picker shows the folder name element");
  ok(html.includes(`id="workspace-action"`), "picker has the action label element");
  ok(appJs.includes(`function workspaceFolderName(root) {`), "folder basename helper exists");
  ok(appJs.includes(`if (nameEl) nameEl.textContent = name || "未选择";`), "picker shows the folder basename, not the full path");
  ok(appJs.includes(`if (actionEl) actionEl.textContent = root ? "打开文件夹" : "选定工作区";`), "action label reads 打开文件夹/选定工作区");
  ok(appJs.includes(`点击「打开文件夹」选定工作区（会新建会话）`), "full path is kept as the picker tooltip");
  ok(appJs.includes(`if (fallback) fallback.hidden = true;`), "Electron hides the read-only path fallback");
  ok(appJs.includes(`function renderWorkspaceSwitchModal(ctx)`), "workspace switch confirmation modal exists");
  ok(appJs.includes(`切换工作区会新建会话；旧会话仍保留在原来的工作区，不会丢失。`), "confirmation explains the new-session behavior");
  ok(appJs.includes(`if (hasSessionMessages()) { state.pendingWorkspaceSwitch`), "confirmation only appears when the session has messages");
  ok(appJs.includes(`if (sameWorkspaceLoose(before, after)) { toast("当前工作区未变化"); return; }`), "same/alias workspace is a no-op without a switched toast");
  ok(appJs.includes(`toast(\`已切换到工作区：`), "success toast uses the folder name");
  ok(appJs.includes(`$("session-sub").textContent = state.sessionId ? state.sessionId.slice(0, 22) : "尚未开始";`), "topbar sub no longer repeats the workspace path");
  ok(!appJs.includes(`· \${relativePath(workspaceRoot())}`), "the old session-sub path suffix is gone");
  // T2: no-workspace welcome chooser + recent workspaces (paths stay in main; renderer sends indices only).
  ok(html.includes(`id="welcome"`), "welcome chooser section exists");
  ok(html.includes(`id="welcome-pick"`), "welcome has a pick-workspace button");
  ok(html.includes(`id="welcome-recent"`), "welcome lists recent workspaces");
  ok(html.includes(`id="recent-workspaces"`), "sidebar has a recent-workspaces toggle");
  ok(html.includes(`id="recent-menu"`), "sidebar recent-workspaces menu exists");
  ok(html.includes(`选择一个工作区开始`), "welcome title explains picking a workspace");
  ok(appJs.includes(`function renderRecentWorkspaces()`), "recent list renderer exists");
  ok(appJs.includes(`async function loadDesktopState()`), "desktop state loader exists");
  ok(appJs.includes(`async function switchRecentWorkspace(index)`), "recent switch uses an index");
  ok(appJs.includes(`requestWorkspaceSwitch("recent", i)`), "recent menu requests a switch by index");
  ok(!appJs.includes('class: "ri-path"') && !appJs.includes('class: "wr-path"'), "recent lists show folder names only; full path stays in the title/tooltip");
  ok(appJs.includes(`if (noWorkspaceSelected()) return;`), "send is blocked while no workspace is selected");
  ok(appJs.includes(`请先选定工作区`), "composer hint points at picking a workspace");
  ok(appJs.includes(`welcome.hidden = !noWs;`), "welcome toggles on no-workspace state");
  const preloadForT2 = readFileSync(join(REPO_ROOT, "desktop", "preload.cjs"), "utf-8");
  const mainForT2 = readFileSync(join(REPO_ROOT, "desktop", "electron-main.cjs"), "utf-8");
  ok(preloadForT2.includes(`getDesktopState: () => ipcRenderer.invoke("orbloop:desktop-state")`), "preload exposes desktop state");
  ok(preloadForT2.includes(`switchRecentWorkspace: (index) => ipcRenderer.invoke("orbloop:switch-recent-workspace", index)`), "preload passes only the recent index");
  ok(mainForT2.includes(`ipcMain.handle("orbloop:desktop-state"`), "main handles desktop-state IPC");
  ok(mainForT2.includes(`ipcMain.handle("orbloop:switch-recent-workspace"`), "main handles recent-workspace switch IPC");
  ok(mainForT2.includes(`resolveStartupWorkspace(`), "main resolves startup workspace");
  ok(mainForT2.includes(`persistWorkspace(desktop.bridge.workspace)`), "main persists the chosen workspace");
  ok(mainForT2.includes(`stateMod.recordWorkspace(`), "main records workspace into state");
  ok(mainForT2.includes(`desktop.bridge.switchWorkspace(list[idx])`), "main resolves the recent path itself (index -> path)");

  const preload = readFileSync(join(REPO_ROOT, "desktop", "preload.cjs"), "utf-8");
  ok(preload.includes(`pickWorkspace: () => ipcRenderer.invoke("orbloop:pick-workspace")`), "no path argument crosses the bridge");

  const main = readFileSync(join(REPO_ROOT, "desktop", "electron-main.cjs"), "utf-8");
  ok(main.includes(`ipcMain.handle("orbloop:pick-workspace", async () =>`), "the handler takes no renderer path");
  ok(main.includes(`properties: ["openDirectory"]`), "the native directory picker is used");
  ok(main.includes("switchWorkspace(picked.filePaths[0])"), "the picked path goes straight to the bridge");
});

test("desktop state: last/recent persistence, alias dedupe, cap, corrupt tolerance and startup order", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-state-"));
  const home = join(root, "data");
  const dirs = [];
  for (let i = 0; i < 10; i++) {
    const d = join(root, `ws${i}`);
    mkdirSync(d, { recursive: true });
    dirs.push(d);
  }
  try {
    // missing / corrupt / wrong-shaped state degrades to empty (never throws)
    assert.deepEqual(loadDesktopState({ dataHome: home }), emptyDesktopState());
    mkdirSync(home, { recursive: true });
    writeFileSync(stateFilePath(home), "{not json", "utf-8");
    assert.deepEqual(loadDesktopState({ dataHome: home }), emptyDesktopState());
    writeFileSync(stateFilePath(home), JSON.stringify({ lastWorkspace: 123, recentWorkspaces: "nope" }), "utf-8");
    assert.deepEqual(loadDesktopState({ dataHome: home }), emptyDesktopState());

    // newest first, capped at 8
    let st = emptyDesktopState();
    for (const d of dirs) st = recordWorkspace(st, d);
    assert.equal(st.recentWorkspaces.length, 8);
    assert.equal(samePath(st.lastWorkspace, dirs[9]), true);
    assert.equal(samePath(st.recentWorkspaces[0], dirs[9]), true);

    // alias (symlink/junction) of an older workspace moves it to the front, no duplicate
    const alias = join(root, "alias-ws3");
    symlinkSync(dirs[3], alias, process.platform === "win32" ? "junction" : "dir");
    st = recordWorkspace(st, alias);
    assert.equal(st.recentWorkspaces.filter((x) => samePath(x, dirs[3])).length, 1, "alias must dedupe");
    assert.equal(samePath(st.recentWorkspaces[0], dirs[3]), true);
    if (process.platform === "win32") {
      st = recordWorkspace(st, dirs[4].toLowerCase());
      assert.equal(st.recentWorkspaces.filter((x) => samePath(x, dirs[4])).length, 1, "case variant must dedupe");
    }

    // save/load round-trip, saved under data home only
    const saved = saveDesktopState(st, { dataHome: home });
    const loaded = loadDesktopState({ dataHome: home });
    assert.deepEqual(loaded, saved);
    assert.equal(existsSync(join(home, "config.yaml")), false, "no config.yaml written");
    assert.equal(existsSync(join(home, ".orbloop", "config.yaml")), false);

    // startup resolution order: explicit > persisted > cwd > none
    const stAB = recordWorkspace(recordWorkspace(emptyDesktopState(), dirs[0]), dirs[1]);
    let r = resolveStartupWorkspace({ cliWorkspace: dirs[2], cwd: dirs[0], state: stAB });
    assert.equal(r.source, "explicit");
    assert.equal(samePath(r.workspace, dirs[2]), true);
    r = resolveStartupWorkspace({ envWorkspace: dirs[2], cwd: dirs[0], state: stAB });
    assert.equal(r.source, "explicit");
    assert.equal(samePath(r.workspace, dirs[2]), true);
    r = resolveStartupWorkspace({ cwd: dirs[0], state: stAB });
    assert.equal(r.source, "persisted");
    assert.equal(samePath(r.workspace, dirs[1]), true);
    assert.throws(() => resolveStartupWorkspace({ cliWorkspace: "", cwd: dirs[0], state: stAB }), /empty/i);
    assert.throws(() => resolveStartupWorkspace({ cliWorkspace: join(root, "missing"), cwd: dirs[0], state: stAB }), /does not exist/i);

    const stMissing = { version: 1, lastWorkspace: join(root, "gone"), recentWorkspaces: [join(root, "gone")] };
    r = resolveStartupWorkspace({ cwd: dirs[5], state: stMissing });
    assert.equal(r.source, "cwd");
    assert.equal(samePath(r.workspace, dirs[5]), true);
    r = resolveStartupWorkspace({ cwd: homedir(), state: stMissing });
    assert.equal(r.source, "none");
    assert.equal(r.workspace, null);

    // recent list for UI: invalid entries filtered; current workspace excluded
    const stRec = { version: 1, lastWorkspace: dirs[1], recentWorkspaces: [dirs[1], dirs[2], join(root, "gone")] };
    const valid = validRecentWorkspaces(stRec);
    assert.equal(valid.some((x) => x.includes("gone")), false);
    const forUi = recentWorkspacesForUi(stRec, dirs[1]);
    assert.deepEqual(forUi.map((x) => samePath(x, dirs[2])), [true]);
  } finally {
    cleanupDir(root);
  }
});

test("desktop no-workspace startup: server starts without an engine, then switching workspace starts it", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-nows-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: null, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    assert.equal(desktop.bridge.workspace, null);
    assert.equal(desktop.bridge.child, null, "no engine child is spawned before a workspace is chosen");

    const snap = await api(desktop, "/api/snapshot");
    assert.equal(snap.status, 200);
    assert.equal(snap.data.engineAlive, false);
    assert.equal(snap.data.status, null);

    // Operations that need an engine reject cleanly (409) instead of crashing.
    const q0 = await api(desktop, "/api/query", { text: "hello?" });
    assert.equal(q0.status, 409);
    assert.match(q0.data.error || "", /no workspace selected/i);
    const n0 = await api(desktop, "/api/session/new", {});
    assert.equal(n0.status, 409);
    assert.match(n0.data.error || "", /no workspace selected/i);

    // Picking a workspace starts the engine there and it answers queries.
    const after = await desktop.bridge.switchWorkspace(work);
    assert.equal(after.engineAlive, true);
    assert.ok(after.sessionId);
    assert.equal(samePath(after.status.workspace.root, work), true);
    const from = desktop.bridge.events.length;
    const qid = await desktop.bridge.query("hello after picking");
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === qid, { from, timeoutMs: 60_000, label: "post-pick done" });
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});
