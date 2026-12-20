// =============================================================================
// Ouroboros WeChat Work (企业微信) Bot — headless entry (no REPL)
// =============================================================================
// Read-only headless assistant: the tool registry is filtered to
// WECHAT_ALLOWED_TOOLS (no bash/write/edit/rm/docker/curl); the loop also
// re-checks the allowlist before every execute. Provider calls carry an
// AbortSignal + explicit timeout; wall/turn/token budgets are enforced.
// For full (write-capable) experience use the CLI or desktop engine instead.
// =============================================================================

import { readFileSync as rfs, existsSync as fexists } from "node:fs";
import { createWechatServer } from "./wechat/server.js";
import { loadConfig } from "./config/loader.js";
import { createProviders, resolveModel } from "./llm/factory.js";
import { ToolRegistry } from "./tools/registry.js";
import { ToolExecutor } from "./tools/executor.js";
import { EventBus } from "./bus/event-bus.js";
import { initSession } from "./session/lifecycle.js";
import { detectCapabilities } from "./terminal/detector.js";
import { MemoryStorage } from "./memory/storage.js";
import { MemoryExtractor } from "./memory/extractor.js";
import { SkillInstaller } from "./cli/skill-installer.js";
import { builtinTools } from "./tools/builtin-tools.js";
import { filterWechatTools } from "./wechat/headless-policy.js";
import { createWechatLoop } from "./wechat/headless-loop.js";

// ---- Load .env ----
if (fexists(".env")) { const c = rfs(".env", "utf-8"); for (const l of c.split("\n")) { const m = l.match(/^\s*(\w+)\s*=\s*(.+)/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim(); } }

const PORT = parseInt(process.env["WECHAT_PORT"] || "9878");

// ---- Init Engine ----
const config = loadConfig();
if (!process.env["DEEPSEEK_API_KEY"]) { console.error("DEEPSEEK_API_KEY not set"); process.exit(1); }
const provs = createProviders(config); const ds = provs.get("deepseek")!;
const provider = ds; const coordModel = resolveModel(config, "builtin:coordinator", "Coordinator");
const caps = detectCapabilities(); const sess = initSession(config, caps, process.cwd());
const sessionId = sess.meta.sessionId; const bus = new EventBus(sessionId);
const memoryStorage = new MemoryStorage(process.cwd(), sessionId); const memoryExtractor = new MemoryExtractor(memoryStorage, sessionId);
const skillInstaller = new SkillInstaller();
// Read-only allowlist: never register bash/write/edit/rm/mkdir/docker/db/curl/github in this entry.
const toolRegistry = new ToolRegistry();
toolRegistry.registerAll(filterWechatTools(builtinTools));
const toolExecutor = new ToolExecutor(toolRegistry, bus, sessionId);

const patchT = (fqn: string, fn: any) => { const t = toolRegistry.resolve(fqn); if (t) (t as any).execute = fn; };
patchT("ouroboros:load_skill", async (a: any) => { const n = a.skill_name as string; const c = skillInstaller?.loadFullContent(n); return c ? { success: true, output: c.slice(0, 12000) } : { success: false, output: "", error: `Not installed: ${n}` }; });
patchT("ouroboros:memory", async (a: any) => { const op = a.operation as string || "search"; const r: string[] = []; if (op === "search" || op === "recall") { const m = memoryStorage?.query((a.query as string) || "", 5) || []; r.push(...m.map((x: any) => `[${x.confidence.replace(/_/g, " ")}] ${x.fact}`)); } if (op === "list") { const c = memoryStorage?.counts(); r.push(`Working: ${c?.working || 0}, Long-term: ${c?.longterm || 0}`); } return { success: true, output: r.length > 0 ? r.join("\n") : "No memories." }; });

// ---- Read-only headless loop (shared policy: allowlist + signal/timeouts/budgets) ----
const queryLoop = createWechatLoop({
  provider, toolRegistry, toolExecutor, memoryExtractor, sessionId,
  temperature: coordModel.temperature, maxOutputTokens: coordModel.maxTokens,
  thinking: coordModel.thinking ?? "auto",
});

// ---- Start ----
createWechatServer({
  enqueueQuery: async (input: string, _msgType: string) => {
    const text = await queryLoop(input);
    return { text, files: [] };
  },
}, PORT);

console.log(`🤖 Ouroboros WeChat Bot (headless, read-only) :${PORT}`);
console.log(`   Health:   http://localhost:${PORT}/health\n`);
