// =============================================================================
// Multi-open smoke test — REAL 3-instance run against the filesystem blackboard.
//
//   Run manually from the repo root (needs the real API key in .env; ~2-3 min):
//     OUROBOROS_ALLOW_REAL=1 npx tsx tests2/smoke-multi.ts
//   PowerShell:  $env:OUROBOROS_ALLOW_REAL="1"; npx tsx tests2/smoke-multi.ts
//
// Asserts the multi-open + coordination work end to end:
//   ① 3 instances boot in the SAME cwd without EADDRINUSE (ports fall back)
//   ② <临时 OUROBOROS_DATA_HOME>/instances/ gains 3 blackboard records
//   ③ `ourob instances` and instance A's /instances see B and C
//   ④ `ourob send <B-id> "..."` and A's /send both land in B's inbox
//   ⑤ concurrent long tasks auto-commit without leaving .git/index.lock
//   ⑥ /exit on each marks its blackboard record exited
//
// NOTE: data goes to a temp OUROBOROS_DATA_HOME, but the auto-commit step still
// touches the REAL repo git. This is intentionally NOT part of the unit suite —
// it makes real LLM calls and requires OUROBOROS_ALLOW_REAL=1.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnTsx, resolveTsxInvocation } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";

if (process.env.OUROBOROS_ALLOW_REAL !== "1") {
  console.error(
    "✕ 这是真机冒烟：会启动真实 CLI、调用真实模型，并可能修改仓库 git 状态。" +
      "确认后设置 OUROBOROS_ALLOW_REAL=1 再运行。",
  );
  process.exit(2);
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/");
const smokeHome = mkdtempSync(join(tmpdir(), "ouro-smoke-multi-"));
const instancesDir = join(smokeHome, "instances");

/** 子进程环境：不继承宿主身份/密钥，数据目录钉到临时 home。 */
function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  return isolatedProcessEnv({ OUROBOROS_DATA_HOME: smokeHome, ...extra });
}

/** 用本机 tsx 直接跑 CLI（不经过 npx/shell，避免 Windows 下找不到命令或引号被改写）。 */
function runCli(args: string[], env: Record<string, string> = childEnv()): string {
  const inv = resolveTsxInvocation();
  if (!inv) throw new Error("找不到本机 tsx，请先 npm install");
  return execFileSync(inv.cmd, [...inv.prefix, "src/repl.ts", ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf-8",
  });
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label: string, timeoutMs: number, fn: () => boolean): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(500);
  }
  throw new Error(`TIMEOUT (${timeoutMs}ms): ${label}`);
}

// Session ids start with YYYYMMDD generated in LOCAL time — the /instances short
// id is just that date. Use local time too, or the day can be off by one just
// after midnight when UTC is still the previous day.
const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
})();

// Fail fast if there's no key for the real-LLM step (the app loads .env itself).
{
  const envText = existsSync(join(repoRoot, ".env")) ? readFileSync(join(repoRoot, ".env"), "utf-8") : "";
  if (!/DEEPSEEK_API_KEY\s*=\s*\S+/.test(envText)) {
    console.error("✕ DEEPSEEK_API_KEY not found in .env — aborting smoke (needs the real key for the auto-commit step)");
    process.exit(2);
  }
}

function spawnInstance(name: string): { name: string; proc: ChildProcess; out: string; err: string } {
  const proc = spawnTsx(["src/repl.ts"], {
    cwd: repoRoot,
    env: childEnv({
      OUROBOROS_INSTANCE_NAME: name,
      OUROBOROS_DEVICE: "smoke",
      WECHAT_CORP_ID: "smoke-corp", // makes each instance bind the shared 9878 → real EADDRINUSE exercise
      WECHAT_TOKEN: "smoke-token",
      WECHAT_PORT: "9878",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const r = { name, proc, out: "", err: "" };
  proc.stdout!.on("data", (d: Buffer) => { r.out += strip(d.toString()); });
  proc.stderr!.on("data", (d: Buffer) => { r.err += strip(d.toString()); });
  return r;
}

test("multi-open: 3 instances boot, share blackboard, exchange messages, exit cleanly", { timeout: 600_000 }, async () => {
  let before = new Set<string>();
  try { before = new Set(readdirSync(instancesDir).filter((f) => f.endsWith(".json"))); } catch { /* no dir yet */ }

  const kids: ReturnType<typeof spawnInstance>[] = [];
  try {
    // ---- ① boot 3 instances, no EADDRINUSE ----
    for (const n of ["A", "B", "C"]) kids.push(spawnInstance(n));
    for (const k of kids) {
      await waitFor(`boot ${k.name}`, 120_000, () => k.proc.exitCode !== null || k.out.includes("You >"));
    }
    for (const k of kids) {
      assert.equal(k.proc.exitCode, null, `instance ${k.name} crashed during boot (exit ${k.proc.exitCode})`);
      assert.ok(!/EADDRINUSE/.test(k.err), `instance ${k.name} hit EADDRINUSE:\n${k.err}`);
      assert.ok(!/Fatal/.test(k.err + k.out), `instance ${k.name} fatal error:\n${k.err}`);
      console.log(`  ✓ ${k.name} booted (ports fall back, no crash)`);
    }

    // ---- ② blackboard records ----
    const newFiles = readdirSync(instancesDir).filter((f) => f.endsWith(".json") && !before.has(f));
    assert.ok(newFiles.length >= 3, `expected >=3 new instance json files, got ${newFiles.length}`);
    const meta: Record<string, { sessionId: string }> = {};
    for (const f of newFiles) {
      const i = JSON.parse(readFileSync(join(instancesDir, f), "utf-8"));
      if (i && i.name) meta[i.name] = { sessionId: i.sessionId };
    }
    for (const n of ["A", "B", "C"]) assert.ok(meta[n], `no blackboard record for instance ${n}`);
    console.log(`  ✓ ${newFiles.length} blackboard records in temp instances/ (A/B/C)`);

    // ---- ③ fast CLI `instances` + A's /instances see B and C ----
    const listOut = runCli(["instances"]);
    for (const n of ["A", "B", "C"]) {
      assert.ok(listOut.includes(` ${n}  │  ${today}`), `ourob instances missing ${n}:\n${listOut}`);
    }
    console.log("  ✓ `ourob instances` lists A/B/C");

    const a = kids[0];
    const aLen = a.out.length;
    a.proc.stdin!.write("/instances\n");
    await waitFor("A /instances output", 20_000, () => a.out.length > aLen && /Instances \(\d+\)/.test(a.out.slice(aLen)));
    const aEnd = a.out.indexOf("You >", aLen);
    const aBlock = a.out.slice(aLen, aEnd === -1 ? a.out.length : aEnd);
    assert.ok(aBlock.includes(` B ${today}@smoke`), `A /instances should show B:\n${aBlock}`);
    assert.ok(aBlock.includes(` C ${today}@smoke`), `A /instances should show C:\n${aBlock}`);
    console.log("  ✓ A's /instances shows B and C");

    // ---- /debug on all 3: B and C must fall back off port 9877, no crash ----
    for (const k of kids) k.proc.stdin!.write("/debug\n");
    await sleep(4000);
    for (const k of kids) {
      assert.equal(k.proc.exitCode, null, `instance ${k.name} crashed after /debug`);
      assert.ok(!/Fatal/.test(k.err + k.out), `instance ${k.name} fatal after /debug:\n${k.err}`);
    }
    console.log("  ✓ /debug on all 3 (second/third fall back off :9877, no crash)");

    // ---- ④ inbox: fast CLI send + in-REPL /send ----
    const bId = meta["B"].sessionId;
    const sendOut = runCli(["send", bId, "hello from smoke cli"]);
    assert.ok(sendOut.includes("Sent to"), `ourob send failed:\n${sendOut}`);
    const bInboxDir = join(instancesDir, bId, "inbox");
    assert.ok(existsSync(bInboxDir), "B's inbox dir must exist");
    const msgs1 = readdirSync(bInboxDir).filter((f) => f.endsWith(".json"));
    assert.ok(msgs1.length >= 1, "B's inbox must have the cli message");
    const m1 = JSON.parse(readFileSync(join(bInboxDir, msgs1[0]), "utf-8"));
    assert.equal(m1.text, "hello from smoke cli");

    const aLen2 = a.out.length;
    a.proc.stdin!.write(`/send ${bId} hi from A\n`);
    await waitFor("A /send ack", 15_000, () => a.out.length > aLen2 && a.out.slice(aLen2).includes("Sent to"));
    const msgs2 = readdirSync(bInboxDir).filter((f) => f.endsWith(".json"));
    assert.ok(msgs2.length >= 2, "B's inbox must now also have A's message");
    console.log("  ✓ inbox: `ourob send` + A's /send both land in B's inbox");

    // ---- ⑤ concurrent long tasks → auto-commit, no .git/index.lock left ----
    // Under piped stdin dangerous tools (write/edit/bash) are denied — they need
    // a TTY permission prompt. So the repo change is pre-staged here and each
    // instance drives a text-only query; the auto-commit fires on any >100-char
    // response once git status shows changes. All 3 race to commit, exercising
    // the gitExecRetry index.lock path.
    const staged = ["smoke-A.txt", "smoke-B.txt", "smoke-C.txt"];
    // Unique content per run: if the file was already committed by an earlier run,
    // identical bytes produce no git delta and the auto-commit has nothing to do.
    const marker = Date.now();
    for (const f of staged) writeFileSync(join(repoRoot, f), `ouroboros multi smoke ${f} ${marker}\n`, "utf-8");

    const queries: Array<[ReturnType<typeof spawnInstance>, string]> = [
      [kids[0], "请用 6 句话解释 smoke 测试中多 agent 黑板协同是怎么工作的，不要调用任何工具"],
      [kids[1], "请用 6 句话解释 smoke 测试中实例之间的消息是怎么投递的，不要调用任何工具"],
      [kids[2], "请用 6 句话解释 smoke 测试中多个实例共享工作目录怎么避免冲突，不要调用任何工具"],
    ];
    for (const [k, q] of queries) k.proc.stdin!.write(q + "\n");

    // Any of the 3 racing instances committing the staged files is success.
    // Check the last few commits rather than just `git log -1`: a concurrent
    // instance or an unrelated auto-commit can land right after ours.
    const hasSmokeCommit = (): boolean => {
      try {
        const files = execSync(`git log -5 --name-only --format=`, { cwd: repoRoot, encoding: "utf-8" });
        return files.includes("smoke-A.txt");
      } catch { return false; }
    };
    await waitFor("auto-commit of staged files", 180_000, hasSmokeCommit);

    for (const k of kids) {
      assert.equal(k.proc.exitCode, null, `instance ${k.name} crashed during the LLM task (exit ${k.proc.exitCode})`);
    }
    for (const f of staged) {
      assert.ok(existsSync(join(repoRoot, f)), `expected ${f} to exist`);
    }
    assert.ok(!existsSync(join(repoRoot, ".git", "index.lock")), ".git/index.lock must not be left behind");
    const top = execSync(`git log -1 --format=%s`, { cwd: repoRoot, encoding: "utf-8" }).trim();
    console.log(`  ✓ concurrent auto-commit done, no index.lock (top: ${top.slice(0, 60)})`);

    // ---- ⑦ async round-trip: A messages B via send_message, B auto-replies ----
    // ask was retired (2026-09-06): inter-agent Q&A goes through send_message
    // (fire-and-forget note). A note lands in B's inbox; B answers on a later turn
    // and finalizeQuery auto-replies the answer back to A (reply-kind note). These
    // are UNGROUPED instances, so B needs a poke to start that turn (grouped agents
    // with on-message autonomy self-run it — the peer-turn path tested in
    // tests/engine.test.ts). The poke makes B consume the note, which records the
    // peer and triggers the auto-reply.
    const bFullId = meta["B"].sessionId;
    const b = kids[1]; // A's handle is the outer `a` (kids[0])
    const aInboxDir = join(instancesDir, meta["A"].sessionId, "inbox");
    a.proc.stdin!.write(
      `请使用工具 ouroboros:send_message 向实例 B（会话 ID：${bFullId}）发消息："你刚才在做什么？"，完成后把工具回执告诉我。\n`
    );

    const hasMsgInB = (): boolean => {
      try {
        const dir = join(instancesDir, bFullId, "inbox");
        return readdirSync(dir).filter((f) => f.endsWith(".json")).some((f) => {
          try { return JSON.parse(readFileSync(join(dir, f), "utf-8")).from?.sessionId === meta["A"].sessionId; } catch { return false; }
        });
      } catch { return false; }
    };
    await waitFor("B received a message from A", 60_000, hasMsgInB);
    console.log("  ✓ A messaged B (send_message note landed in B's inbox)");

    // Poke B to process the note; its final answer (opening with a fixed marker)
    // is auto-replied to A.
    b.proc.stdin!.write(
      `你收到了一条来自实例 A 的组内消息（在收件箱里，尚未处理）。请处理它并回答里面的问题；回答的开头请写「B回复A:」然后继续。你的最终答复会在回合结束时自动回送给 A，无需自己调用 send_message。\n`
    );

    const hasReplyToA = (): boolean => {
      try {
        return readdirSync(aInboxDir).filter((f) => f.endsWith(".json")).some((f) => {
          try { return JSON.parse(readFileSync(join(aInboxDir, f), "utf-8")).type === "reply"; } catch { return false; }
        });
      } catch { return false; }
    };
    await waitFor("A received a reply from B's turn", 120_000, hasReplyToA);
    console.log("  ✓ B answered on its turn; the reply was auto-sent back to A's inbox");

    // Poke A to relay B's answer; the fixed marker makes the echo assertable.
    const aLen7 = a.out.length;
    a.proc.stdin!.write(
      `你现在收件箱里应有来自实例 B 的回复。请把它开头为「B回复A:」的那条回复内容原样复述给我。\n`
    );
    await waitFor("A relayed the reply in its answer", 60_000, () => a.out.slice(aLen7).includes("B回复A:"));
    console.log("  ✓ A surfaced the reply from B in its final answer");

    // ---- ⑥ /exit marks each instance exited ----
    for (const k of kids) k.proc.stdin!.write("/exit\n");
    for (const k of kids) {
      await waitFor(`${k.name} exit`, 90_000, () => k.proc.exitCode !== null);
      assert.equal(k.proc.exitCode, 0, `instance ${k.name} exit code ${k.proc.exitCode}`);
    }
    const aMeta = JSON.parse(readFileSync(join(instancesDir, `${meta["A"].sessionId}.json`), "utf-8"));
    assert.equal(aMeta.state, "exited", "A's blackboard record must be marked exited");
    console.log("  ✓ all 3 instances exited cleanly; A's record marked exited");

    console.log("\n  ★ SMOKE PASS — 3 instances ran concurrently, shared state, exchanged messages, committed safely");
  } finally {
    for (const k of kids) { try { if (k.proc.exitCode === null) k.proc.kill(); } catch {} }
    rmSync(smokeHome, { recursive: true, force: true });
    // Clean up the auto-commit staging files so they never persist in the repo:
    // step ⑤'s auto-commit commits them, so remove them and commit the removal here.
    const smokeFiles = ["smoke-A.txt", "smoke-B.txt", "smoke-C.txt"];
    try {
      for (const f of smokeFiles) rmSync(join(repoRoot, f), { force: true });
      const st = execSync(`git status --porcelain -- ${smokeFiles.join(" ")}`, { cwd: repoRoot, encoding: "utf-8" }).trim();
      if (st) {
        execSync(`git rm -f --quiet ${smokeFiles.join(" ")}`, { cwd: repoRoot, encoding: "utf-8" });
        execSync(`git commit -m "[ouroboros] smoke-multi: cleanup staged files" --quiet`, { cwd: repoRoot, encoding: "utf-8" });
      }
    } catch { /* nothing to clean (files were never committed) */ }
  }
});
