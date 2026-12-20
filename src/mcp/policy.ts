import type { McpServerConfig } from "../types/mcp.js";

/** MCP servers are untrusted by default: their tools require permission unless
 *  the user explicitly marks the server `trusted: true` in config. */
export function mcpToolDangerous(config: Pick<McpServerConfig, "trusted">): boolean {
  return config.trusted !== true;
}

export function mcpServerTrustLabel(config: Pick<McpServerConfig, "trusted">): "trusted" | "approval-required" {
  return config.trusted === true ? "trusted" : "approval-required";
}
