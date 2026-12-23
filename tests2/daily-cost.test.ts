// Global daily USD bucket: day rollover, corruption handling, and cross-process
// locked accumulation (several sessions/engines share one data home).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataPath } from "../src/data-home.js";
import { localDayKey } from "../src/runtime/cost.js";
import { readDailyCost, readDailyCostRecovering, addDailyCost, dailyCostPath, DailyCostCorruptionError } from "../src/runtime/daily-cost.js";
import { costLimitReason } from "../src/runtime/cost.js";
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

function withBadStore(content: string, fn: (dir: string, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ouro-daily-bad-"));
  const prev = process.env.OUROBOROS_DATA_HOME;
  process.env.OUROBOROS_DATA_HOME = dir;
  try {
    mkdirSync(dataPath("cost"), { recursive: true });
    const path = dailyCostPath();
    writeFileSync(path, content, "utf-8");
    fn(dir, path);
  } finally {
    process.env.OUROBOROS_DATA_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("corrupt daily store: strict read throws; recovery quarantines and fails closed at the cap", () => {
  withBadStore("{not json", (_dir, path) => {
    assert.throws(() => readDailyCost(), (e: unknown) => e instanceof DailyCostCorruptionError && e.code === "DAILY_COST_CORRUPT");
    const rec = readDailyCostRecovering(Date.now(), { maxDailyUsd: 25, seedUsd: 4 });
    assert.equal(rec.dayUsd, 25, "cap configured ⇒ recovery seeds at least the cap (fail closed)");
    assert.equal(rec.recoveredFromCorrupt, true);
    assert.equal(rec.recoverySource, "seed");
    assert.equal(rec.degraded, true);
    assert.ok(rec.quarantinePath && existsSync(rec.quarantinePath), "corrupt primary must be preserved");
    assert.match(readFileSync(rec.quarantinePath!, "utf-8"), /not json/);
    assert.equal(readDailyCost().dayUsd, 25, "repaired primary is valid JSON");
    assert.ok(existsSync(`${path}.bak`), "repaired bucket is mirrored to .bak");
    const limits = { pricing: {}, fallback: { inputPerMillion: 0, outputPerMillion: 0, cacheHitPerMillion: 0, cacheMissPerMillion: 0 }, maxTurnUsd: 0, maxSessionUsd: 0, maxDailyUsd: 25 };
    assert.match(costLimitReason(limits, { dayKey: rec.dayKey, dayUsd: rec.dayUsd, sessionUsd: 0 }, 0) || "", /daily cost budget exceeded/);
  });
  withBadStore(JSON.stringify({ dayKey: localDayKey(), usd: -5 }), (_dir, _path) => {
    assert.throws(() => readDailyCost(), /invalid daily cost file/);
    const rec = readDailyCostRecovering(Date.now(), { seedUsd: 0 });
    assert.equal(rec.recoveredFromCorrupt, true);
    assert.equal(rec.dayUsd, 0);
    assert.equal(readDailyCost().dayUsd, 0);
  });
});

test("corrupt daily store: no-cap recovery uses local seed / backup and reconciles pending deltas", () => {
  withBadStore("{bad", (_dir, path) => {
    const rec = readDailyCostRecovering(Date.now(), { seedUsd: 2 });
    assert.equal(rec.dayUsd, 2, "no configured cap ⇒ seed from the caller's local total");
    assert.equal(rec.recoverySource, "seed");
    assert.equal(addDailyCost(1).dayUsd, 3);
    // Corrupt the primary again: .bak holds the latest successfully written value.
    writeFileSync(path, "{bad-again");
    const rec2 = readDailyCostRecovering(Date.now(), { seedUsd: 0 });
    assert.equal(rec2.dayUsd, 3);
    assert.equal(rec2.recoverySource, "backup");
    assert.equal(rec2.recoveredFromCorrupt, true);
    // A prior failed global write is represented by seedUsd; the next add reconciles it.
    const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
    const rec3 = addDailyCost(0.5, tomorrow, { seedUsd: 7 });
    assert.equal(rec3.dayUsd, 7.5, "max(stored, seedUsd) + delta must not lose pending local spend");
    assert.equal(readDailyCost(tomorrow).dayUsd, 7.5);
  });
});

test("daily recovery: valid reads, corrupt backup falls back to seed, old-day backup yields zero, zero delta", () => {
  withBadStore(JSON.stringify({ dayKey: localDayKey(), usd: 1.5 }), (_dir, _path) => {
    assert.equal(readDailyCostRecovering().dayUsd, 1.5, "valid read path");
    assert.equal(addDailyCost(0).dayUsd, 1.5, "non-positive/zero delta adds nothing");
    assert.equal(addDailyCost(-2).dayUsd, 1.5);
    assert.equal(readDailyCostRecovering(Date.now() + 24 * 60 * 60 * 1000).dayUsd, 0, "valid old-day file reads as zero for today");
  });
  withBadStore("{bad", (_dir, path) => {
    writeFileSync(`${path}.bak`, "{also-bad", "utf-8");
    const rec = readDailyCostRecovering(Date.now(), { seedUsd: 1 });
    assert.equal(rec.recoveredFromCorrupt, true);
    assert.equal(rec.recoverySource, "seed", "corrupt backup is ignored; local seed is used");
    assert.equal(rec.dayUsd, 1);
  });
  withBadStore("{bad", (_dir, path) => {
    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    writeFileSync(`${path}.bak`, JSON.stringify({ dayKey: localDayKey(yesterday), usd: 9 }), "utf-8");
    const rec = readDailyCostRecovering(Date.now(), { seedUsd: 0 });
    assert.equal(rec.recoverySource, "backup");
    assert.equal(rec.dayUsd, 0, "an old-day backup must not count as today's spend");
  });
});

test("daily store: backup write is best-effort; non-corruption IO errors are not quarantined", () => {
  withBadStore(JSON.stringify({ dayKey: localDayKey(), usd: 1 }), (_dir, path) => {
    mkdirSync(`${path}.bak`); // a directory blocks the best-effort backup rename
    const r = addDailyCost(0.5);
    assert.equal(r.dayUsd, 1.5, "primary add still succeeds when only the .bak mirror fails");
    rmSync(`${path}.bak`, { recursive: true, force: true });
  });
  withBadStore("{}", (_dir, path) => {
    rmSync(path, { force: true });
    mkdirSync(path); // reading a directory is an IO error, not JSON corruption
    assert.throws(() => readDailyCostRecovering(), (e: unknown) => (e as { code?: string }).code !== "DAILY_COST_CORRUPT");
    assert.throws(() => addDailyCost(1), (e: unknown) => (e as { code?: string }).code !== "DAILY_COST_CORRUPT");
  });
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
