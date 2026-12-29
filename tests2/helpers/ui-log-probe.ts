// =============================================================================
// Child of tests2/ui-log.test.ts — drives the real tee from a real process.
//
// The tee patches process.stdout/stderr, so it must not run inside the test
// runner's own process: each case spawns this probe, which lets the assertions
// look at (a) the terminal output the probe produced and (b) the file the tee
// wrote. The probe deliberately never calls flushUiLog() — reaching the file
// proves the exit-time flush (no half-written tail) works.
//
// argv: <sessionId> <mode>
//   plain      every stream is recorded
//   no-stdout  engine mode: stdout is protocol, so only stderr is recorded
//   no-session no session id is ever known → nothing may be created
//   big        > MAX_BYTES of output → the capped-window path
// =============================================================================

import { installUiLog, setUiLogSession } from "../../src/observability/ui-log.js";

const [sessionId = "probe", mode = "plain"] = process.argv.slice(2);

const installed = installUiLog({ stdout: mode !== "no-stdout" });
// Deliberately before the session id exists, like the banner and first screen.
process.stdout.write("BEFORE-SESSION \x1b[31mred\x1b[0m no-newline");
process.stderr.write("ERR line\n");
if (installed && mode !== "no-session") setUiLogSession(sessionId);
process.stdout.write("\nAFTER-SESSION\n");
if (mode === "big") {
  for (let i = 0; i < 400; i++) {
    process.stdout.write(`chunk-${String(i).padStart(4, "0")}-${"x".repeat(1000)}\n`);
  }
}
process.stdout.write(`installed=${installed}\n`);
