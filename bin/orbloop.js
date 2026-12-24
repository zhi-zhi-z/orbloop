#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnv } from "./path-env.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");
const args = process.argv.slice(2);

/** The cmd.exe to hand to spawn() as the shell — resolved, not PATH-by-name. */
function shellExe() {
  const spec = process.env.ComSpec || process.env.comspec;
  if (spec && spec.trim()) return spec.trim();
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(sysRoot, "System32", "cmd.exe");
}

const child = spawn("npx", ["tsx", "src/repl.ts", ...args], {
  cwd: projectRoot,
  stdio: "inherit",
  shell: process.platform === "win32" ? shellExe() : true,
  env: buildChildEnv(process.env, { cwd: projectRoot }),
});
child.on("exit", (code) => { process.exit(code ?? 0); });
