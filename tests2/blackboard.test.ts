// =============================================================================
// Blackboard unit tests — cross-instance status sharing.
// Run: npx tsx tests/blackboard.test.ts
// Uses a temp dir via the rootDir override; never touches the real ~/.ouroboros.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Blackboard, type InstanceInfo } from "../src/coordination/blackboard.js";

const STALE_MS = 90_000;         // matches src/coordination/blackboard.ts
const EXITED_GRACE_MS = 5 * 60_000;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ouro-bb-"));
}

function makeBB(dir: string, sessionId: string, name: string) {
  return new Blackboard(sessionId, { name, device: "test-dev" }, dir);
}

test("register/sync/touch/markExited persist a valid JSON record", () => {
  const dir = tempDir();
  const bb = makeBB(dir, "aaaa1111aaaa", "alice");
  bb.setExtras({ model: "deepseek-v4-flash" });
  bb.register();
  bb.sync({ state: "reasoning", currentTask: "fix the flaky test" });
  bb.touch();
  bb.markExited();

  const raw = readFileSync(join(dir, "aaaa1111aaaa.json"), "utf-8");
  const info = JSON.parse(raw) as InstanceInfo;
  assert.equal(info.version, 1);
  assert.equal(info.sessionId, "aaaa1111aaaa");
  assert.equal(info.name, "alice");
  assert.equal(info.device, "test-dev");
  assert.equal(info.model, "deepseek-v4-flash");
  assert.equal(info.state, "exited"); // markExited wins over earlier reasoning
  assert.equal(info.currentTask, "fix the flaky test");
  assert.equal(info.pid, process.pid);
  assert.equal(info.cwd, process.cwd());
  assert.ok(info.startedAt > 0);
  assert.ok(info.heartbeat > 0);
  // markExited is the last sync, so heartbeat reflects it
  assert.ok(Date.now() - info.heartbeat < 5000);
  rmSync(dir, { recursive: true, force: true });
});

test("list() excludes self and sees other instances", () => {
  const dir = tempDir();
  const a = makeBB(dir, "aaaa1111aaaa", "alice");
  const b = makeBB(dir, "bbbb2222bbbb", "bob");
  a.register();
  b.register();

  const seenByA = a.list();
  assert.equal(seenByA.length, 1);
  assert.equal(seenByA[0].sessionId, "bbbb2222bbbb");
  assert.equal(seenByA[0].name, "bob");
  // a never sees itself
  assert.ok(!seenByA.some((i) => i.sessionId === "aaaa1111aaaa"));
  rmSync(dir, { recursive: true, force: true });
});

test("setExtras after register publishes skills to disk (write-through)", () => {
  const dir = tempDir();
  const bb = makeBB(dir, "aaaa1111aaaa", "alice");
  bb.register();
  bb.setExtras({ skills: ["ouroboros:echo", "ouroboros:notify"] });

  const info = JSON.parse(readFileSync(join(dir, "aaaa1111aaaa.json"), "utf-8")) as InstanceInfo;
  assert.deepEqual(info.skills, ["ouroboros:echo", "ouroboros:notify"]);
  rmSync(dir, { recursive: true, force: true });
});

test("list() prunes stale and long-exited records but keeps fresh ones", () => {
  const dir = tempDir();
  const a = makeBB(dir, "aaaa1111aaaa", "alice");
  a.register();

  // Craft siblings directly (bypassing the class) with controlled ages.
  const craft = (id: string, heartbeatAge: number, state: string) => {
    const now = Date.now();
    const info: InstanceInfo = {
      version: 1,
      sessionId: id,
      name: id,
      device: "test-dev",
      pid: 1,
      state: state as any,
      activeSubtasks: [],
      skills: [],
      model: "",
      ports: {},
      cwd: ".",
      startedAt: now,
      heartbeat: now - heartbeatAge,
    };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(info), "utf-8");
  };
  craft("stale-alive", STALE_MS + 10_000, "idle");   // alive but heartbeat too old → deleted
  craft("old-exited", 10 * 60_000, "exited");          // exited + >5min → deleted
  craft("fresh-exited", 10_000, "exited");             // exited but within grace → kept

  const seen = a.list();
  const ids = seen.map((i) => i.sessionId);
  assert.ok(!ids.includes("stale-alive"), "stale alive instance must be pruned");
  assert.ok(!ids.includes("old-exited"), "long-exited instance must be pruned");
  assert.ok(ids.includes("fresh-exited"), "freshly-exited instance must be kept");

  // pruned files physically removed
  assert.ok(!readdirSync(dir).includes("stale-alive.json"));
  assert.ok(!readdirSync(dir).includes("old-exited.json"));
  rmSync(dir, { recursive: true, force: true });
});

test("idle sync persists lastTask/lastResult so others know what was done", () => {
  const dir = tempDir();
  const a = makeBB(dir, "aaaa1111aaaa", "alice");
  const b = makeBB(dir, "bbbb2222bbbb", "bob");
  a.register();
  b.register();
  a.sync({ state: "reasoning", currentTask: "write the report" });
  a.sync({ state: "idle", currentTask: "", lastTask: "write the report", lastResult: "Report done: 3 sections." });

  const seen = b.list();
  const aInfo = seen.find((i) => i.sessionId === "aaaa1111aaaa");
  assert.ok(aInfo, "b must see a after a goes idle");
  assert.equal(aInfo!.state, "idle");
  assert.equal(aInfo!.currentTask, "");
  assert.equal(aInfo!.lastTask, "write the report");   // completed work survives idle
  assert.equal(aInfo!.lastResult, "Report done: 3 sections.");
  rmSync(dir, { recursive: true, force: true });
});

test("atomic write leaves no .tmp files behind", () => {
  const dir = tempDir();
  const bb = makeBB(dir, "aaaa1111aaaa", "alice");
  bb.register();
  bb.sync({ state: "reasoning" });
  bb.sync({ currentTask: "x" });
  bb.touch();
  const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
  rmSync(dir, { recursive: true, force: true });
});
