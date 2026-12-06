// Tiny dependency-free test harness. Run with `npm test` (tsx tests/run.ts).
export type TestFn = () => void | Promise<void>;

const tests: Array<{ name: string; fn: TestFn }> = [];

export function test(name: string, fn: TestFn): void {
  tests.push({ name, fn });
}

export async function run(): Promise<void> {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (e: any) {
      failed++;
      console.error(`  FAIL ${t.name}\n       ${e?.message ?? e}`);
    }
  }
  console.log(failed === 0 ? `\nPASS (${tests.length} tests)` : `\nFAIL (${failed}/${tests.length} failed)`);
  if (failed > 0) process.exitCode = 1;
}
