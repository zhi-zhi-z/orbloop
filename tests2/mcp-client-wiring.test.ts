// MCP stdio wiring test: real child process, initialize/tools/list/tools/call/shutdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { McpClient } from "../src/mcp/client.js";

const SERVER = fileURLToPath(new URL("./helpers/fake-mcp-server.mjs", import.meta.url));
const cfg = (): any => ({ name: "fake-mcp", command: process.execPath, args: [SERVER], timeoutMs: 10_000 });

test("McpClient connects over stdio, exposes tools, calls tools, surfaces errors and disconnects", async () => {
  const client = new McpClient(cfg());
  try {
    const info = await client.connect();
    assert.ok(info, "initialize result returned");
    assert.equal(client.connectionState, "connected");
    assert.equal(client.tools.length, 1);
    assert.equal(client.tools[0].name, "echo");
    const res = await client.callTool({ name: "echo", arguments: { text: "hello mcp" } } as any);
    assert.equal((res as any).content[0].text, "hello mcp");
    await assert.rejects(() => client.callTool({ name: "nope", arguments: {} } as any), /MCP error: unknown tool/);
  } finally {
    await client.disconnect();
  }
  assert.equal(client.connectionState, "disconnected");
});

test("McpClient.callTool auto-connects a fresh client and tolerates a second disconnect", async () => {
  const client = new McpClient(cfg());
  try {
    const res = await client.callTool({ name: "echo", arguments: { text: "auto" } } as any);
    assert.equal((res as any).content[0].text, "auto");
    assert.equal(client.connectionState, "connected");
  } finally {
    await client.disconnect();
    await client.disconnect();
  }
  assert.equal(client.connectionState, "disconnected");
});
