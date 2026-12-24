// =============================================================================
// Child-process PATH construction — SHARED by the `orbloop` bin shim
// (bin/orbloop.js) and the agent's shell-using tools (src/tools/shell-harness.ts
// imports readAnyPath/normDir from here; bin/path-env.d.ts supplies its types).
//
// Plain ESM JavaScript on purpose: the bin shim runs under bare `node` before
// tsx is resolvable, so this module must not need a TypeScript loader. The tool
// layer runs under tsx and types it through the sibling .d.ts.
//
// Windows environment blocks spell the variable `Path`, not `PATH`. Spreading
// `process.env` into a plain object keeps that casing, so `env.PATH` reads
// `undefined` even though `process.env.PATH` works — `process.env` is
// case-insensitive, the spread result is not. A rebuilt PATH that reads only
// `env.PATH` therefore loses every inherited entry (e.g. `D:\Tools\nodejs`)
// and the child can no longer resolve `npx`/`node`.
//
// Keep the casing rule in ONE place: read via readAnyPath, then `delete` the
// `Path` spelling and write a single `PATH` key.
//
// Kept pure and platform-parameterised so the behaviour is unit-testable on any
// OS (see tests2/bin-path-env.test.ts, tests2/shell-harness-path.test.ts).
// =============================================================================
import { join } from "node:path";

/** Lowercase + strip quotes/trailing slashes — for case-insensitive PATH dedup. */
export function normDir(p) {
  return p.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * PATH value of an env object regardless of the key's casing.
 * `Path` wins when both spellings are present (the Windows canonical spelling).
 */
export function readAnyPath(env) {
  const raw = env?.Path ?? env?.PATH ?? "";
  return typeof raw === "string" ? raw : "";
}

/**
 * Known-good env: `baseEnv` with System32 + Windows (so cmd.exe / chcp /
 * taskkill resolve even under a stripped PATH) plus `<cwd>/node_modules/.bin`
 * (npx/tsx fallback) at the FRONT of PATH. Deduped case-insensitively, never
 * dropping existing entries. Non-Windows: returned unchanged.
 *
 * The result carries exactly one `PATH` key: `Path` is deleted first so the
 * rebuilt value cannot be shadowed by the original spelling.
 */
export function buildChildEnv(
  baseEnv,
  { platform = process.platform, cwd = process.cwd(), sysRoot } = {},
) {
  const env = { ...baseEnv };
  if (platform !== "win32") return env;
  const root = sysRoot || env.SystemRoot || env.WINDIR || "C:\\Windows";
  const existing = readAnyPath(env).split(";").filter((p) => p.trim() !== "");
  const have = new Set(existing.map(normDir));
  const toPrepend = [];
  const maybeAdd = (d) => {
    if (!d) return;
    if (have.has(normDir(d))) return;
    have.add(normDir(d));
    toPrepend.push(d);
  };
  maybeAdd(join(root, "System32"));
  maybeAdd(root);
  maybeAdd(join(cwd, "node_modules", ".bin"));
  delete env.Path;
  env.PATH = [...toPrepend, ...existing].join(";");
  return env;
}
