#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnv } from "./path-env.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");
const args = process.argv.slice(2);
const childArgs = ["tsx", "src/repl.ts", ...args];

/** The cmd.exe to hand to spawn() — resolved, not PATH-by-name. */
function cmdExe() {
  const spec = process.env.ComSpec || process.env.comspec;
  if (spec && spec.trim()) return spec.trim();
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(sysRoot, "System32", "cmd.exe");
}

/**
 * Quote one argument for the cmd.exe command line built below. Plain tokens
 * pass through untouched; anything with spaces or cmd metacharacters gets
 * double quotes plus the MSVCRT backslash escaping the child (node, behind
 * npx.cmd) expects: `\` before a `"` doubles, trailing `\` doubles.
 */
function quoteArg(arg) {
  const s = String(arg);
  if (s !== "" && !/[\s"&|<>^()%!,;=]/.test(s)) return s;
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

const spawnOpts = {
  cwd: projectRoot,
  stdio: "inherit",
  env: buildChildEnv(process.env, { cwd: projectRoot }),
};

// Windows: `npx` is a .cmd shim, so it needs cmd.exe — but invoke cmd.exe
// ourselves (`/d /s /c "<line>"`) rather than letting spawn() add a shell layer:
// `shell: true` with an args array is deprecated (DEP0190) because Node
// concatenates those args unescaped. Here quoteArg() builds the line, so it is
// handed to cmd.exe as a single verbatim argument; windowsVerbatimArguments
// keeps Node from quoting it a second time and mangling the inner quotes.
const child = process.platform === "win32"
  ? spawn(cmdExe(), ["/d", "/s", "/c", `"${["npx", ...childArgs].map(quoteArg).join(" ")}"`], {
      ...spawnOpts,
      windowsVerbatimArguments: true,
    })
  : spawn("npx", childArgs, { ...spawnOpts, shell: false });

child.on("exit", (code) => { process.exit(code ?? 0); });
