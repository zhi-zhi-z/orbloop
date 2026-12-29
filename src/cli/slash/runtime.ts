// /status, /switch, /diff, /sandbox, /metrics, /debug — local runtime/observability commands.
import { dataPath } from "../../data-home.js";
import { GitIntegration } from "../../project/git.js";
import { DebugServer } from "../../observability/debug-server.js";
import { getWorkspaceRoot } from "../../security/paths.js";
import { startConfigServer, openBrowser } from "../../web/config-server.js";
import { canonicalPath } from "../../../bin/workspace-choice.js";
import { VERSION } from "../../version.js";
import { firstScreenGlyphs, glyphTier, providerLabel } from "../../runtime/startup-guidance.js";
import type { SlashContext } from "./context.js";

export async function handleRuntime(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/status") {
    // Everything the first screen deliberately leaves out — the whole workspace
    // path (the banner shows a middle-shortened one) and the permission mode
    // (the banner never shows it) — plus the counts the old banner lines used
    // to print.
    const g = firstScreenGlyphs(glyphTier());
    const light = ` ${g.sep} `;
    const provider = providerLabel(state.services.provider?.name ?? "");
    const tools = state.services.toolRegistry?.listAll().length ?? 0;
    const skills = state.services.skillInstaller?.listInstalled().length ?? 0;
    const files = state.services.projectIndex?.fileCount ?? 0;
    ln(`  ${A.w}${A.B}Status${A.R}`);
    ln(`  ${A.D}工作区：${canonicalPath(getWorkspaceRoot())}${A.R}`);
    ln(`  ${A.D}模型：${provider}${light}${state.model || "unknown"}${light}Worker${light}${state.workerModel || state.model || "unknown"}${A.R}`);
    ln(`  ${A.D}权限：${state.permissionMode}${A.R}`);
    ln(`  ${A.D}工具：${tools} built-in${light}Skills ${skills} installed${light}Project ${files} files${A.R}`);
    ln(`  ${A.D}会话：${state.sessionId}${light}实例 ${state.instanceName}${light}v${VERSION}${state.updateNotice ? `${light}${state.updateNotice} 可用` : ""}${A.R}`);
    return true;
  }
  if (parsed.command === "/switch") {
    try {
      const { port, url } = await startConfigServer();
      ln(`  ${A.g}✓ Config server :${port}${A.R}`);
      ln(`  ${A.D}Opening ${url} in browser...${A.R}`);
      await new Promise((r) => setTimeout(r, 500));
      openBrowser(url);
      ln(`  ${A.D}Close this page when done. Server auto-closes after 30 min idle; edit .env manually and restart to change keys.${A.R}`);
    } catch (e: any) { ln(`  ${A.r}✕ Failed: ${e.message}${A.R}`); }
    return true;
  }
  if (parsed.command === "/diff") {
    if (!state.services.git) state.services.git = new GitIntegration(process.cwd());
    ln(`  ${state.services.git.getDiff(40)}`);
    return true;
  }
  if (parsed.command === "/sandbox") {
    ln(`  ${A.w}Bash Sandbox${A.R}`);
    ln(`  ${A.D}Status: active — classifying all bash commands (dangerous → blocked)${A.R}`);
    ln(`  ${A.D}Rules: ${state.services.bashSandbox?.dangerousRuleCount() ?? 0} dangerous patterns (incl. config permissions.dangerousCommands)${A.R}`);
    ln(`  ${A.D}Workspace: ${getWorkspaceRoot()}${A.R}`);
    ln(`  ${A.D}Write guard: outside-workspace writes require permission; system paths always blocked${A.R}`);
    return true;
  }
  if (parsed.command === "/metrics") {
    const m = ctx.telemetry.getMetrics();
    ln(`  ${A.w}Telemetry${A.R} ${A.D}(uptime ${Math.round(m.uptimeMs / 1000)}s)${A.R}`);
    ln(`  ${A.D}LLM calls: ${m.llm.calls} | tokens: ${m.tokens.total} (prompt ${m.tokens.prompt} / completion ${m.tokens.completion}) | cache hit ${(m.tokens.cacheHitRate * 100).toFixed(1)}% (${m.tokens.cacheHit}/${m.tokens.cacheHit + m.tokens.cacheMiss})${A.R}`);
    ln(`  ${A.D}LLM latency p50 ${m.llm.p50LatencyMs}ms / p95 ${m.llm.p95LatencyMs}ms | tools: ${m.tools.calls} calls, ${(m.tools.successRate * 100).toFixed(1)}% ok, ${m.tools.failures} failed, p50 ${m.tools.p50LatencyMs}ms${A.R}`);
    ln(`  ${A.D}Compression triggers: ${m.compression.triggers} (${m.compression.layers} layers) | errors: ${m.errors.count} | heap ${m.memory.heapUsedMB}MB | audit ${m.audit.buffered}/${m.audit.capacity}${A.R}`);
    return true;
  }
  if (parsed.command === "/debug") {
    if (!state.services.debugServer) {
      try {
        state.services.debugServer = new DebugServer({
          agentRegistry: state.services.agentRegistry,
          bus: state.services.bus,
          tasks: state.services.taskRegistry,
          hookRegistry: state.services.hookRegistry,
          telemetry: ctx.telemetry,
          audit: { getRecent: (n?: number) => ctx.telemetry.getAudit(n ?? 50) },
          sessionId: state.sessionId,
          instanceName: state.instanceName,
          device: state.services.blackboard?.me()?.device,
          instancesDir: dataPath("instances"),
        }, 9877);
        state.services.debugServer.start((p) => {
          ln(`  ${A.g}✓ Debug server started${A.R}`);
          ln(`  ${A.D}Dashboard: http://localhost:${p}/?token=${state.services.debugServer!.getAuthToken()}${A.R}`);
          ln(`  ${A.D}API (Authorization: Bearer <token>): /api/agents · /api/tasks · /api/metrics · /api/audit · /api/hooks${A.R}`);
        });
      } catch (e: any) { ln(`  ${A.r}✕ Failed to start: ${e.message}${A.R}`); }
    } else {
      ln(`  ${A.D}Debug server already running: http://localhost:${state.services.debugServer.getPort()}/?token=${state.services.debugServer.getAuthToken()}${A.R}`);
    }
    return true;
  }
  return false;
}
