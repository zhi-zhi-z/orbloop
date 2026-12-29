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
//   plain       every stream is recorded
//   no-stdout   engine mode: stdout is protocol, so only stderr is recorded
//   no-session  no session id is ever known → nothing may be created
//   big         > MAX_BYTES of output → the capped-window path
//   redact      credentials and a home path, some split across two writes
//   redact-big  same volume as `big`, every line carrying both → the cap still
//               holds after redaction
// =============================================================================

import { homedir } from "node:os";

import { installUiLog, setUiLogSession } from "../../src/observability/ui-log.js";

/** The key body the log must never contain (see ui-log.test.ts). */
const PROBE_KEY = "A1b2C3d4E5f6G7h8I9j0";
/** A user name that only ever appears as the real home directory. */
const HOME = homedir();
const HOME_FILE = `${HOME}\\项目\\报告.html`;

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
if (mode === "redact" || mode === "redact-big") {
  // The marker in one write, the key in the next: neither piece may be written.
  process.stdout.write("KEY sk-");
  process.stdout.write(`${PROBE_KEY}\n`);
  // A home path split inside a multi-byte character (项 is three bytes): the log
  // has to survive the byte split and still recognise the path.
  const path = Buffer.from(`PATH ${HOME_FILE}\n`, "utf8");
  const cut = Buffer.byteLength(`PATH ${HOME}\\`, "utf8") + 1;
  process.stdout.write(path.subarray(0, cut));
  process.stdout.write(path.subarray(cut));
  process.stdout.write(`AUTH Authorization: Bearer ${"b".repeat(32)}\n`);
  process.stdout.write("URL https://user:tok3n@example.com/x\n");
  if (mode === "redact-big") {
    for (let i = 0; i < 400; i++) {
      process.stdout.write(`chunk-${String(i).padStart(4, "0")}-sk-${"A".repeat(24)} ${HOME_FILE} ${"x".repeat(900)}\n`);
    }
  }
}
process.stdout.write(`installed=${installed}\n`);
