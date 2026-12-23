// Launch Electron for the desktop MVP with GUI mode guaranteed: the host
// environment (some IDEs/DSH builds) may set ELECTRON_RUN_AS_NODE=1, which would
// otherwise make electron.exe behave as plain Node and never open a window.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const isWin = process.platform === "win32";
const exe = join(ROOT, "node_modules", "electron", "dist", isWin ? "electron.exe" : "electron");
if (!existsSync(exe)) {
  process.stderr.write("Electron binary is not installed.\nRun `npm install` (downloads Electron) or use `npm run desktop` (local web mode).\n");
  process.exit(1);
}
try { statSync(exe); } catch { /* let spawn report it */ }
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const args = [join(ROOT, "desktop", "electron-main.cjs"), ...process.argv.slice(2)];
const child = spawn(exe, args, { cwd: process.cwd(), env, stdio: "inherit" });
child.on("error", (err) => { process.stderr.write(`Failed to launch Electron: ${err.message}\n`); process.exit(1); });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
