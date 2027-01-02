// Desktop MVP integration: local tokenized server + EngineBridge over the real
// engine.ts JSONL child (deterministic providers, temp data home/workspace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { isAbsolute, join, resolve, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { createDesktopServer } from "../server.mjs";
import { EngineBridge, REPO_ROOT, buildEngineSpawn, buildSettingsConfigPatch, sanitizePermissionTokens } from "../bridge.mjs";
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
  // Settings modal (model providers + API key): renderer talks only to /api/config,
  // never renders model/server content with innerHTML, and never prints key values.
  ok(appJs.includes("function openSettings()"), "settings modal entry exists");
  ok(appJs.includes(`api("/api/config")`) && appJs.includes(`api("/api/config", { config:`), "settings read/write goes through /api/config");
  ok(appJs.includes(`api("/api/config", { envVars: { [envVar]: value } })`), "API key is written via envVars only");
  ok(!appJs.includes(".innerHTML"), "renderer does not use innerHTML");
  ok(appJs.includes("ollama"), "provider type select includes ollama");
  ok(appJs.includes("（当前配置）"), "unknown provider type is shown verbatim instead of coerced to openai");
  ok(appJs.includes("modelOverrides[id] = { provider, model };"), "UI sends only provider/model for overrides");
  const htmlForSettings = readFileSync(join(REPO_ROOT, "desktop", "renderer", "index.html"), "utf-8");
  ok(htmlForSettings.includes(`id="open-settings"`), "sidebar has a settings button");
  ok(htmlForSettings.includes(`id="settings-root"`), "settings modal root exists");

  const html = readFileSync(join(REPO_ROOT, "desktop", "renderer", "index.html"), "utf-8");
  ok(/id="switch-workspace"[^>]*hidden/.test(html), "the switch starts hidden and is enabled by the Electron shell");

  const preload = readFileSync(join(REPO_ROOT, "desktop", "preload.cjs"), "utf-8");
  ok(preload.includes(`pickWorkspace: () => ipcRenderer.invoke("orbloop:pick-workspace")`), "no path argument crosses the bridge");

  const main = readFileSync(join(REPO_ROOT, "desktop", "electron-main.cjs"), "utf-8");
  ok(main.includes(`ipcMain.handle("orbloop:pick-workspace", async () =>`), "the handler takes no renderer path");
  ok(main.includes(`properties: ["openDirectory"]`), "the native directory picker is used");
  ok(main.includes("switchWorkspace(picked.filePaths[0])"), "the picked path goes straight to the bridge");
});

test("desktop settings: config read/write is sanitized, key goes to workspace .env via envVars, engine restarts on the same session", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-settings-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  writeFileSync(join(work, ".orbloop", "config.yaml"), [
    "version: 1",
    "providers:",
    "  - name: deepseek",
    "    type: openai",
    '    apiKey: "${DEEPSEEK_API_KEY}"',
    "    baseUrl: https://api.deepseek.com",
    "    models: [deepseek-v4-flash, deepseek-v4-pro]",
    "  - name: legacy",
    "    type: openai",
    "    apiKey: sk-literal-secret-should-not-leak-0123456789",
    "    baseUrl: https://example.com/v1",
    "    models: [m1]",
    "modelOverrides:",
    "  builtin:coordinator:",
    "    provider: deepseek",
    "    model: deepseek-v4-flash",
    "",
  ].join("\n"), "utf-8");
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

    // GET: renderer-safe config only; literal key never leaves the engine/bridge.
    const got = await api(desktop, "/api/config");
    assert.equal(got.status, 200);
    assert.equal(got.data.ok, true);
    const rawGot = JSON.stringify(got.data);
    assert.equal(rawGot.includes("sk-literal-secret-should-not-leak"), false, "literal provider key must never be returned");
    const deepseek = got.data.config.providers.find((p) => p.name === "deepseek");
    assert.equal(deepseek.apiKeyEnv, "DEEPSEEK_API_KEY");
    assert.equal("apiKey" in deepseek, false, "only the env reference is exposed");
    const legacy = got.data.config.providers.find((p) => p.name === "legacy");
    assert.equal(legacy.hasLiteralApiKey, true);
    assert.equal(legacy.apiKeyEnv, "");
    assert.equal(got.data.keyStatus.DEEPSEEK_API_KEY.inProcessEnv, true);
    assert.match(got.data.paths.envPath, /\.env$/);

    // Seed a session so the restart can be checked to keep the same id.
    const from = desktop.bridge.events.length;
    const sid = await desktop.bridge.query("seed before settings");
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === sid, { from, timeoutMs: 60_000, label: "seed done" });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    // POST: switch provider/model + write a new key to the workspace .env only.
    const newKey = "sk-new-settings-key-0123456789";
    const saved = await api(desktop, "/api/config", {
      config: {
        providers: [
          { name: "deepseek", type: "openai", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", models: ["deepseek-v4-flash", "deepseek-v4-pro"] },
          { name: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", models: ["gpt-test"] },
          { name: "legacy", type: "openai", baseUrl: "https://example.com/v1", apiKeyEnv: "", models: ["m1"] },
        ],
        modelOverrides: {
          "builtin:coordinator": { provider: "openai", model: "gpt-test" },
          Worker: { provider: "deepseek", model: "deepseek-v4-pro" },
        },
      },
      envVars: { OPENAI_API_KEY: newKey },
    });
    assert.equal(saved.status, 200, `save should succeed: ${JSON.stringify(saved.data)}`);
    assert.equal(JSON.stringify(saved.data).includes(newKey), false, "the key value must not be echoed back");
    assert.equal(JSON.stringify(saved.data).includes("sk-literal-secret-should-not-leak"), false, "literal key must not be echoed back");
    assert.equal(saved.data.snapshot.sessionId, firstSession, "restart keeps the same session via continue");
    assert.equal(saved.data.config.providers.some((p) => p.name === "openai" && p.apiKeyEnv === "OPENAI_API_KEY"), true);
    assert.equal(saved.data.keyStatus.OPENAI_API_KEY.inEnvFile, true);
    assert.equal(saved.data.keyStatus.OPENAI_API_KEY.inProcessEnv, true, "bridge.env pins the new key over any inherited env");
    assert.equal(saved.data.config.model.model, "gpt-test");

    // On disk: .orbloop/config.yaml got the new provider/model; .env got the key;
    // the untouched literal provider key was preserved (not wiped by the empty field).
    const cfgYaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.match(cfgYaml, /name: openai/);
    assert.match(cfgYaml, /apiKey: ["']?\$\{OPENAI_API_KEY\}["']?/);
    assert.match(cfgYaml, /sk-literal-secret-should-not-leak-0123456789/, "legacy literal key is preserved when apiKeyEnv is left blank");
    assert.match(cfgYaml, /provider: openai/);
    assert.match(cfgYaml, /model: gpt-test/);
    const envText = readFileSync(join(work, ".env"), "utf-8");
    assert.match(envText, new RegExp(`^OPENAI_API_KEY=${newKey}$`, "m"));
    assert.equal(existsSync(join(home, ".env")), false, "no user-level .env is written");
    assert.equal(existsSync(join(home, ".orbloop", "config.yaml")), false, "no user-level config is written");

    // The restarted engine still answers (test provider) under the new config.
    const from2 = desktop.bridge.events.length;
    const sid2 = await desktop.bridge.query("after settings");
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === sid2, { from: from2, timeoutMs: 60_000, label: "post-settings done" });

    // Validation: bad env names/values and invalid providers are 400 and write nothing.
    const envBefore = readFileSync(join(work, ".env"), "utf-8");
    const badName = await api(desktop, "/api/config", { envVars: { "BAD-NAME": "x" } });
    assert.equal(badName.status, 400);
    const badValue = await api(desktop, "/api/config", { envVars: { OPENAI_API_KEY: "a\nINJECTED=1" } });
    assert.equal(badValue.status, 400);
    const emptyProviders = await api(desktop, "/api/config", { config: { providers: [] } });
    assert.equal(emptyProviders.status, 400);
    const badUrl = await api(desktop, "/api/config", { config: { providers: [{ name: "x", type: "openai", baseUrl: "javascript:alert(1)", apiKeyEnv: "X_KEY", models: [] }], modelOverrides: {} } });
    assert.equal(badUrl.status, 400);
    assert.equal(readFileSync(join(work, ".env"), "utf-8"), envBefore, "rejected writes must not touch .env");
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop settings patch: project-only old values, removals, provider types and stale apiKeyEnv (pure)", () => {
  const project = {
    model: { provider: "local", model: "m1", apiKeyEnv: "OLD_STALE" },
    providers: [
      { name: "local", type: "openai", apiKey: "sk-project-literal-0123456789", baseUrl: "https://local.example.com/v1", models: ["m1"] },
      { name: "custom", type: "gemini", apiKey: "${GEMINI_API_KEY}", baseUrl: "https://g.example.com/v1", models: ["gm1"] },
      { name: "local-ollama", type: "ollama", apiKey: "", baseUrl: "http://localhost:11434/v1", models: ["llama3"] },
    ],
    modelOverrides: {
      "builtin:coordinator": { provider: "local", model: "m1", temperature: 0.4 },
      Worker: { provider: "local", model: "m1", temperature: 0.1 },
    },
  };
  const { patch, remove } = buildSettingsConfigPatch({
    providers: [
      { name: "local", type: "openai", baseUrl: "https://local.example.com/v1", apiKeyEnv: "", models: ["m1"] },
      { name: "custom", type: "gemini", baseUrl: "https://g.example.com/v1", apiKeyEnv: "GEMINI_API_KEY", models: ["gm1"] },
      { name: "local-ollama", type: "ollama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "", models: ["llama3"] },
    ],
    modelOverrides: { Worker: { provider: "local", model: "m1" } },
  }, project);
  assert.deepEqual(remove, ["modelOverrides.builtin:coordinator", "model.apiKeyEnv"], "cleared coordinator + stale model.apiKeyEnv are removed");
  assert.deepEqual(patch.modelOverrides, { Worker: { provider: "local", model: "m1" } }, "only provider/model sent; untouched temperature/maxTokens are not re-sent and custom ids stay via deep-merge");
  assert.deepEqual(patch.model, { provider: "local", model: "m1" }, "model patch does not spread old/default fields");
  assert.equal(patch.providers.find((p) => p.name === "local").apiKey, "sk-project-literal-0123456789", "project literal key preserved when env field is blank");
  assert.equal(patch.providers.find((p) => p.name === "custom").type, "gemini", "existing unknown type is preserved verbatim, not coerced to openai");
  assert.equal(patch.providers.find((p) => p.name === "local-ollama").type, "ollama", "ollama is an accepted known type");
  assert.throws(() => buildSettingsConfigPatch({
    providers: [{ name: "n", type: "gemini", baseUrl: "https://g.example.com", apiKeyEnv: "", models: [] }],
    modelOverrides: {},
  }, {}), /unsupported provider type: gemini/, "a NEW provider with an unknown type is still rejected");

  // Effective/user values are never part of the input contract: with an empty project file,
  // a provider left with a blank env field gets no key copied from anywhere else.
  const fresh = buildSettingsConfigPatch({
    providers: [{ name: "userlit", type: "openai", baseUrl: "https://user.example.com/v1", apiKeyEnv: "", models: ["um1"] }],
    modelOverrides: {},
  }, {});
  assert.equal(fresh.patch.providers[0].apiKey, "", "user-level literal key is not copied into a new project config");
});

test("desktop settings: cleared modelOverrides are removed; defaults and user-level literal keys are never copied into workspace config", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-settings-patch-"));
  const home = join(root, "data");
  const work = join(root, "work");
  const work2 = join(root, "work2");
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(work2, { recursive: true });
  // User-level config: literal provider key + Worker override with extra fields.
  writeFileSync(join(home, "config.yaml"), [
    "providers:",
    "  - name: userlit",
    "    type: openai",
    "    apiKey: sk-user-level-literal-secret-0123456789",
    "    baseUrl: https://user.example.com/v1",
    "    models: [um1]",
    "modelOverrides:",
    "  Worker:",
    "    provider: userlit",
    "    model: um1",
    "    temperature: 0.25",
    "    maxTokens: 1234",
    "",
  ].join("\n"), "utf-8");
  writeFileSync(join(work, ".orbloop", "config.yaml"), [
    "providers:",
    "  - name: deepseek",
    "    type: openai",
    '    apiKey: "${DEEPSEEK_API_KEY}"',
    "    baseUrl: https://api.deepseek.com",
    "    models: [deepseek-v4-flash, deepseek-v4-pro]",
    "modelOverrides:",
    "  builtin:coordinator:",
    "    provider: deepseek",
    "    model: deepseek-v4-flash",
    "    temperature: 0.5",
    "  Worker:",
    "    provider: deepseek",
    "    model: deepseek-v4-flash",
    "  CustomAgent:",
    "    provider: deepseek",
    "    model: deepseek-v4-pro",
    "",
  ].join("\n"), "utf-8");
  let desktop;
  let desktop2;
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
    const providers = [{ name: "deepseek", type: "openai", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", models: ["deepseek-v4-flash", "deepseek-v4-pro"] }];

    // Clear builtin:coordinator (missing id = "default"), keep Worker, leave CustomAgent untouched.
    const first = await api(desktop, "/api/config", {
      config: { providers, modelOverrides: { Worker: { provider: "deepseek", model: "deepseek-v4-pro" } } },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const got1 = await api(desktop, "/api/config");
    // Deleting the project override makes the effective config fall back to the
    // built-in default override (deepseek-v4-pro, temperature 0.3); the old
    // project values (deepseek-v4-flash, temperature 0.5) must be gone.
    assert.equal(got1.data.config.modelOverrides["builtin:coordinator"].model, "deepseek-v4-pro", "cleared coordinator falls back to the built-in default override");
    assert.equal(got1.data.config.modelOverrides["builtin:coordinator"].temperature, 0.3);
    assert.equal(got1.data.config.modelOverrides.Worker.model, "deepseek-v4-pro");
    assert.equal(got1.data.config.modelOverrides.CustomAgent.model, "deepseek-v4-pro", "custom agent override stays in the file");
    let yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.equal(/builtin:coordinator/.test(yaml), false, "cleared coordinator override must be deleted from config.yaml");
    assert.match(yaml, /Worker:/);
    assert.match(yaml, /CustomAgent:/);
    assert.equal(/temperature:/.test(yaml), false, "untouched temperature values (project/default/user) are not written");
    assert.equal(/maxTokens:/.test(yaml), false, "untouched maxTokens values are not written");
    assert.equal(/contextWindow:/.test(yaml), false, "default contextWindow is not pinned into the project file");
    assert.equal(/thinking:/.test(yaml), false);
    assert.equal(/apiEndpoint:/.test(yaml), false);

    // Clear all built-in agent overrides; CustomAgent is not a SETTINGS_AGENT so it stays.
    const second = await api(desktop, "/api/config", { config: { providers, modelOverrides: {} } });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    const got2 = await api(desktop, "/api/config");
    assert.equal(got2.data.config.modelOverrides["builtin:coordinator"].model, "deepseek-v4-pro");
    assert.equal(got2.data.config.modelOverrides["builtin:coordinator"].temperature, 0.3);
    assert.equal(got2.data.config.modelOverrides.Worker.model, "um1", "cleared Worker override falls back to the user-level override, not the project one");
    assert.equal(got2.data.config.modelOverrides.Worker.temperature, 0.25);
    assert.equal(got2.data.config.modelOverrides.CustomAgent.model, "deepseek-v4-pro");
    yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.equal(/Worker:/.test(yaml), false, "cleared Worker override must be deleted from config.yaml");
    assert.match(yaml, /CustomAgent:/);

    // Workspace without a project config: the effective config shows the user-level
    // literal provider, but saving must NOT copy that literal key into the project file.
    desktop2 = await createDesktopServer({
      workspace: work2, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
      },
    });
    const eff2 = await api(desktop2, "/api/config");
    assert.equal(eff2.status, 200);
    const effectiveUser = eff2.data.config.providers.find((p) => p.name === "userlit");
    assert.ok(effectiveUser && effectiveUser.hasLiteralApiKey === true, "effective config sees the user-level literal key");
    const save2 = await api(desktop2, "/api/config", {
      config: {
        providers: [
          { name: "userlit", type: "openai", baseUrl: "https://user.example.com/v1", apiKeyEnv: "", models: ["um1"] },
          { name: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", models: ["gpt-test"] },
        ],
        modelOverrides: { "builtin:coordinator": { provider: "openai", model: "gpt-test" } },
      },
      envVars: { OPENAI_API_KEY: "sk-test-openai-isolated-0123456789" },
    });
    assert.equal(save2.status, 200, JSON.stringify(save2.data));
    const projectYaml2 = readFileSync(join(work2, ".orbloop", "config.yaml"), "utf-8");
    assert.equal(projectYaml2.includes("sk-user-level-literal-secret-0123456789"), false, "user-level literal key must never be copied into the workspace config");
    assert.equal(/temperature:/.test(projectYaml2), false, "default model temperature is not pinned");
    assert.equal(/maxTokens:/.test(projectYaml2), false);
    assert.equal(/contextWindow:/.test(projectYaml2), false);
    assert.equal(/thinking:/.test(projectYaml2), false);
    assert.equal(/apiEndpoint:/.test(projectYaml2), false);
    assert.match(projectYaml2, /name: openai/);
    assert.equal(JSON.stringify(save2.data).includes("sk-user-level-literal-secret-0123456789"), false);
  } finally {
    try { await desktop2?.close(); } catch { /* cleanup */ }
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop settings: envVars-only save leaves config.yaml byte-identical; control characters rejected", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-settings-envonly-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  const cfgPath = join(work, ".orbloop", "config.yaml");
  writeFileSync(cfgPath, [
    "# hand-written comment that must survive a key-only save",
    "providers:",
    "  - name: deepseek",
    "    type: openai",
    '    apiKey: "${DEEPSEEK_API_KEY}"',
    "    baseUrl: https://api.deepseek.com   # trailing comment",
    "    models: [deepseek-v4-flash]",
    "",
  ].join("\n"), "utf-8");
  const before = readFileSync(cfgPath);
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
    const saved = await api(desktop, "/api/config", { envVars: { EXTRA_TEST_KEY: "sk-env-only-0123456789" } });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(JSON.stringify(saved.data).includes("sk-env-only-0123456789"), false, "key value never echoed");
    const after = readFileSync(cfgPath);
    assert.equal(Buffer.compare(before, after), 0, "envVars-only save must leave config.yaml byte-identical");
    assert.match(readFileSync(join(work, ".env"), "utf-8"), /^EXTRA_TEST_KEY=sk-env-only-0123456789$/m);

    const envBefore = readFileSync(join(work, ".env"), "utf-8");
    for (const bad of ["a\tb", "a\x1bb", "a\nINJECTED=1"]) {
      const r = await api(desktop, "/api/config", { envVars: { EXTRA_TEST_KEY: bad } });
      assert.equal(r.status, 400, `control char value must be rejected: ${JSON.stringify(bad)}`);
      assert.match(r.data.error, /control character/);
    }
    assert.equal(readFileSync(join(work, ".env"), "utf-8"), envBefore, "rejected envVars writes nothing");
    assert.equal(Buffer.compare(before, readFileSync(cfgPath)), 0);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop settings: applySettings holds the mutation lock; query/newSession/switchWorkspace/concurrent save are rejected while saving", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-settings-lock-"));
  const home = join(root, "data");
  const work = join(root, "work");
  const dirB = join(root, "b");
  mkdirSync(work, { recursive: true });
  mkdirSync(dirB, { recursive: true });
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
    const originalRead = desktop.bridge.readProjectConfigFile.bind(desktop.bridge);
    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });
    let hold = true;
    desktop.bridge.readProjectConfigFile = async () => {
      if (hold) { hold = false; await gate; }
      return originalRead();
    };
    const saving = desktop.bridge.applySettings({ envVars: { DESKTOP_LOCK_TEST: "1" } });
    await sleep(60);
    assert.equal(desktop.bridge.switching, true, "settings save holds the mutation lock");

    const q = await api(desktop, "/api/query", { text: "during save" });
    assert.equal(q.status, 409, JSON.stringify(q.data));
    assert.match(q.data.error, /settings are being saved/i);
    await assert.rejects(() => desktop.bridge.query("direct query during save"), /settings are being saved/i);
    await assert.rejects(() => desktop.bridge.newSession(), /settings are being saved/i);
    await assert.rejects(() => desktop.bridge.forkSession(), /settings are being saved/i);
    await assert.rejects(() => desktop.bridge.switchWorkspace(dirB), /settings are being saved/i);
    const second = await api(desktop, "/api/config", { envVars: { DESKTOP_LOCK_TEST_2: "2" } });
    assert.equal(second.status, 409, JSON.stringify(second.data));
    assert.match(second.data.error, /settings are being saved/i);
    assert.equal(desktop.bridge.busy, false, "rejected query during save does not leave the bridge busy");

    releaseGate();
    const result = await saving;
    assert.ok(result.snapshot.sessionId);
    assert.equal(desktop.bridge.switching, false, "lock released after save");
    assert.equal(desktop.bridge._mutationKind, null);
    assert.equal(desktop.bridge.env.DESKTOP_LOCK_TEST, "1");
    assert.equal(existsSync(join(work, ".orbloop", "config.yaml")), false, "envVars-only save did not create a project config file");

    const from = desktop.bridge.events.length;
    const q2 = await api(desktop, "/api/query", { text: "after save" });
    assert.equal(q2.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q2.data.id, { from, timeoutMs: 60_000, label: "post-lock-save done" });
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop permissions: sanitizePermissionTokens strips signatures and unknown fields (pure)", () => {
  const raw = [
    { tokenId: "jit-1", tool: "orbloop:write", agentId: "coordinator", scope: "session", reason: "granted via desktop", issuedAt: 1000, expiresAt: 2000, signature: "deadbeefsig", triggerTool: "orbloop_write", grantedScope: "tool", grantedTools: ["orbloop:write"], excludedTools: [] },
    { tokenId: "jit-2", tool: "orbloop:bash", agentId: "coordinator", scope: "session", reason: "all tools", issuedAt: 3000, expiresAt: Number.POSITIVE_INFINITY, signature: "sig2" },
    { tokenId: "  " }, null, "x", 42,
  ];
  const out = sanitizePermissionTokens(raw);
  assert.equal(out.length, 2);
  assert.deepEqual(Object.keys(out[0]).sort(), ["agentId", "expiresAt", "issuedAt", "reason", "scope", "tokenId", "tool"]);
  assert.equal(out[0].tokenId, "jit-1");
  assert.equal(out[0].tool, "orbloop:write");
  assert.equal(out[0].agentId, "coordinator");
  assert.equal(out[0].scope, "session");
  assert.equal("signature" in out[0], false);
  const text = JSON.stringify(out);
  assert.equal(text.includes("deadbeefsig"), false, "signature value must not survive");
  assert.equal(text.includes("sig2"), false, "second signature must not survive");
  assert.equal(text.includes("triggerTool"), false, "unknown provenance fields are dropped");
  assert.equal(text.includes("grantedTools"), false);
  assert.equal(out[1].expiresAt, 0, "non-finite timestamps normalize to 0");
  assert.deepEqual(sanitizePermissionTokens(null), []);
  assert.deepEqual(sanitizePermissionTokens("nope"), []);
});

test("desktop permission mode: switch ask/accept-edits/bypass writes config + env, restarts same session; invalid/busy rejected", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permmode-"));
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
        ORBLOOP_PERMISSION_MODE: "",
      },
    });
    const from0 = desktop.bridge.events.length;
    const seed = await api(desktop, "/api/query", { text: "seed before permission mode" });
    assert.equal(seed.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === seed.data.id, { from: from0, timeoutMs: 60_000, label: "mode seed done" });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    const got = await api(desktop, "/api/config");
    assert.equal(got.status, 200);
    assert.equal(got.data.config.permissionMode, "ask");
    assert.equal(got.data.permissionEnvOverride, false);
    assert.equal("permissions" in got.data.config, false, "config view exposes only the safe permissionMode field");

    const acc = await api(desktop, "/api/permission-mode", { mode: "accept-edits" });
    assert.equal(acc.status, 200, JSON.stringify(acc.data));
    assert.equal(acc.data.mode, "accept-edits");
    assert.equal(acc.data.envOverride, false);
    assert.equal(acc.data.snapshot.sessionId, firstSession, "restart keeps the same session");
    assert.equal(acc.data.snapshot.status.permissionMode, "accept-edits");
    assert.equal(acc.data.config.permissionMode, "accept-edits");
    assert.equal(desktop.bridge.env.ORBLOOP_PERMISSION_MODE, "accept-edits", "env is pinned so the loader env override cannot shadow the written config");
    const stAcc = await api(desktop, "/api/status");
    assert.equal(stAcc.status, 200);
    assert.equal(stAcc.data.status.permissionMode, "accept-edits");
    let yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.match(yaml, /permissions:/);
    assert.match(yaml, /defaultMode: ["']?accept-edits["']?/);
    assert.equal(existsSync(join(home, ".orbloop", "config.yaml")), false, "no user-level config is written");

    const byp = await api(desktop, "/api/permission-mode", { mode: "bypass" });
    assert.equal(byp.status, 200, JSON.stringify(byp.data));
    assert.equal(byp.data.snapshot.sessionId, firstSession);
    assert.equal(byp.data.snapshot.status.permissionMode, "bypass");
    yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.match(yaml, /defaultMode: ["']?bypass["']?/);

    // Invalid mode -> 400 and nothing changes.
    const bad = await api(desktop, "/api/permission-mode", { mode: "root" });
    assert.equal(bad.status, 400, JSON.stringify(bad.data));
    assert.match(bad.data.error, /invalid permission mode/i);
    const badMissing = await api(desktop, "/api/permission-mode", {});
    assert.equal(badMissing.status, 400);
    assert.equal((await api(desktop, "/api/status")).data.status.permissionMode, "bypass");

    // Busy -> 409 and nothing changes.
    desktop.bridge.busy = true;
    const busy = await api(desktop, "/api/permission-mode", { mode: "ask" });
    assert.equal(busy.status, 409, JSON.stringify(busy.data));
    desktop.bridge.busy = false;
    assert.equal((await api(desktop, "/api/status")).data.status.permissionMode, "bypass");

    // Back to ask (the UI performs the second confirmation for bypass only).
    const ask = await api(desktop, "/api/permission-mode", { mode: "ask" });
    assert.equal(ask.status, 200, JSON.stringify(ask.data));
    assert.equal(ask.data.snapshot.status.permissionMode, "ask");
    assert.equal(ask.data.snapshot.sessionId, firstSession);
    yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.match(yaml, /defaultMode: ["']?ask["']?/);

    // The engine still answers after mode switches.
    const from2 = desktop.bridge.events.length;
    const q2 = await api(desktop, "/api/query", { text: "after permission mode" });
    assert.equal(q2.status, 200);
    const done2 = await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q2.data.id, { from: from2, timeoutMs: 60_000, label: "post-mode done" });
    assert.equal(done2.text, "protocol-ok");
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop permission mode: external ORBLOOP_PERMISSION_MODE is reported and overridden for this desktop session", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permenv-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  writeFileSync(join(work, ".orbloop", "config.yaml"), [
    "permissions:",
    "  defaultMode: bypass",
    "",
  ].join("\n"), "utf-8");
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
        ORBLOOP_PERMISSION_MODE: "accept-edits",
      },
    });
    const st0 = await api(desktop, "/api/status");
    assert.equal(st0.status, 200);
    assert.equal(st0.data.status.permissionMode, "accept-edits", "launcher env wins over config at boot");
    const got = await api(desktop, "/api/config");
    assert.equal(got.status, 200);
    assert.equal(got.data.config.permissionMode, "accept-edits");
    assert.equal(got.data.permissionEnvOverride, true, "the UI is told an external env override exists");
    const snap0 = await api(desktop, "/api/snapshot");
    assert.equal(snap0.data.permissionEnvOverride, true, "snapshot carries the env override so the status bar can warn without opening settings");

    const saved = await api(desktop, "/api/permission-mode", { mode: "ask" });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.envOverride, true);
    assert.equal(saved.data.snapshot.status.permissionMode, "ask", "the chosen mode wins over the inherited env var");
    assert.equal(saved.data.config.permissionMode, "ask");
    assert.equal(desktop.bridge.env.ORBLOOP_PERMISSION_MODE, "ask");
    const yaml = readFileSync(join(work, ".orbloop", "config.yaml"), "utf-8");
    assert.match(yaml, /defaultMode: ["']?ask["']?/);
    assert.equal((await api(desktop, "/api/status")).data.status.permissionMode, "ask");
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop permissions: list strips signatures/unknown fields, revoke restarts engine and the next tool call re-asks", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permlist-"));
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
        ORBLOOP_PERMISSION_MODE: "",
      },
    });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    const empty = await api(desktop, "/api/permissions");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.tokens, []);

    // Grant "this tool for the session" (write probe).
    const from1 = desktop.bridge.events.length;
    const q1 = await api(desktop, "/api/query", { text: "write probe" });
    assert.equal(q1.status, 200);
    const req1 = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from1, timeoutMs: 30_000, label: "perm1" });
    const dec = await api(desktop, "/api/permission", { id: req1.id, allow: true, scope: "session" });
    assert.equal(dec.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q1.data.id, { from: from1, timeoutMs: 60_000, label: "done1" });

    const listed = await api(desktop, "/api/permissions");
    assert.equal(listed.status, 200);
    assert.equal(listed.data.tokens.length, 1);
    const tok = listed.data.tokens[0];
    assert.equal(tok.tool, "orbloop:write");
    assert.equal(tok.scope, "session");
    assert.equal(tok.agentId, "coordinator");
    assert.ok(tok.tokenId && tok.expiresAt > Date.now());
    assert.deepEqual(Object.keys(tok).sort(), ["agentId", "expiresAt", "issuedAt", "reason", "scope", "tokenId", "tool"]);
    const rawList = JSON.stringify(listed.data);
    assert.equal(rawList.includes("signature"), false);
    // Prove the engine itself does send signatures and the bridge strips them.
    const rawEngineList = await desktop.bridge.request({ cmd: "permissions_list" }, (e) => e.type === "permissions_list", { timeoutMs: 10_000 });
    const rawTok = rawEngineList.tokens.find((t) => t.tokenId === tok.tokenId);
    assert.ok(rawTok && typeof rawTok.signature === "string" && rawTok.signature.length > 0, "engine tokens carry a signature");
    assert.equal(rawList.includes(rawTok.signature), false, "signature must never reach the renderer/API");

    // Missing/empty ids are rejected as 400.
    const badMissing = await api(desktop, "/api/permissions/revoke", { id: "missing-token" });
    assert.equal(badMissing.status, 400, JSON.stringify(badMissing.data));
    assert.match(badMissing.data.error, /token not found/i);
    const badEmpty = await api(desktop, "/api/permissions/revoke", { id: "  " });
    assert.equal(badEmpty.status, 400);

    // Revoke: restarts the engine on the same session and empties the list.
    const revoked = await api(desktop, "/api/permissions/revoke", { id: tok.tokenId });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
    assert.equal(revoked.data.restartDeferred, false);
    assert.deepEqual(revoked.data.tokens, []);
    assert.equal(revoked.data.snapshot.sessionId, firstSession, "revoke restart keeps the same session");
    assert.equal(revoked.data.snapshot.engineAlive, true);
    assert.deepEqual((await api(desktop, "/api/permissions")).data.tokens, []);

    // The next call of the same tool asks again instead of reusing the grant.
    const from2 = desktop.bridge.events.length;
    const q2 = await api(desktop, "/api/query", { text: "write probe after revoke" });
    assert.equal(q2.status, 200);
    const asked = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from2, timeoutMs: 30_000, label: "re-ask after revoke" });
    assert.equal(asked.tool, "orbloop_write");
    const deny = await api(desktop, "/api/permission", { id: asked.id, allow: false, scope: "one-shot" });
    assert.equal(deny.status, 200);
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q2.data.id, { from: from2, timeoutMs: 60_000, label: "done2" });
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop permissions: revoke while a query is running is safe and completes with an automatic restart after the run", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permbusy-"));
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
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-slow-permission-provider.ts"),
        ORBLOOP_TEST_PROVIDER_DELAY_MS: "700",
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
        ORBLOOP_PERMISSION_MODE: "",
      },
    });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    // Grant "this tool for the session".
    const from1 = desktop.bridge.events.length;
    const q1 = await api(desktop, "/api/query", { text: "write probe" });
    assert.equal(q1.status, 200);
    const req1 = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from1, timeoutMs: 30_000, label: "slow perm1" });
    await api(desktop, "/api/permission", { id: req1.id, allow: true, scope: "session" });
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q1.data.id, { from: from1, timeoutMs: 60_000, label: "slow done1" });
    const token = (await api(desktop, "/api/permissions")).data.tokens[0];
    assert.ok(token, "session grant should be listed");

    // Second query stays busy (slow provider) while we revoke.
    const resetPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("permission-reset event timeout")), 45_000);
      desktop.bridge.once("permission-reset", (info) => { clearTimeout(timer); resolve(info); });
    });
    const seen = [];
    const onEvent = (ev) => { seen.push(ev); };
    desktop.bridge.on("event", onEvent);
    const q2 = await api(desktop, "/api/query", { text: "write during busy" });
    assert.equal(q2.status, 200);
    assert.equal(desktop.bridge.busy, true, "query keeps the engine busy");
    const done2 = new Promise((resolve) => {
      const handler = (ev) => { if (ev.type === "done" && ev.id === q2.data.id) { desktop.bridge.off("event", handler); resolve(ev); } };
      desktop.bridge.on("event", handler);
    });

    const rev = await api(desktop, "/api/permissions/revoke", { id: token.tokenId });
    assert.equal(rev.status, 200, JSON.stringify(rev.data));
    assert.equal(rev.data.restartDeferred, true, "restart is deferred while the query runs");
    assert.deepEqual(rev.data.tokens, []);
    assert.equal(desktop.bridge.busy, true, "the running query was not killed by the revoke");

    // The running turn's next use of the revoked tool is denied, not allowed.
    await done2;
    const denied = seen.find((e) => e.type === "tool_result" && e.success === false);
    assert.ok(denied, `revoked tool must be denied in the running turn: ${JSON.stringify(seen.filter((e) => e.type === "tool_result"))}`);
    assert.match(String(denied.error ?? denied.output ?? ""), /Permission denied/i);

    // After the run finishes the bridge restarts itself to drop the grant cache.
    const reset = await resetPromise;
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(desktop.bridge.sessionId, firstSession, "auto restart keeps the same session");
    assert.equal(desktop.bridge.switching, false);
    desktop.bridge.off("event", onEvent);

    // The next call of the same tool asks again.
    const from3 = desktop.bridge.events.length;
    const q3 = await api(desktop, "/api/query", { text: "write after busy revoke" });
    assert.equal(q3.status, 200);
    const asked = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from3, timeoutMs: 30_000, label: "re-ask after busy revoke" });
    assert.equal(asked.tool, "orbloop_write");
    await api(desktop, "/api/permission", { id: asked.id, allow: false, scope: "one-shot" });
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q3.data.id, { from: from3, timeoutMs: 60_000, label: "slow done3" });
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop renderer: permission mode and session authorization settings (static)", () => {
  const ok = (cond, msg) => assert.equal(!!cond, true, msg);
  const appJs = readFileSync(join(REPO_ROOT, "desktop", "renderer", "app.js"), "utf-8");
  ok(appJs.includes("function renderSettingsPermissionsTab(body)"), "permission mode tab renderer exists");
  ok(appJs.includes(`api("/api/permission-mode", { mode })`), "mode save calls POST /api/permission-mode");
  ok(appJs.includes("ask（默认，最安全）") && appJs.includes("accept-edits") && appJs.includes("bypass（高风险）"), "all three modes are described");
  ok(appJs.includes("确认启用 bypass"), "bypass needs a second confirmation");
  ok(appJs.includes("取消（默认）"), "cancel is the default button on the bypass confirm");
  ok(appJs.includes("不是沙箱"), "bypass warning explains it is not a sandbox");
  ok(appJs.includes("ORBLOOP_PERMISSION_MODE"), "external env override is explained in the UI");
  ok(appJs.includes("env 覆盖权限"), "status bar shows an env-override warning chip without opening settings");
  ok(appJs.includes("下次打开仍是 bypass"), "bypass confirmation states the persistent write");
  ok(appJs.includes("function renderSettingsAuthTab(body)"), "session authorization tab renderer exists");
  ok(appJs.includes(`api("/api/permissions")`), "token list is fetched from GET /api/permissions");
  ok(appJs.includes(`api("/api/permissions/revoke", { id: tok.tokenId })`), "revoke calls POST /api/permissions/revoke with the token id only");
  ok(appJs.includes("本会话暂无授权"), "empty state copy exists");
  ok(appJs.includes("function startPermissionCountdownTick()"), "expiry countdown updates");
  ok(!appJs.includes(".innerHTML"), "renderer still does not use innerHTML");
  ok(!appJs.includes("signature"), "renderer never reads or renders the token signature");

  const bridge = readFileSync(join(REPO_ROOT, "desktop", "bridge.mjs"), "utf-8");
  ok(bridge.includes("export function sanitizePermissionTokens("), "signature stripping helper exists");
  ok(bridge.includes("async setPermissionMode(mode)") && bridge.includes("async permissionsList()") && bridge.includes("async permissionsRevoke(id)"), "bridge methods exist");
  ok(bridge.includes("_maybeResetPermissions"), "busy-time revoke resets permissions after the run");
  ok(bridge.includes("permissionEnvOverride"), "external env override is captured");
  ok(bridge.includes("permissionEnvOverride: this.permissionEnvOverride"), "snapshot exposes the env override");

  const serverJs = readFileSync(join(REPO_ROOT, "desktop", "server.mjs"), "utf-8");
  ok(serverJs.includes(`case "/api/permission-mode"`) && serverJs.includes(`case "/api/permissions"`) && serverJs.includes(`case "/api/permissions/revoke"`), "permission routes exist");
  ok(serverJs.includes("permissionEnvOverride: bridge.permissionEnvOverride"), "config GET reports the external env override");
});


test("desktop permission mode: a failed restart rolls back the written config and pinned env", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permrollback-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(join(work, ".orbloop"), { recursive: true });
  const cfgPath = join(work, ".orbloop", "config.yaml");
  writeFileSync(cfgPath, [
    "providers:",
    "  - name: deepseek",
    "    type: openai",
    '    apiKey: "${DEEPSEEK_API_KEY}"',
    "    baseUrl: https://api.deepseek.com",
    "    models: [deepseek-v4-flash]",
    "permissions:",
    "  defaultMode: ask",
    "",
  ].join("\n"), "utf-8");
  const before = readFileSync(cfgPath);
  let desktop;
  try {
    desktop = await createDesktopServer({
      workspace: work, port: 0,
      env: {
        ORBLOOP_DATA_HOME: home,
        ORBLOOP_TEST: "1",
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
        ORBLOOP_PERMISSION_MODE: "",
      },
    });
    const origStart = desktop.bridge.start.bind(desktop.bridge);
    desktop.bridge.start = async () => { throw new Error("simulated restart failure"); };
    try {
      await assert.rejects(() => desktop.bridge.setPermissionMode("bypass"), /已回滚为 ask.*simulated restart failure/);
    } finally {
      desktop.bridge.start = origStart;
    }
    assert.equal(desktop.bridge.env.ORBLOOP_PERMISSION_MODE, "", "pinned env restored to its pre-call value");
    assert.equal(Buffer.compare(before, readFileSync(cfgPath)), 0, "config.yaml restored byte-for-byte");
    assert.equal(desktop.bridge.switching, false, "lock released after rollback");
    assert.equal(desktop.bridge._mutationKind, null);
    assert.equal((await api(desktop, "/api/status")).data.status.permissionMode, "ask", "old mode is still the effective one");
    // A later save with a working start succeeds normally.
    const ok = await api(desktop, "/api/permission-mode", { mode: "accept-edits" });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.snapshot.status.permissionMode, "accept-edits");
    assert.equal(desktop.bridge.env.ORBLOOP_PERMISSION_MODE, "accept-edits");
    assert.match(readFileSync(cfgPath, "utf-8"), /defaultMode: ["']?accept-edits["']?/);
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});

test("desktop permissions: busy revoke racing with query completion still triggers the deferred permission reset", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-permrace-"));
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
        ORBLOOP_TEST_PROVIDER_MODULE: join(ROOT, "tests2", "helpers", "engine-slow-permission-provider.ts"),
        ORBLOOP_TEST_PROVIDER_DELAY_MS: "1500",
        DEEPSEEK_API_KEY: "sk-test-isolated-not-a-real-key",
        ORBLOOP_PERMISSION_MODE: "",
      },
    });
    const firstSession = desktop.bridge.sessionId;
    assert.ok(firstSession);

    // Grant "this tool for the session".
    const from1 = desktop.bridge.events.length;
    const q1 = await api(desktop, "/api/query", { text: "write probe" });
    assert.equal(q1.status, 200);
    const req1 = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from1, timeoutMs: 45_000, label: "race perm grant" });
    await api(desktop, "/api/permission", { id: req1.id, allow: true, scope: "session" });
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q1.data.id, { from: from1, timeoutMs: 60_000, label: "race grant done" });
    const token = (await api(desktop, "/api/permissions")).data.tokens[0];
    assert.ok(token, "session grant should be listed");

    // Make permissionsList() (called by the busy branch of permissionsRevoke)
    // stay in flight until the running query has finished, forcing the race.
    const origList = desktop.bridge.permissionsList.bind(desktop.bridge);
    let holdList = true;
    let releaseList;
    const listGate = new Promise((r) => { releaseList = r; });
    desktop.bridge.permissionsList = async () => {
      if (holdList) { holdList = false; await listGate; return []; }
      return origList();
    };
    const resetPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("permission-reset event timeout")), 45_000);
      desktop.bridge.once("permission-reset", (info) => { clearTimeout(timer); resolve(info); });
    });

    const q2 = await api(desktop, "/api/query", { text: "slow query racing revoke" });
    assert.equal(q2.status, 200);
    const q2Done = new Promise((resolve) => {
      const handler = (ev) => { if (ev.type === "done" && ev.id === q2.data.id) { desktop.bridge.off("event", handler); resolve(ev); } };
      desktop.bridge.on("event", handler);
    });
    const revPromise = api(desktop, "/api/permissions/revoke", { id: token.tokenId });

    // Wait until the revoke took the busy branch (pending set, lock held, blocked in permissionsList).
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !desktop.bridge._permissionResetPending) await sleep(25);
    assert.equal(desktop.bridge._permissionResetPending, true, "busy revoke set the deferred reset flag");
    assert.equal(desktop.bridge.switching, true, "revoke holds the mutation lock while permissionsList is in flight");

    await q2Done;
    assert.equal(desktop.bridge.busy, false, "query finished while the revoke still held the lock");
    assert.equal(desktop.bridge.switching, true, "revoke still holds the lock until it returns");
    releaseList();
    const rev = await revPromise;
    assert.equal(rev.status, 200, JSON.stringify(rev.data));
    assert.equal(rev.data.restartDeferred, true);
    // The finally block must trigger the deferred reset now that the lock is free.
    const reset = await resetPromise;
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(desktop.bridge.sessionId, firstSession, "deferred reset keeps the same session");
    assert.equal(desktop.bridge.switching, false);
    assert.equal(desktop.bridge._permissionResetPending, false, "deferred reset consumed the pending flag");
    desktop.bridge.permissionsList = origList;

    // The next call of the revoked tool asks again after the deferred reset.
    const from3 = desktop.bridge.events.length;
    const q3 = await api(desktop, "/api/query", { text: "after race" });
    assert.equal(q3.status, 200);
    const asked = await desktop.bridge.waitFor((e) => e.type === "permission_request" && e.id, { from: from3, timeoutMs: 45_000, label: "re-ask after race" });
    assert.equal(asked.tool, "orbloop_write");
    await api(desktop, "/api/permission", { id: asked.id, allow: false, scope: "one-shot" });
    await desktop.bridge.waitFor((e) => e.type === "done" && e.id === q3.data.id, { from: from3, timeoutMs: 60_000, label: "race done3" });
  } finally {
    try { await desktop?.close(); } catch { /* cleanup */ }
    cleanupDir(root);
  }
});
