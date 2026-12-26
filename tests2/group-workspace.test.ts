// =============================================================================
// 组统一工作区（2026-10-17 用户要求：「管理代理组页面可以手动统一设置工作区」）。
//
// 真引擎验证：一条 `group_set_workspace` 必须同时
//   ① 写进 group.yaml（UI 回读要能看到）；
//   ② 写进**每个成员会话**的 meta.json.workspaceRoot —— 包括**停着的成员**
//      （它们没有活引擎，桌面把命令路由到系统引擎时不能只改系统引擎自己的 meta）。
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEngineEnv } from "./helpers/isolated-env.js";
import { spawnTsx } from "./helpers/tsx-spawn.js";
import { cleanupTempDir, stopChild, waitForChildExit } from "./helpers/test-cleanup.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const engineScript = join(repoRoot, "src", "engine.ts");
const SID_A = "20261017-100000-gw-a";
const SID_B = "20261017-100001-gw-b";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("⭐ group_set_workspace：group.yaml + 每个成员会话 meta 都写入（停着的成员也生效）", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ouro-gw-"));
  const home = join(root, "data");
  const work = join(root, "work");
  const target = join(root, "shared-workspace");
  mkdirSync(work, { recursive: true });
  mkdirSync(target, { recursive: true });
  const prevHome = process.env.ORBLOOP_DATA_HOME;
  process.env.ORBLOOP_DATA_HOME = home;

  // 两个成员会话（都"停着"——没有引擎）
  for (const sid of [SID_A, SID_B]) {
    const d = join(home, "sessions", sid);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "meta.json"), JSON.stringify({ sessionId: sid, createdAt: new Date().toISOString() }), "utf-8");
  }

  const groups = await import("../src/coordination/groups.js");
  const g = groups.createGroup({ name: "工作区组", description: "验证统一工作区" });
  groups.addMember(g.id, { sessionId: SID_A, role: "lead", name: "甲" });
  groups.addMember(g.id, { sessionId: SID_B, role: "member", name: "乙" });

  const child = spawnTsx([engineScript], {
    cwd: work,
    env: isolatedEngineEnv({ ORBLOOP_DATA_HOME: home, ORBLOOP_TEST: "1" }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events: any[] = [];
  const rl = createInterface({ input: child.stdout!, terminal: false });
  rl.on("error", () => { /* Interface 会重发流的错误 */ });
  rl.on("line", (l) => { try { events.push(JSON.parse(l)); } catch { /* 非 JSON */ } });
  const until = async (pred: (e: any) => boolean, ms = 30_000): Promise<any> => {
    const dl = Date.now() + ms;
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() > dl) return null;
      await sleep(100);
    }
  };
  try {
    assert.ok(await until((e) => e.type === "ready", 45_000), "引擎没起来");
    child.stdin!.write(JSON.stringify({ cmd: "group_set_workspace", groupId: g.id, dir: target }) + "\n");
    const listed = await until((e) => e.type === "groups_list" && e.groups?.some((x: any) => x.id === g.id && x.workspaceRoot), 20_000);
    assert.ok(listed, "groups_list 里要带 workspaceRoot");
    assert.equal(listed.groups.find((x: any) => x.id === g.id).workspaceRoot, target);

    for (const sid of [SID_A, SID_B]) {
      const meta = JSON.parse(readFileSync(join(home, "sessions", sid, "meta.json"), "utf-8"));
      assert.equal(meta.workspaceRoot, target, `${sid} 的 meta 要指向统一工作区`);
    }
    assert.ok(existsSync(join(home, "groups", g.id, "group.yaml")), "group.yaml 仍在");

    // 清除：meta 里的字段消失
    child.stdin!.write(JSON.stringify({ cmd: "group_set_workspace", groupId: g.id, dir: "" }) + "\n");
    const clearDeadline = Date.now() + 20_000;
    let cleared = false;
    while (Date.now() < clearDeadline) {
      const metas = [SID_A, SID_B].map((sid) => {
        try { return JSON.parse(readFileSync(join(home, "sessions", sid, "meta.json"), "utf-8")) as { workspaceRoot?: string }; } catch { return {}; }
      });
      if (metas.every((m) => m.workspaceRoot === undefined)) { cleared = true; break; }
      await sleep(100);
    }
    assert.ok(cleared, "clearing group workspace must remove workspaceRoot from all member metas");
    for (const sid of [SID_A, SID_B]) {
      const meta = JSON.parse(readFileSync(join(home, "sessions", sid, "meta.json"), "utf-8"));
      assert.equal(meta.workspaceRoot, undefined, `${sid} 清除后不该再有 workspaceRoot`);
    }
  } finally {
    try { child.stdin!.write(JSON.stringify({ cmd: "exit" }) + "\n"); } catch { /* already closed */ }
    await waitForChildExit(child, 3_000);
    await stopChild(child);
    if (prevHome === undefined) delete process.env.ORBLOOP_DATA_HOME;
    else process.env.ORBLOOP_DATA_HOME = prevHome;
    cleanupTempDir(root, "group-workspace");
  }
});
