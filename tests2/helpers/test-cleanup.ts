// Windows-safe cleanup helpers for tests that spawn child processes.
//
// Two real flakes observed on main (2026-12-26):
//  1. `child.kill()` only terminated the tsx CLI wrapper; the actual node child
//     kept a handle on the temp workspace, so immediate `rmSync(root)` threw
//     EPERM and failed an otherwise passing test.
//  2. Cleanup ran before the child had fully exited (no awaited 'exit').
//
// `spawnTsx` now launches node+tsx loader directly (no wrapper). These helpers
// still wait for exit and let Windows release handles before retrying removal;
// a leftover directory is reported but does not turn a pass into a flaky fail.
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";

export async function waitForChildExit(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    child.once("exit", done);
    timer = setTimeout(done, timeoutMs);
  });
}

/** Ask a child to stop, wait for exit, then fall back to SIGKILL. */
export async function stopChild(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  try { child.stdin?.end(); } catch { /* already closed */ }
  try { child.kill(); } catch { /* already gone */ }
  await waitForChildExit(child, timeoutMs);
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    await waitForChildExit(child, 2_000);
  }
}

/** Recursive removal with Windows EPERM/EBUSY retries; never masks a pass. */
export function cleanupTempDir(dir: string, label = "test"): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  } catch (err) {
    console.warn(`[test-cleanup] ${label}: could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
