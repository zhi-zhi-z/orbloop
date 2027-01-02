// Minimal stdio MCP server that reports its OWN environment, so a test can see
// what the McpClient actually handed to a real child process.
// (The generic fake-mcp-server.mjs echoes arguments; this one leaks nothing but
// the value it is asked for, which is exactly what the proxy-env test needs.)
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, terminal: false });
const tools = [
  { name: "env", description: "Report the server's HTTPS_PROXY", inputSchema: { type: "object", properties: {} } },
];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification (initialized / ping)
  switch (msg.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "proxy-env-mcp", version: "1.0.0" }, capabilities: { tools: {} } } });
      break;
    case "tools/list":
      send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
      break;
    case "tools/call":
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(process.env.HTTPS_PROXY ?? "") }] } });
      break;
    case "shutdown":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
  }
});
