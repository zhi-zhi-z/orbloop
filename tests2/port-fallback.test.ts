// =============================================================================
// Port fallback unit tests — a second listener survives EADDRINUSE.
// Run: npx tsx tests/port-fallback.test.ts
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { listenFallback, actualPort } from "../src/coordination/listen-fallback.js";

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, () => {
      server.removeListener("error", reject);
      resolve(actualPort(server, 0));
    });
  });
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("listenFallback binds the preferred port when it is free", async () => {
  const server = createServer();
  const bound = await new Promise<number>((resolve) => {
    listenFallback(server, 0, { name: "test-free", onPort: (p) => resolve(p) });
  });
  assert.ok(bound > 0);
  await close(server);
});

test("listenFallback falls back to a fresh port on EADDRINUSE (second instance)", async () => {
  // First instance holds a real port.
  const occupier = createServer();
  const takenPort = await listen(occupier);
  assert.ok(takenPort > 0);

  // Second instance wants the same port → must not crash, must get another.
  const second = createServer();
  const bound = await new Promise<number>((resolve) => {
    listenFallback(second, takenPort, { name: "test-collision", onPort: (p) => resolve(p) });
  });
  assert.notEqual(bound, takenPort, "must move off the contended port");
  assert.ok(bound > 0);

  // Both servers still serve.
  await close(second);
  await close(occupier);
});

test("onPort reports the real port even on the preferred path", async () => {
  const server = createServer();
  const reports: number[] = [];
  const bound = await new Promise<number>((resolve) => {
    listenFallback(server, 0, { name: "test-report", onPort: (p) => { reports.push(p); resolve(p); } });
  });
  assert.deepEqual(reports, [bound]);
  await close(server);
});
