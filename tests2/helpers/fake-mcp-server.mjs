// Minimal stdio MCP server for McpClient wiring tests (JSON-RPC 2.0, newline-delimited).
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, terminal: false });
const tools = [
  { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification (initialized / ping)
  switch (msg.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "fake-mcp", version: "1.0.0" }, capabilities: { tools: {} } } });
      break;
    case "tools/list":
      send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
      break;
    case "tools/call":
      if (msg.params?.name === "echo") {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(msg.params.arguments?.text ?? "") }] } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool" } });
      }
      break;
    case "shutdown":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
  }
});
