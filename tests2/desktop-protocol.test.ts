// Desktop-facing engine protocol additions:
//  - status snapshot (model/usage/context/cost/limits/permission mode/workspace)
//  - readable permission_request (summary/caution/expiry) + decision/timeout paths
//  - file_diff from captured pre-images (non-git workspace)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedEngineEnv } from "./helpers/isolated-env.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("desktop protocol: status, readable permission request/decision and file_diff", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-proto-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "existing.txt"), "before\n", "utf-8");

  const child = spawnTsx([join(REPO_ROOT, "src", "engine.ts")], {
    cwd: work,
    env: isolatedEngineEnv({
      OUROBOROS_DATA_HOME: home,
      OUROBOROS_TEST: "1",
      OUROBOROS_TEST_PROVIDER_MODULE: join(REPO_ROOT, "tests2", "helpers", "engine-permission-provider.ts"),
      OUROBOROS_WORKSPACE_ROOT: work,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events: any[] = [];
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += String(d); });
  const rl = createInterface({ input: child.stdout!, terminal: false });
  rl.on("line", (l) => { try { events.push(JSON.parse(l)); } catch { /* log line */ } });

  const waitFor = async (pred: (e: any) => boolean, label: string, from = 0, ms = 30_000): Promise<any> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = events.slice(from).find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`timeout waiting for ${label}; events=${JSON.stringify(events.slice(-10))}\nstderr=${stderr.slice(-1200)}`);
  };
  const cmd = async (c: any, pred: (e: any) => boolean, label: string, ms = 20_000): Promise<any> => {
    const from = events.length;
    child.stdin!.write(JSON.stringify(c) + "\n");
    return waitFor(pred, label, from, ms);
  };

  try {
    const ready = await waitFor((e) => e.type === "ready", "ready", 0, 45_000);
    assert.ok(ready.sessionId);

    const status = await cmd({ cmd: "status" }, (e) => e.type === "status", "status");
    assert.equal(status.sessionId, ready.sessionId);
    assert.equal(typeof status.model?.name, "string");
    assert.equal(typeof status.model?.provider, "string");
    assert.equal(status.context?.ctxWin > 0, true);
    assert.equal(status.workspace?.root, work);
    assert.ok(status.limits && typeof status.limits.maxDailyUsd === "number");
    assert.equal(typeof status.cost?.dayUsd, "number");
    assert.equal(status.permissionMode, "ask");
    assert.equal(status.busy, false);

    const qFrom = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "query", id: "q-perm", text: "write the probe" }) + "\n");
    const req = await waitFor((e) => e.type === "permission_request" && e.id, "permission_request", qFrom);
    assert.equal(req.tool, "ouroboros_write");
    assert.equal(req.summary?.title, "Write file");
    assert.equal(req.summary?.target, "probe-perm.txt");
    assert.equal(req.summary?.risk, "dangerous");
    assert.equal(req.explicitOnly, false);
    assert.ok(req.expiresAt > Date.now());
    assert.match(req.summary?.preview || "", /approved-by-desktop/);
    assert.equal(req.args?.path, "probe-perm.txt");

    const decFrom = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "permission_decision", reqId: req.id, allow: true, scope: "one-shot" }) + "\n");
    const resolved = await waitFor((e) => e.type === "permission_resolved" && e.id === req.id, "permission_resolved", decFrom);
    assert.equal(resolved.allow, true);
    const done = await waitFor((e) => e.type === "done" && e.id === "q-perm", "query done", decFrom, 30_000);
    assert.equal(done.text, "permission-flow-done");
    const written = join(work, "probe-perm.txt");
    assert.equal(existsSync(written), true);
    assert.equal(readFileSync(written, "utf-8"), "approved-by-desktop\n");

    // The write tool captured a pre-image (file did not exist) so non-git diff works.
    const fd = await cmd({ cmd: "file_diff", path: written }, (e) => e.type === "file_diff" && e.path === written, "file_diff");
    assert.equal(fd.baseline, true);
    assert.equal(fd.ok, true);
    assert.match(fd.diff || "", /\+approved-by-desktop/);

    // Modify an existing file (pre-image captured by the same write tool) and diff it.
    const q2From = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "query", id: "q-edit", text: "write again" }) + "\n");
    const req2 = await waitFor((e) => e.type === "permission_request" && e.id, "second permission_request", q2From);
    child.stdin!.write(JSON.stringify({ cmd: "permission_decision", reqId: req2.id, allow: true, scope: "one-shot" }) + "\n");
    await waitFor((e) => e.type === "done" && e.id === "q-edit", "second done", q2From, 30_000);
    // Same content again: the pre-image baseline is still captured; diff can be unchanged.
    const fd2 = await cmd({ cmd: "file_diff", path: written }, (e) => e.type === "file_diff" && e.path === written, "file_diff 2");
    assert.equal(fd2.baseline, true);
    assert.equal(fd2.ok, true);

    // Deny path: nothing written / turn finishes with the blocked tool result.
    const q3From = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "query", id: "q-deny", text: "write denied" }) + "\n");
    const req3 = await waitFor((e) => e.type === "permission_request" && e.id, "third permission_request", q3From);
    const denyFrom = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "permission_decision", reqId: req3.id, allow: false }) + "\n");
    const denied = await waitFor((e) => e.type === "permission_resolved" && e.id === req3.id, "deny resolved", denyFrom);
    assert.equal(denied.allow, false);
    await waitFor((e) => e.type === "done" && e.id === "q-deny", "deny done", denyFrom, 30_000);
  } finally {
    try { child.stdin!.write(JSON.stringify({ cmd: "exit" }) + "\n"); } catch { /* already gone */ }
    await sleep(250);
    try { child.kill(); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop protocol: unanswered permission emits timeout and never writes", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-desktop-timeout-"));
  const home = join(root, "data");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const child = spawnTsx([join(REPO_ROOT, "src", "engine.ts")], {
    cwd: work,
    env: isolatedEngineEnv({
      OUROBOROS_DATA_HOME: home,
      OUROBOROS_TEST: "1",
      OUROBOROS_TEST_PROVIDER_MODULE: join(REPO_ROOT, "tests2", "helpers", "engine-permission-provider.ts"),
      OUROBOROS_WORKSPACE_ROOT: work,
      OUROBOROS_PERMISSION_TIMEOUT_MS: "600",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events: any[] = [];
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += String(d); });
  createInterface({ input: child.stdout!, terminal: false }).on("line", (l) => {
    try { events.push(JSON.parse(l)); } catch { /* log line */ }
  });
  const waitFor = async (pred: (e: any) => boolean, label: string, from = 0, ms = 30_000): Promise<any> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = events.slice(from).find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`timeout waiting for ${label}; events=${JSON.stringify(events.slice(-10))}\nstderr=${stderr.slice(-1000)}`);
  };
  try {
    await waitFor((e) => e.type === "ready", "ready", 0, 45_000);
    const from = events.length;
    child.stdin!.write(JSON.stringify({ cmd: "query", id: "q-timeout", text: "write without answering" }) + "\n");
    const req = await waitFor((e) => e.type === "permission_request" && e.id, "permission_request", from);
    const timeout = await waitFor((e) => e.type === "permission_timeout" && e.id === req.id, "permission_timeout", from, 10_000);
    assert.equal(timeout.tool, "ouroboros_write");
    const done = await waitFor((e) => e.type === "done" && e.id === "q-timeout", "timeout done", from, 20_000);
    assert.equal(done.text, "permission-flow-done");
    assert.equal(existsSync(join(work, "probe-perm.txt")), false, "timed-out permission must deny, never auto-allow");
  } finally {
    try { child.stdin!.write(JSON.stringify({ cmd: "exit" }) + "\n"); } catch { /* gone */ }
    await sleep(200);
    try { child.kill(); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});
