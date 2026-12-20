// =============================================================================
// Agent-group CLI smoke test — REAL run against the filesystem group registry.
//
//   Run manually from the repo root (needs the real API key in .env; ~1-2 min):
//     OUROBOROS_ALLOW_REAL=1 npx tsx tests2/smoke-groups.ts
//   PowerShell:  $env:OUROBOROS_ALLOW_REAL="1"; npx tsx tests2/smoke-groups.ts
//
// Exercises the pieces the unit suite can't (they need a live CLI):
//   ① boot the CLI in an isolated OUROBOROS_DATA_HOME → read its sessionId from
//      the blackboard record (the CLI generates a fresh id every boot, so the
//      group.yaml must be written with THAT id — the "手写 group.yaml 入组" flow)
//   ② write <home>/groups/g-smoke-*/group.yaml with that sessionId as lead
//   ③ /group-sync re-derives membership at runtime → /groups shows
//      "◈ 冒烟组 … ← you (lead)"; ask the lead "你是什么组的？" → it answers from
//      its injected ## Group Context (group name + members), not from thin air
//   ④ /exit marks the instance exited
//
// NOTE: close other live Ouroboros instances first so the instance count is
// clean. Intentionally NOT part of the unit suite — it makes a real LLM call.
// =============================================================================

import { type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnTsx } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";

if (process.env.OUROBOROS_ALLOW_REAL !== "1") {
  console.error(
    "✕ 这是真机冒烟：会启动真实 CLI 并调用真实模型。" +
      "确认后设置 OUROBOROS_ALLOW_REAL=1 再运行。",
  );
  process.exit(2);
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/");

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label: string, timeoutMs: number, fn: () => boolean): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(500);
  }
  throw new Error(`TIMEOUT (${timeoutMs}ms): ${label}`);
}

function spawnInstance(home: string, name: string): { proc: ChildProcess; out: string; err: string } {
  const proc = spawnTsx(["src/repl.ts"], {
    cwd: repoRoot,
    env: isolatedProcessEnv({
      OUROBOROS_DATA_HOME: home,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY, // 已过 opt-in 门槛
      OUROBOROS_INSTANCE_NAME: name,
      OUROBOROS_DEVICE: "smoke-groups",
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const r = { proc, out: "", err: "" };
  proc.stdout!.on("data", (d: Buffer) => { r.out += strip(d.toString()); });
  proc.stderr!.on("data", (d: Buffer) => { r.err += strip(d.toString()); });
  return r;
}

async function main(): Promise<void> {
  const envText = existsSync(join(repoRoot, ".env")) ? readFileSync(join(repoRoot, ".env"), "utf-8") : "";
  if (!/DEEPSEEK_API_KEY\s*=\s*\S+/.test(envText)) {
    console.error("✕ DEEPSEEK_API_KEY not found in .env — aborting smoke (needs the real key for the identity question)");
    process.exit(2);
  }

  const home = mkdtempSync(join(tmpdir(), "ouro-groups-smoke-"));
  let kid: ReturnType<typeof spawnInstance> | null = null;
  try {
    // ---- ① first boot: learn this machine's fresh sessionId ----
    kid = spawnInstance(home, "smoke-lead");
    await waitFor("boot", 120_000, () => kid!.proc.exitCode !== null || kid!.out.includes("You >"));
    if (kid.proc.exitCode !== null) throw new Error(`CLI crashed on first boot (exit ${kid.proc.exitCode}):\n${kid.err}`);

    const instanceFiles = readdirSync(join(home, "instances")).filter((f) => f.endsWith(".json"));
    if (instanceFiles.length < 1) throw new Error(`no blackboard record under isolated home: ${home}/instances`);
    const sid: string = JSON.parse(readFileSync(join(home, "instances", instanceFiles[0]), "utf-8")).sessionId;
    if (!/^[0-9A-Za-z-]{4,64}$/.test(sid)) throw new Error(`sessionId shape: ${sid}`);
    console.log(`  ✓ booted, sessionId=${sid}`);

    // ---- ② write group.yaml with that sessionId as the LEAD (手写入组) ----
    const gid = "g-smoke-a1b2";
    const groupDir = join(home, "groups", gid);
    mkdirSync(groupDir, { recursive: true });
    const now = new Date().toISOString();
    const yamlText = [
      `id: ${gid}`,
      `name: "冒烟组"`,
      `description: "验证代理组 CLI 冒烟的职责说明书"`,
      `members:`,
      `  - sessionId: "${sid}"`,
      `    role: lead`,
      `    name: "主代理"`,
      `createdAt: "${now}"`,
      `updatedAt: "${now}"`,
      "",
    ].join("\n");
    writeFileSync(join(groupDir, "group.yaml"), yamlText, "utf-8");
    console.log("  ✓ wrote group.yaml with the current sessionId as lead");

    // ---- ③ /group-sync re-derives membership at runtime, then /groups shows us ----
    const len0 = kid.out.length;
    kid.proc.stdin!.write("/group-sync\n");
    await waitFor("/group-sync output", 20_000, () => kid!.out.length > len0 && /Synced/.test(kid!.out.slice(len0)));
    let end = kid.out.indexOf("You >", len0);
    const syncBlock = kid.out.slice(len0, end === -1 ? kid.out.length : end);
    if (!syncBlock.includes("lead")) throw new Error(`/group-sync should report lead role:\n${syncBlock}`);
    console.log(`  ✓ /group-sync: ${syncBlock.replace(/\s+/g, " ").trim()}`);

    const len0b = kid.out.length;
    kid.proc.stdin!.write("/groups\n");
    await waitFor("/groups output", 20_000, () => kid!.out.length > len0b && /Agent groups/.test(kid!.out.slice(len0b)));
    end = kid.out.indexOf("You >", len0b);
    const gBlock = kid.out.slice(len0b, end === -1 ? kid.out.length : end);
    if (!gBlock.includes("冒烟组")) throw new Error(`/groups should name the group:\n${gBlock}`);
    if (!gBlock.includes("← you (lead)")) throw new Error(`/groups should mark us as lead:\n${gBlock}`);
    if (!gBlock.includes("◎ 主代理")) throw new Error(`/groups should render the lead member:\n${gBlock}`);
    console.log(`  ✓ /groups lists 冒烟组 + ← you (lead) + ◎ 主代理:\n${gBlock.replace(/^/gm, "    ")}`);

    // Identity question — answered from the injected ## Group Context.
    const len1 = kid.out.length;
    kid.proc.stdin!.write("你是什么组的？你的组名和职责是什么？用一句话直接回答，不要调用任何工具。\n");
    await waitFor("identity answer", 90_000, () => kid!.out.length > len1 && /冒烟组/.test(kid!.out.slice(len1)));
    end = kid.out.indexOf("You >", len1);
    const answer = kid.out.slice(len1, end === -1 ? kid.out.length : end).trim();
    if (!answer.includes("冒烟组")) throw new Error(`lead should answer with its group name:\n${answer}`);
    console.log(`  ✓ lead answered from Group Context: ${answer.replace(/\s+/g, " ").slice(0, 140)}…`);

    // ---- ④ exit ----
    kid.proc.stdin!.write("/exit\n");
    await waitFor("final exit", 30_000, () => kid!.proc.exitCode !== null);
    if (kid.proc.exitCode !== 0) throw new Error(`final CLI exit code ${kid.proc.exitCode}`);
    kid = null;
    console.log("\n  ★ GROUPS SMOKE PASS — CLI derived membership at boot, /groups listed it, lead knew its group");
  } finally {
    if (kid && kid.proc.exitCode === null) kid.proc.kill();
    // Wait for full exit before rmSync — on Windows a still-exiting child holds
    // files under home and deletion races the child's open handles.
    if (kid && kid.proc.exitCode === null) {
      await new Promise<void>((r) => kid!.proc.once("exit", () => r()));
    }
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error("✕ GROUPS SMOKE FAIL:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
