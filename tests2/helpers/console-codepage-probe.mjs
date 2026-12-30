// Probe for tests2/bin-codepage.test.ts — runs under plain `node` (no tsx) so it
// behaves exactly like the real launcher's child.
//
// 1. put the console on the legacy 936 (GBK) code page,
// 2. report what a CHILD process sees (`chcp` reads the console code page),
// 3. apply the launcher's switch,
// 4. report again.
//
// On a localized Windows the `chcp` reply itself is Chinese: at 936 those bytes
// are GBK (mojibake when decoded as UTF-8), after 65001 they are UTF-8. That is
// the readability evidence; on an English install the reply is ASCII, so the
// test only checks the code-page number there.
//
// This file is a SCRIPT and runs its probe at load time, so nothing imports it —
// the wrapper helpers the test needs live in console-codepage-wrapper.mjs.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setConsoleUtf8 } from "../../bin/launch.js";

const chcp = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "chcp.com");
// No windowsHide: chcp must share THIS tree's console, otherwise it changes the
// code page of a private hidden console and nothing observable moves.
const childSees = () =>
  execFileSync(chcp, [], { stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");

execFileSync(chcp, ["936"], { stdio: "ignore" });
const before = childSees();

const result = setConsoleUtf8();
const after = childSees();

process.stdout.write(JSON.stringify({ before, after, applied: result.applied, ok: result.ok }));
