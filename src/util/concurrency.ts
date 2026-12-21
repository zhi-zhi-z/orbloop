import { reportError } from "./error-report.js";

// Generic bounded-concurrency helper. Extracted from repl.ts so it can be
// imported and tested against the real implementation (not a copy).

/**
 * Run `fn` over `items` with at most `limit` concurrent workers.
 * Each index is claimed exactly once; a per-item rejection never rejects the
 * returned promise (callers handle errors inside `fn`).
 */
export function withConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const n = items.length;
  if (n === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++; // claimed synchronously — no await gap, no double-claim
        try { await fn(items[i], i); } catch  (__ouroborosErr) { reportError("util.concurrency", __ouroborosErr);  /* per-item errors handled inside fn */ }
        done++;
        if (done === n) resolve();
      }
    };
    const workers = Math.min(limit, n);
    for (let w = 0; w < workers; w++) worker();
  });
}
