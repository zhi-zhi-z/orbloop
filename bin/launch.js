// Pure launch specification for the `orbloop` bin shim.
// Keeping this separate makes argument pass-through testable without spawning.
import { join } from "node:path";

/** Local tsx CLI shipped with the package; avoid npx/cmd.exe argument mangling. */
export function tsxCliPath(projectRoot) {
  return join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
}

export function buildTsxLaunch(input) {
  return {
    command: input.execPath ?? process.execPath,
    args: [tsxCliPath(input.projectRoot), "src/repl.ts", ...(input.args ?? [])],
  };
}
