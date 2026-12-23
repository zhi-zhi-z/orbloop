import type { McpServerConfig } from "../types/mcp.js";
import { sanitizeExternal, EXTERNAL_PROMPT_MAX_CHARS } from "../security/injection-guard.js";
import { serializeMcpResult } from "./output.js";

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
  // Descriptions enter the model's tool schema; keep the small prompt-side cap
  // so a server cannot bloat every request's schema. Results have their own
  // (8KB + paging) budget in mcp/output.ts.
  return sanitizeExternal(String(description ?? ""), `mcp:${serverName}`, undefined, { maxChars: EXTERNAL_PROMPT_MAX_CHARS });
}

/** MCP tool results are arbitrary third-party data: serialize + wrap in the
 *  [UNTRUSTED] boundary (injection signals are warned/stripped per current mode). */
export function formatMcpToolOutput(serverName: string, result: unknown): string {
  return sanitizeExternal(serializeMcpResult(result), `mcp:${serverName}`);
}
