// Global daily USD bucket: day rollover, corruption handling, and cross-process
// locked accumulation (several sessions/engines share one data home).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataPath } from "../src/data-home.js";
import { localDayKey } from "../src/runtime/cost.js";
import { readDailyCost, addDailyCost, dailyCostPath } from "../src/runtime/daily-cost.js";
import { runTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-daily-cost-"));
const oldHome = process.env.OUROBOROS_DATA_HOME;
process.env.OUROBOROS_DATA_HOME = HOME;

test.after(() => {
  if (oldHome === undefined) delete process.env.OUROBOROS_DATA_HOME; else process.env.OUROBOROS_DATA_HOME = oldHome;
  try { rmSync(HOME, { recursive: true, force: true }); } catch {}
});

test("daily bucket: missing=0, add/read accumulate, local-day rollover resets", () => {
  assert.deepEqual(readDailyCost(), { dayKey: localDayKey(), dayUsd: 0 });
  assert.deepEqual(addDailyCost(1.25), { dayKey: localDayKey(), dayUsd: 1.25 });
  assert.equal(readDailyCost().dayUsd, 1.25);
  addDailyCost(0.5);
  assert.equal(readDailyCost().dayUsd, 1.75);
  const yesterday = Date.now() - 24 * 60 * 60 * 1000;
  const old = addDailyCost(2, yesterday);
  assert.equal(old.dayKey, localDayKey(yesterday));
  assert.equal(readDailyCost().dayUsd, 0, "old-day record is reported as 0 for today");
  assert.equal(addDailyCost(0.25).dayUsd, 0.25, "first spend today starts from 0");
});

test("corrupt or invalid daily store throws (caller fails closed to local session total)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-daily-bad-"));
  const prev = process.env.OUROBOROS_DATA_HOME;
  process.env.OUROBOROS_DATA_HOME = dir;
  try {
    mkdirSync(dataPath("cost"), { recursive: true });
    writeFileSync(dataPath("cost", "daily-usd.json"), "{not json", "utf-8");
    assert.throws(() => readDailyCost());
    assert.throws(() => addDailyCost(1));
    writeFileSync(dataPath("cost", "daily-usd.json"), JSON.stringify({ dayKey: localDayKey(), usd: -5 }), "utf-8");
    assert.throws(() => readDailyCost());
  } finally {
    process.env.OUROBOROS_DATA_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent processes accumulate atomically (file lock) — no lost updates", async () => {
  const before = readDailyCost().dayUsd;
  const workers = 4;
  const perWorker = 3;
  const amount = 0.25;
  const results = await Promise.all(Array.from({ length: workers }, () =>
    runTsx(["tests2/helpers/daily-cost-worker.ts", String(amount), String(perWorker)], {
      cwd: REPO_ROOT,
      env: { ...process.env, OUROBOROS_DATA_HOME: HOME },
      timeoutMs: 60_000,
    })
  ));
  for (const r of results) assert.equal(r.code, 0, `worker failed: ${r.stderr}`);
  const after = readDailyCost().dayUsd;
  assert.ok(Math.abs((after - before) - workers * perWorker * amount) < 1e-9, `expected +${workers * perWorker * amount}, got +${after - before} (${dailyCostPath()})`);
});
