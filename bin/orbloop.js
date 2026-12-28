#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTsxLaunch, buildSpawnOptions, setConsoleUtf8 } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");
const spec = buildTsxLaunch({ projectRoot, args: process.argv.slice(2) });

if (!existsSync(spec.args[0])) {
  console.error("OrbLoop dependencies are missing (tsx not installed). Run `npm install` in the project root and retry.");
  process.exit(1);
}

// Windows: make the console UTF-8 (65001) BEFORE the child starts, so Chinese
// prompts are not mojibake on a legacy 936/437 code page. Best effort: a failed
// or unavailable console must not stop the launch (argv/cwd/exit code unchanged).
setConsoleUtf8();

// Spawn node + the local tsx CLI directly: no npx, no shell:true, no cmd.exe
// quoting, so arguments with spaces, %, &, | or quotes are passed verbatim and
// the deprecated shell-with-args form (DEP0190) is gone. buildSpawnOptions pins
// the child cwd to the caller's directory (workspace invariant) — see launch.js.
const spawnOptions = buildSpawnOptions({ projectRoot, baseEnv: process.env });
const child = spawn(spec.command, spec.args, spawnOptions);

child.on("error", (err) => {
  console.error(`Failed to start OrbLoop: ${err?.message ?? err}`);
  process.exit(1);
});
child.on("exit", (code) => { process.exit(code ?? 0); });
