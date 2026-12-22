import type { McpServerConfig } from "../types/mcp.js";
import { sanitizeExternal } from "../security/injection-guard.js";

/** MCP servers are untrusted by default: their tools require permission unless
 *  the user explicitly marks the server `trusted: true` in config. */
export function mcpToolDangerous(config: Pick<McpServerConfig, "trusted">): boolean {
  return config.trusted !== true;
}

export function mcpServerTrustLabel(config: Pick<McpServerConfig, "trusted">): "trusted" | "approval-required" {
  return config.trusted === true ? "trusted" : "approval-required";
}

/** MCP tool descriptions are server-controlled text and enter the model's tool
 *  schema — treat them as untrusted external content, not instructions. */
export function sanitizeMcpDescription(serverName: string, description: string): string {
  return sanitizeExternal(String(description ?? ""), `mcp:${serverName}`);
}

/** MCP tool results are arbitrary third-party data: serialize + wrap in the
 *  [UNTRUSTED] boundary (injection signals are warned/stripped per current mode). */
export function formatMcpToolOutput(serverName: string, result: unknown): string {
  let text: string;
  try { text = JSON.stringify(result ?? null) as string; } catch { text = String(result); }
  return sanitizeExternal(text, `mcp:${serverName}`);
}
