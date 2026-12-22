// BashSandbox factory with explicit config input (no repl import).
// repl keeps a no-arg wrapper reading runtimeState + selected workspace.
import { BashSandbox } from "../virtualization/bash-sandbox.js";

export function createBashSandboxFor(workspaceRoot: string, dangerousCommands: readonly string[] = []): BashSandbox {
  const extraPatterns = dangerousCommands
    .map((s: string) => {
      try { return { pattern: new RegExp(s, "i"), reason: `config rule: ${s.slice(0, 40)}` }; }
      catch { return null; }
    })
    .filter((x: unknown): x is { pattern: RegExp; reason: string } => x !== null);
  return new BashSandbox(workspaceRoot, extraPatterns);
}
