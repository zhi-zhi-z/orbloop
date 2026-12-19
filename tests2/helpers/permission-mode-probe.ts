// Test probe: real bootstrap() → real ConfigLoader/env → permission prepass.
// Runs in a child process with cwd = temporary project, prints mode + tool outcomes.
// Does NOT call seam.setPermissionMode(); the mode must come from config/env.

import { bootstrap } from "../../src/repl.js";

const tools = (process.argv[2] || "ouroboros:write").split(",").filter(Boolean);
const results: string[] = [];

function toolDef(fqn: string): any {
  return { fqn, source: "builtin", defaultVisibility: "all", parameters: [], description: fqn, dangerous: true };
}
function registry(fqns: string[]): any {
  const defs = fqns.map(toolDef);
  return { listAll: () => defs, resolve: (fqn: string) => (fqns.includes(fqn) ? { fqn, dangerous: true } : undefined) };
}
function toolStep(id: string, name: string, args: Record<string, unknown>) {
  return async function* () {
    yield { type: "tool_use_start", id, name, index: 0 };
    yield { type: "tool_use_stop", id, name, parsedArgs: args, rawArgs: "{}" };
  };
}
function answer(text: string) {
  return async function* () { yield { type: "text_delta", delta: text }; };
}

const fakeMemory = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };

try {
  await bootstrap();
  const seam = (globalThis as any).__ouroborosTest;
  if (!seam) throw new Error("test seam missing");

  for (const fqn of tools) {
    const executed: string[] = [];
    let i = 0;
    const steps = [
      toolStep("probe-t1", fqn, fqn === "ouroboros:bash" ? { command: "echo hi" } : { path: "probe.txt", content: "probe" }),
      answer("done"),
    ];
    const provider = { call: () => steps[Math.min(i++, steps.length - 1)]() };

    seam.resetHistory();
    seam.setSessionId(`probe-${fqn.replace(/[^a-z]/g, "-")}`);
    seam.setCtxWin(10_000_000);
    seam.setCompressionEnabled(false);
    seam.setGroupContext(null);
    seam.setPendingWakePeers([]);
    seam.setPendingGroupFinalize(false);
    seam.setInbox(null);
    seam.setBlackboard(null);
    seam.setTodos([]);
    seam.setDeps({
      provider,
      toolRegistry: registry([fqn]),
      toolExecutor: { execute: async (called: string) => { executed.push(called); return { success: true, output: "ok" }; } },
      memoryStorage: fakeMemory,
    });
    await seam.queryLoop("use the tool");
    results.push(`${fqn}=${executed.length > 0 ? "yes" : "no"}`);
  }

  await new Promise<void>((resolve) => process.stdout.write(`PERMISSION_MODE=${seam.permissionMode()}\nRESULT=${results.join(",")}\n`, () => resolve()));
  process.exit(0);
} catch (e: any) {
  process.stderr.write(`PROBE_ERROR=${e?.stack || e?.message || String(e)}\n`);
  process.exit(1);
}
