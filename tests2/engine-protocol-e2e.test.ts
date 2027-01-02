// Real engine.ts protocol E2E: spawn the desktop engine child, drive the JSONL
// command surface over stdin/stdout, and exit cleanly (so c8 collects engine.ts
// coverage from the subprocess as well).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedEngineEnv } from "./helpers/isolated-env.js";
import { cleanupTempDir, stopChild } from "./helpers/test-cleanup.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("engine protocol: major commands over JSONL, query/translate, clean exit", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-engine-proto-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "hello-engine.txt"), "hello from protocol test", "utf-8");

  const child = spawnTsx([join(REPO_ROOT, "src", "engine.ts")], {
    cwd: work,
    env: isolatedEngineEnv({
      ORBLOOP_DATA_HOME: home,
      ORBLOOP_TEST: "1",
      ORBLOOP_TEST_PROVIDER_MODULE: join(REPO_ROOT, "tests2", "helpers", "engine-protocol-provider.ts"),
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events: any[] = [];
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += String(d); });
  const rl = createInterface({ input: child.stdout!, terminal: false });
  rl.on("line", (l) => { try { events.push(JSON.parse(l)); } catch { /* non-JSON log */ } });

  const waitFor = async (pred: (e: any) => boolean, label: string, from = 0, ms = 20_000): Promise<any> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = events.slice(from).find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`timeout waiting for ${label}; recent events=${JSON.stringify(events.slice(-8))}\nstderr=${stderr.slice(-1000)}`);
  };
  const send = (cmd: any): Promise<any> => {
    const from = events.length;
    child.stdin!.write(JSON.stringify(cmd) + "\n");
    return Promise.resolve(from);
  };
  const cmdWait = async (cmd: any, pred: (e: any) => boolean, label: string, ms = 20_000): Promise<any> => {
    const from = await send(cmd);
    return waitFor(pred, label, from, ms);
  };
  const groupWith = (pred: (g: any) => boolean, label: string, ms = 20_000): Promise<any> =>
    cmdWait({ cmd: "groups_list" }, (e) => e.type === "groups_list" && e.groups?.some(pred), label, ms);

  try {
    const ready = await waitFor((e) => e.type === "ready", "ready", 0, 45_000);
    const sid = ready.sessionId as string;
    assert.ok(sid);

    const config = await cmdWait({ cmd: "config_get" }, (e) => e.type === "config", "config_get");
    assert.ok(config.config && typeof config.config === "object");

    // Session list is scoped to the engine's workspace (meta.workDir).
    const fixture = (id: string, wd: string): void => {
      const d = join(home, "sessions", id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "meta.json"), JSON.stringify({ sessionId: id, createdAt: new Date().toISOString(), workDir: wd }), "utf-8");
      writeFileSync(join(d, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", payload: { text: `fixture ${id}` } }) + "\n", "utf-8");
    };
    mkdirSync(join(root, "other-work"), { recursive: true });
    fixture("same-ws-session", work);
    fixture("other-ws-session", join(root, "other-work"));
    const sessions = await cmdWait({ cmd: "session_list" }, (e) => e.type === "session_list", "session_list");
    assert.ok(Array.isArray(sessions.sessions));
    assert.ok(sessions.sessions.some((s: any) => s.id === "same-ws-session"), "same-workspace session must be listed");
    assert.equal(sessions.sessions.some((s: any) => s.id === "other-ws-session"), false, "other-workspace session must be hidden");

    const ws0 = await cmdWait({ cmd: "workspace_get" }, (e) => e.type === "workspace", "workspace_get");
    assert.equal(ws0.root, work);
    const wsCheck = await cmdWait({ cmd: "workspace_check", dir: work, id: "ws-check-ok" }, (e) => e.type === "workspace_check" && e.id === "ws-check-ok", "workspace_check ok");
    assert.equal(wsCheck.ok, true);
    assert.equal(wsCheck.root, work);
    const wsBad = await cmdWait({ cmd: "workspace_check", dir: join(work, "nope"), id: "ws-check-bad" }, (e) => e.type === "workspace_check" && e.id === "ws-check-bad", "workspace_check invalid");
    assert.equal(wsBad.ok, false);
    assert.ok(wsBad.error);
    const wsEmpty = await cmdWait({ cmd: "workspace_check", dir: "", id: "ws-check-empty" }, (e) => e.type === "workspace_check" && e.id === "ws-check-empty", "workspace_check empty");
    assert.equal(wsEmpty.ok, false);
    assert.match(wsEmpty.error, /empty path/);
    const wsRoot = await cmdWait({ cmd: "workspace_check", dir: parse(work).root, id: "ws-check-root" }, (e) => e.type === "workspace_check" && e.id === "ws-check-root", "workspace_check root");
    assert.equal(wsRoot.ok, false);
    assert.match(wsRoot.error || "", /filesystem root/i);

    const preview = await cmdWait({ cmd: "file_preview", path: join(work, "hello-engine.txt") }, (e) => e.type === "file_preview", "file_preview");
    assert.equal(preview.kind, "text");
    assert.equal(preview.preview, "hello from protocol test");
    const files = await cmdWait({ cmd: "session_files" }, (e) => e.type === "files", "session_files");
    assert.ok(Array.isArray(files.files));

    const mem = await cmdWait({ cmd: "memory_query", query: "nothing", limit: 3 }, (e) => e.type === "memory_result", "memory_query");
    assert.ok(Array.isArray(mem.results));
    const memList = await cmdWait({ cmd: "memory_list" }, (e) => e.type === "memory_list", "memory_list");
    assert.ok(Array.isArray(memList.entries));
    const comp = await cmdWait({ cmd: "completions", prefix: "/" }, (e) => e.type === "completions", "completions");
    assert.equal(comp.prefix, "/");
    assert.ok(Array.isArray(comp.items));

    const gList = await cmdWait({ cmd: "groups_list" }, (e) => e.type === "groups_list", "groups_list");
    assert.ok(Array.isArray(gList.groups));
    const gCreated = await cmdWait({ cmd: "group_create", name: "Protocol Group", description: "engine E2E" }, (e) => e.type === "group_created", "group_create");
    const gid = gCreated.group.id as string;
    assert.ok(gid);
    const gAdd = await cmdWait({ cmd: "group_add_member", groupId: gid, sessionId: sid, role: "lead", name: "Lead" }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.members?.some((m: any) => m.sessionId === sid)), "group_add_member");
    assert.equal(gAdd.groups.find((g: any) => g.id === gid).members[0].role, "lead");
    await groupWith((g) => g.id === gid && g.name === "Protocol Group", "group exists");
    await cmdWait({ cmd: "group_set_policy", groupId: gid, allowMessageOthers: false }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.allowMessageOthers === false), "group_set_policy");
    await cmdWait({ cmd: "group_set_autonomy", groupId: gid, mode: "on-message", onMessageCooldownSec: 5 }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.autonomy?.mode === "on-message"), "group_set_autonomy");
    const gSync = await cmdWait({ cmd: "group_sync" }, (e) => e.type === "group_synced", "group_sync");
    assert.equal(gSync.groupId, gid);
    await cmdWait({ cmd: "group_rename_member", groupId: gid, sessionId: sid, name: "RenamedLead" }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.members?.some((m: any) => m.name === "RenamedLead")), "group_rename_member");
    const sharedDir = join(root, "shared");
    mkdirSync(sharedDir, { recursive: true });
    await cmdWait({ cmd: "group_set_workspace", groupId: gid, dir: sharedDir }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.workspaceRoot === sharedDir), "group_set_workspace");
    await cmdWait({ cmd: "group_remove_member", groupId: gid, sessionId: sid }, (e) => e.type === "groups_list" && e.groups?.some((g: any) => g.id === gid && g.members?.length === 0), "group_remove_member");

    const kb0 = await cmdWait({ cmd: "kb_list" }, (e) => e.type === "kb_list", "kb_list");
    assert.ok(Array.isArray(kb0.kbs));
    const kbName = "protocol-kb";
    await cmdWait({ cmd: "kb_create", name: kbName }, (e) => e.type === "kb_list" && e.kbs?.some((k: any) => (k.name ?? k) === kbName), "kb_create");
    await cmdWait({ cmd: "kb_write", name: kbName, file: "note.md", content: "kb protocol content" }, (e) => e.type === "kb_list", "kb_write");
    const kbRead = await cmdWait({ cmd: "kb_read", name: kbName, file: "note.md" }, (e) => e.type === "kb_content", "kb_read");
    assert.equal(kbRead.content, "kb protocol content");
    await cmdWait({ cmd: "kb_delete", name: kbName }, (e) => e.type === "kb_list", "kb_delete");

    const skills = await cmdWait({ cmd: "skill_list" }, (e) => e.type === "skill_list", "skill_list");
    assert.ok(Array.isArray(skills.installed));
    const skillDetail = await cmdWait({ cmd: "skill_detail", name: "no-such-skill" }, (e) => e.type === "skill_detail", "skill_detail");
    assert.equal(skillDetail.name, "no-such-skill");

    const insts = await cmdWait({ cmd: "instances_list" }, (e) => e.type === "instances_list", "instances_list");
    assert.ok(Array.isArray(insts.instances));
    const perms = await cmdWait({ cmd: "permissions_list" }, (e) => e.type === "permissions_list", "permissions_list");
    assert.ok(Array.isArray(perms.tokens));
    const revoke = await cmdWait({ cmd: "permissions_revoke", id: "missing-token" }, (e) => e.type === "permissions_revoked", "permissions_revoke");
    assert.equal(revoke.ok, false);

    await cmdWait({ cmd: "workflow_list" }, (e) => e.type === "workflow_list", "workflow_list");
    const wf = await cmdWait({ cmd: "workflow_create", name: "Protocol Flow", description: "e2e", steps: [{ prompt: "say hi" }] }, (e) => e.type === "workflow_list" && e.items?.some((w: any) => w.name === "Protocol Flow"), "workflow_create");
    assert.ok(wf.items.some((w: any) => w.name === "Protocol Flow"));
    await cmdWait({ cmd: "recipe_list" }, (e) => e.type === "recipe_list", "recipe_list");

    // Query uses the injected fake provider (no network).
    const qFrom = await send({ cmd: "query", id: "q1", text: "hello protocol" });
    const done = await waitFor((e) => e.type === "done" && e.id === "q1", "query done", qFrom, 30_000);
    assert.equal(done.text, "protocol-ok");
    await waitFor((e) => e.type === "state" && e.state === "idle", "query idle", qFrom, 10_000);
    const hist = await cmdWait({ cmd: "session_history" }, (e) => e.type === "history" && e.sessionId === sid, "session_history");
    assert.ok(hist.messages.length >= 2);
    const tree = await cmdWait({ cmd: "task_tree" }, (e) => e.type === "task_tree", "task_tree");
    assert.equal(tree.sessionId, sid);

    const ckpt = await cmdWait({ cmd: "checkpoint_create", label: "proto-checkpoint" }, (e) => e.type === "checkpoint_created", "checkpoint_create");
    assert.equal(ckpt.ok, true, ckpt.error);
    const ckptId = ckpt.checkpoint?.id;
    assert.ok(ckptId);
    const ckptList = await cmdWait({ cmd: "checkpoint_list" }, (e) => e.type === "checkpoint_list", "checkpoint_list");
    assert.ok(ckptList.checkpoints.some((c: any) => c.id === ckptId));
    const rew = await cmdWait({ cmd: "checkpoint_rewind", id: ckptId }, (e) => e.type === "rewound", "checkpoint_rewind");
    assert.equal(rew.ok, true, rew.error);
    await waitFor((e) => e.type === "history" && e.sessionId === sid, "rewind history", 0, 5000);

    const fork = await cmdWait({ cmd: "session_fork" }, (e) => e.type === "session_forked", "session_fork");
    assert.equal(fork.ok, true, fork.error);
    assert.ok(fork.newSessionId && fork.newSessionId !== sid);

    const tr = await cmdWait({ cmd: "translate", id: "tr1", text: "hello", target: "en" }, (e) => e.type === "translated" && e.id === "tr1", "translate");
    assert.equal(tr.ok, true, tr.error);
    assert.equal(tr.text, "protocol-ok");

    const git = await cmdWait({ cmd: "git_status" }, (e) => e.type === "git_status", "git_status");
    assert.ok(typeof git === "object");
    const diff = await cmdWait({ cmd: "git_file_diff", path: "hello-engine.txt" }, (e) => e.type === "git_file_diff", "git_file_diff");
    assert.equal(diff.path, "hello-engine.txt");

    const renamed = await cmdWait({ cmd: "set_instance_name", name: "ProtocolRenamed" }, (e) => e.type === "instance_renamed", "set_instance_name");
    assert.equal(renamed.name, "ProtocolRenamed");
    await cmdWait({ cmd: "archive_rebuild" }, (e) => e.type === "archive_rebuilt", "archive_rebuild");

    // config_set (merge over file + envVars) → config_get reflects it.
    const cfgSet = await cmdWait({ cmd: "config_set", config: { cost: { maxDailyUsd: 31 } }, envVars: { PROTOCOL_TEST_ENV: "1" } }, (e) => e.type === "config" && e.ok === true, "config_set");
    assert.ok(cfgSet.config);
    assert.ok(existsSync(join(work, ".orbloop", "config.yaml")));
    assert.match(readFileSync(join(work, ".env"), "utf-8"), /^PROTOCOL_TEST_ENV=1$/m);
    const cfgBad = await cmdWait({ cmd: "config_set", config: [] }, (e) => e.type === "error" && /config object required/.test(e.message || ""), "config_set invalid");
    assert.ok(cfgBad.message);
    const cfgEmpty = await cmdWait({ cmd: "config_set" }, (e) => e.type === "error" && /config object required/.test(e.message || ""), "config_set empty");
    assert.ok(cfgEmpty.message);
    // envVars-only config_set must not rewrite config.yaml (byte-identical).
    const cfgBeforeEnvOnly = readFileSync(join(work, ".orbloop", "config.yaml"));
    const cfgEnvOnly = await cmdWait({ cmd: "config_set", envVars: { PROTOCOL_TEST_ENV_ONLY: "1" } }, (e) => e.type === "config" && e.ok === true, "config_set envVars only");
    assert.ok(cfgEnvOnly.config);
    assert.equal(Buffer.compare(cfgBeforeEnvOnly, readFileSync(join(work, ".orbloop", "config.yaml"))), 0, "envVars-only config_set leaves config.yaml byte-identical");
    assert.match(readFileSync(join(work, ".env"), "utf-8"), /^PROTOCOL_TEST_ENV_ONLY=1$/m);

    const delOwn = await cmdWait({ cmd: "session_delete", id: sid }, (e) => e.type === "session_deleted", "session_delete own");
    assert.equal(delOwn.ok, false);
    const delBad = await cmdWait({ cmd: "session_delete", id: "" }, (e) => e.type === "session_deleted" && e.id === "", "session_delete empty");
    assert.equal(delBad.ok, false);
    const delMissing = await cmdWait({ cmd: "session_delete", id: "no-such-session" }, (e) => e.type === "session_deleted", "session_delete missing");
    assert.equal(delMissing.ok, true);
    assert.equal(delMissing.already, true);
    const delTraversal = await cmdWait({ cmd: "session_delete", id: "..\\..\\evil" }, (e) => e.type === "session_deleted" && e.id === "..\\..\\evil", "session_delete traversal");
    assert.equal(delTraversal.ok, false);
    assert.match(delTraversal.error || "", /invalid session id/i);

    const clear = await cmdWait({ cmd: "clear_history" }, (e) => e.type === "session_cleared", "clear_history");
    assert.equal(clear.sessionId, sid);
    await waitFor((e) => e.type === "files" && e.sessionId === sid, "clear files", 0, 5000);

    // Error handling: malformed JSON, empty query, unknown command, invalid action.
    const badFrom = events.length;
    child.stdin!.write("{not json\n");
    await waitFor((e) => e.type === "error" && /invalid JSON/.test(e.message || ""), "invalid JSON", badFrom);
    const qEmpty = await cmdWait({ cmd: "query", text: "  " }, (e) => e.type === "error" && /query: text required/.test(e.message || ""), "query empty");
    assert.ok(qEmpty.message);
    const unknown = await cmdWait({ cmd: "not_a_command" }, (e) => e.type === "error" && /unknown command/.test(e.message || ""), "unknown command");
    assert.ok(unknown.message);
    const kbBad = await cmdWait({ cmd: "kb_read", name: "nope", file: "x" }, (e) => e.type === "error" && /kb_read/.test(e.message || ""), "kb_read missing");
    assert.ok(kbBad.message);

    // Clean exit (lets Node flush V8 coverage from this child; no SIGKILL).
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin!.write(JSON.stringify({ cmd: "exit" }) + "\n");
    await Promise.race([exited, sleep(10_000)]);
    assert.notEqual(child.exitCode, null, "engine should exit on `exit` command");
  } finally {
    if (child.exitCode === null) await stopChild(child);
    cleanupTempDir(root, "engine-protocol-e2e");
  }
});
