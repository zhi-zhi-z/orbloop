// Security boundary for WeChat: external messages must never run on the CLI's
// writable queryLoop. The only supported WeChat entry is the dedicated
// shared-runtime bot (`npm run wechat`), which installs the one-way read-only
// latch BEFORE bootstrap. This guards the exact regression that shipped the
// inline `createWechatServer({ enqueueQuery })` block in repl.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import { spawnTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf-8");

test("CLI repl must not start WeChat inline on its writable queryLoop", () => {
  const repl = read("src/repl.ts");
  assert.doesNotMatch(repl, /createWechatServer/, "the CLI must not own a WeChat server");
  assert.doesNotMatch(repl, /cloudflared/, "tunnel lifecycle belongs to the dedicated bot entry");
  assert.doesNotMatch(repl, /enqueueQuery:\s*async\s*\(input/, "no inline WeChat enqueueQuery bridge");
  assert.match(repl, /WECHAT_CORP_ID/, "CLI may still detect configured credentials for the notice");
  assert.match(repl, /npm run wechat/, "CLI notice points to the read-only entry");
});

test("wechat-bot.ts is the dedicated read-only entry exposed as `npm run wechat`", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  assert.match(pkg.scripts?.wechat ?? "", /tsx\s+src\/wechat-bot\.ts/, "npm script must launch the dedicated bot");
  const bot = read("src/wechat-bot.ts");
  assert.match(bot, /createWechatSharedRuntime\s*\(/, "bot must use the shared runtime");
  assert.match(bot, /runtime\.query\s*\(/, "messages go through the shared runtime handle");
  assert.doesNotMatch(bot, /from\s+["']\.\/repl\.js["']/, "entry must not import the writable repl directly");
  assert.match(bot, /createWechatServer\s*\(/, "entry owns the WeChat HTTP server");
  assert.match(bot, /ORBLOOP_WECHAT_TUNNEL/, "optional tunnel is controlled from the dedicated entry");
  // The lock must be installed before the dynamic import of repl/bootstrap.
  const shared = read("src/wechat/shared-runtime.ts");
  const lockAt = shared.indexOf("lockHeadlessToolset(");
  const importAt = shared.indexOf("await import(\"../repl.js\")");
  assert.ok(lockAt >= 0 && importAt > lockAt, "one-way read-only latch must be installed before importing repl");
});

test("README documents the separate read-only WeChat entry, not CLI auto-start", () => {
  const readme = read("README.md");
  assert.match(readme, /npm run wechat/);
  assert.match(readme, /read-only|只读/i);
  assert.match(readme, /not started|no longer starts|不再内联|不会.*内联|只读入口/i);
  assert.match(readme, /ORBLOOP_WECHAT_TUNNEL=0/);
  assert.match(readme, /src\/wechat-bot\.ts/);
  assert.match(readme, /WECHAT_CORP_ID/);
});

test("wechat-bot entry boots the read-only shared runtime and serves /health", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "orbloop-wechat-bot-"));
  const ws = join(root, "work");
  const home = join(root, "data");
  mkdirSync(ws, { recursive: true });
  const port = await new Promise<number>((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
  const child = spawnTsx([join(REPO_ROOT, "src", "wechat-bot.ts")], {
    cwd: ws,
    env: isolatedProcessEnv({
      ORBLOOP_DATA_HOME: home,
      ORBLOOP_WORKSPACE_ROOT: ws,
      ORBLOOP_TEST: "1",
      DEEPSEEK_API_KEY: "sk-test-wechat-entry-not-a-real-key",
      NO_COLOR: "1",
      WECHAT_PORT: String(port),
      ORBLOOP_WECHAT_TUNNEL: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = ""; let stderr = "";
  child.stdout?.on("data", (d) => { stdout += String(d); });
  child.stderr?.on("data", (d) => { stderr += String(d); });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  try {
    let healthy = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.status === 200 && (await r.text()) === "OK") { healthy = true; break; }
      } catch { /* not listening yet */ }
      await sleep(150);
    }
    assert.equal(healthy, true, `wechat-bot did not become healthy (exit=${child.exitCode})\nSTDOUT:\n${stdout.slice(-2000)}\nSTDERR:\n${stderr.slice(-3000)}`);
    assert.match(stdout, /read-only/i);
    assert.match(stdout, /Orbloop WeChat Bot/);
    assert.match(stdout, /Tunnel:\s+disabled/);
  } finally {
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      try { child.kill(); } catch { resolve(); }
    });
    rmSync(root, { recursive: true, force: true });
  }
});
