// =============================================================================
// The injected <environment_context> block must never become a comfortable lie.
//
// For a matrix of (path, permission mode, config) inputs this test reads the
// verdict out of the RENDERED block (not from a private policy helper) and runs
// the real guardRead/guardWrite from src/tools/builtin-tools.ts on the same
// path. Any disagreement fails.
//
// Run: npx tsx --test tests2/environment-context.test.ts
// =============================================================================

process.env.ORBLOOP_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  buildEnvironmentContext,
  ENVIRONMENT_CONTEXT_OPEN,
} from "../src/runtime/environment-context.js";
import {
  canonicalPath,
  deleteVerdict,
  setSelectedWorkspace,
  setSecurityPathsConfig,
  _resetSecurityPathsConfigForTest,
} from "../src/security/paths.js";
import { guardRead, guardWrite } from "../src/tools/builtin-tools.js";
import { permissionModeAutoAllow } from "../src/security/permission-mode.js";
import { READ_ONLY_TOOL_FQNS } from "../src/security/headless-policy.js";
import { cleanupTempDir } from "./helpers/test-cleanup.js";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";

const HOME = mkdtempSync(join(tmpdir(), "ouro-env-ctx-"));
process.env.ORBLOOP_DATA_HOME = HOME;

const WS = join(HOME, "workspace");
const EXTRA = join(HOME, "extra-root");
const OUTSIDE = join(HOME, "outside-root", "note.txt");

// ---- block parsing (the injected text is the source of truth) ----------------

function field(text: string, key: string): string {
  const m = new RegExp(`^${key}: (.*)$`, "m").exec(text);
  assert.ok(m, `environment block is missing "${key}"\n${text}`);
  return m[1].trim();
}

/** Strip a trailing parenthetical comment, then split a comma list. */
function listValue(raw: string): string[] {
  const bare = raw.replace(/\s+\([^)]*\)\s*$/, "").trim();
  if (!bare || bare.startsWith("none")) return [];
  return bare.split(",").map((s) => s.trim()).filter(Boolean);
}

function pathKey(p: string): string {
  return canonicalPath(p).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

function insideRoot(p: string, root: string): boolean {
  const t = pathKey(p);
  const r = pathKey(root);
  return t === r || t.startsWith(r + "/");
}

interface ParsedBlock {
  raw: string;
  permissionMode: string;
  readRoots: string[];
  extraRoots: string[];
  writeRoots: string[];
  scratchRoots: string[];
  readOnly: boolean;
  readOnlyTools: string[];
  secretReads: boolean;
  protectedWrite: string[];
  protectedDelete: string[];
  deleteNeedsConfirmation: string[];
  outsideRead: string;
  outsideWrite: string;
  systemBlocked: boolean;
}

function parseBlock(text: string): ParsedBlock {
  return {
    raw: text,
    permissionMode: field(text, "permission_mode"),
    readRoots: listValue(field(text, "read_root")),
    extraRoots: listValue(field(text, "extra_roots")),
    writeRoots: listValue(field(text, "write_root")),
    scratchRoots: listValue(field(text, "scratch")),
    readOnly: field(text, "read_only_session").startsWith("yes"),
    readOnlyTools: text.includes("\nread_only_toolset: ") ? listValue(field(text, "read_only_toolset")) : [],
    secretReads: field(text, "secret_like_reads").startsWith("allowed"),
    protectedWrite: listValue(field(text, "protected_on_write")),
    protectedDelete: listValue(field(text, "protected_on_delete")),
    deleteNeedsConfirmation: listValue(field(text, "delete_needs_confirmation")),
    outsideRead: field(text, "outside_read"),
    outsideWrite: field(text, "outside_write"),
    systemBlocked: field(text, "system_paths_on_write") === "blocked",
  };
}

type Verdict = "allowed" | "denied" | "approval";

/** Verdict for a path, derived only from the rendered block. */
function blockVerdict(b: ParsedBlock, p: string, kind: "read" | "write", opts: { secret?: boolean; system?: boolean } = {}): Verdict {
  if (kind === "read") {
    if (opts.secret && !b.secretReads) return "denied";
    if (b.readRoots.some((r) => insideRoot(p, r))) return "allowed";
    if (b.extraRoots.some((r) => insideRoot(p, r))) return "allowed";
    return b.outsideRead.startsWith("allowed") ? "allowed" : "denied";
  }
  if (opts.system) return b.systemBlocked ? "denied" : "allowed";
  // Scratch is exempt from the protected-write rule (same order as the guard:
  // protectedWriteReason returns null for scratch paths).
  if (b.scratchRoots.some((r) => insideRoot(p, r))) return "allowed";
  for (const root of [...b.readRoots, ...b.writeRoots]) {
    if (pathKey(p) === pathKey(root)) return "denied"; // workspace root itself
    if (!insideRoot(p, root)) continue;
    const rel = pathKey(p).slice(pathKey(root).length + 1);
    for (const seg of rel.split("/")) {
      for (const prot of b.protectedWrite) {
        if (prot.endsWith(".*") ? seg.startsWith(prot.slice(0, -1)) : seg === prot) return "denied";
      }
    }
  }
  if (b.writeRoots.some((r) => insideRoot(p, r))) return "allowed";
  if (b.extraRoots.some((r) => insideRoot(p, r))) return "allowed";
  return b.outsideWrite.startsWith("denied") ? "denied" : "approval";
}

// ---- real guards -------------------------------------------------------------

const denyHooks = { onWriteOutsideWorkspace: async () => false, onReadOutsideWorkspace: async () => false };
const allowWriteHook = { onWriteOutsideWorkspace: async () => true };

async function assertReadMatches(b: ParsedBlock, p: string, opts: { secret?: boolean } = {}): Promise<void> {
  const verdict = blockVerdict(b, p, "read", opts);
  const gate = await guardRead(p);
  const gateWithHook = await guardRead(p, { onReadOutsideWorkspace: async () => true });
  if (verdict === "allowed") {
    assert.equal(gate, null, `block says READ allowed but guardRead denied: ${p}\n${gate}`);
    return;
  }
  assert.notEqual(gate, null, `block says READ ${verdict} but guardRead allowed: ${p}`);
  if (opts.secret) {
    // Secret classification is checked before any approval hook — the block
    // says the opt-in is the only way in.
    assert.notEqual(gateWithHook, null, `block says secret READ ${verdict} but a permissive hook opened it: ${p}`);
  } else {
    // The block's own wording: denied UNLESS the caller passes a read-approval hook.
    assert.equal(gateWithHook, null, `block says READ ${verdict} unless a hook is passed, but a hook did not open it: ${p}`);
  }
}

async function assertWriteMatches(b: ParsedBlock, p: string, opts: { system?: boolean } = {}): Promise<void> {
  if (b.readOnly) return; // write tools are not callable in a read-only session
  const verdict = blockVerdict(b, p, "write", opts);
  const gate = await guardWrite(p);
  const gateDenyHook = await guardWrite(p, denyHooks);
  const gateAllowHook = await guardWrite(p, allowWriteHook);
  if (verdict === "allowed") {
    assert.equal(gate, null, `block says WRITE allowed but guardWrite denied: ${p}\n${gate}`);
    return;
  }
  if (verdict === "denied") {
    assert.notEqual(gate, null, `block says WRITE denied but guardWrite allowed: ${p}`);
    assert.notEqual(gateDenyHook, null, `block says WRITE denied but denied-hook path allowed: ${p}`);
    assert.notEqual(gateAllowHook, null, `block says WRITE denied but an approval hook opened it: ${p}`);
    return;
  }
  assert.notEqual(gate, null, `block says WRITE needs approval but guardWrite allowed without a hook: ${p}`);
  assert.equal(gateAllowHook, null, `block says WRITE needs approval but an approving hook did not allow it: ${p}`);
}

function systemWritePath(): string {
  return process.platform === "win32"
    ? join(process.env["SystemRoot"] || "C:\\Windows", "System32", "drivers", "etc", "hosts")
    : "/etc/hosts";
}

// ---- tests -------------------------------------------------------------------

test("block is generated from guard facts and states the permission mode", () => {
  setSecurityPathsConfig({ workspaceRoot: WS });
  setSelectedWorkspace(WS);
  try {
    for (const mode of ["ask", "accept-edits", "bypass"] as const) {
      const { text, hash, facts } = buildEnvironmentContext(mode);
      const b = parseBlock(text);
      assert.ok(text.startsWith(ENVIRONMENT_CONTEXT_OPEN));
      assert.ok(text.endsWith("</environment_context>"));
      assert.equal(b.permissionMode, mode);
      assert.equal(b.readRoots.some((r) => insideRoot(WS, r)), true, "read root comes from getWorkspaceRoot()");
      assert.equal(b.writeRoots.some((r) => insideRoot(WS, r)), true, "write root comes from getSelectedWorkspace()");
      assert.equal(b.scratchRoots.some((r) => insideRoot(join(WS, ".orbloop", "workspace"), r)), true);
      assert.equal(b.secretReads, false, "secret reads default to denied");
      assert.ok(b.protectedWrite.includes(".git"));
      assert.ok(b.protectedWrite.includes(".orbloop"));
      assert.ok(b.protectedWrite.includes(".claude"));
      assert.ok(b.protectedWrite.includes(".env"));
      assert.ok(b.protectedWrite.includes(".env.*"));
      assert.ok(b.protectedDelete.includes("node_modules"));
      assert.ok(b.deleteNeedsConfirmation.includes("node_modules"), "node_modules 是「要单独确认」那一档，不是静默放行");
      assert.equal(b.deleteNeedsConfirmation.includes("workspace root"), false, "工作区根是硬拒，不在可确认那一档");
      assert.ok(b.protectedDelete.some((r) => r.includes(".ssh")), "ssh delete root comes from the delete guard");
      assert.equal(facts.outsideWriteAutoApproved, permissionModeAutoAllow(mode, "orbloop:write") === true);
      assert.equal(b.outsideWrite.includes(`auto-approved by permission mode: ${facts.outsideWriteAutoApproved ? "yes" : "no"}`), true);
      assert.match(hash, /^[0-9a-f]{16}$/);
      assert.equal(buildEnvironmentContext(mode).hash, hash, "same facts → same hash");
    }
    assert.notEqual(buildEnvironmentContext("ask").hash, buildEnvironmentContext("bypass").hash, "mode change changes the hash");
  } finally {
    _resetSecurityPathsConfigForTest();
  }
});

test("path / python / network facts are explicit; the global profile drops China mirror hints", () => {
  const previous = process.env["ORBLOOP_NETWORK_PROFILE"];
  try {
    delete process.env["ORBLOOP_NETWORK_PROFILE"];
    const cn = buildEnvironmentContext("ask").text;
    assert.equal(field(cn, "path_style"), process.platform === "win32" ? "windows" : "posix");
    assert.equal(field(cn, "python_command"), process.platform === "win32" ? "python" : "python3");
    assert.equal(field(cn, "network_profile"), "cn");
    assert.match(cn, /^network_hints: .*npmmirror/m);
    assert.equal(cn.includes("ghproxy"), false, "no hard-coded third-party proxy in the prompt facts");

    process.env["ORBLOOP_NETWORK_PROFILE"] = "global";
    const global = buildEnvironmentContext("ask").text;
    assert.equal(field(global, "network_profile"), "global");
    assert.equal(global.includes("network_hints"), false);
    assert.equal(global.includes("npmmirror"), false);
  } finally {
    if (previous === undefined) delete process.env["ORBLOOP_NETWORK_PROFILE"];
    else process.env["ORBLOOP_NETWORK_PROFILE"] = previous;
  }
});

test("workspace matrix: every rendered verdict matches guardRead/guardWrite", async () => {
  setSecurityPathsConfig({ workspaceRoot: WS, allowedWritePaths: [EXTRA] });
  setSelectedWorkspace(WS);
  try {
    const { text } = buildEnvironmentContext("ask");
    const b = parseBlock(text);
    const cases: Array<{ path: string; secret?: boolean; system?: boolean; label: string }> = [
      { path: join(WS, "src", "app.ts"), label: "inside read+write root" },
      { path: join(WS, "notes", "plan.md"), label: "inside write root" },
      { path: join(WS, ".git", "config"), label: "protected .git" },
      { path: join(WS, ".orbloop", "state.json"), label: "protected .orbloop" },
      { path: join(WS, ".env"), secret: true, label: "secret + protected .env" },
      { path: join(WS, ".env.local"), secret: true, label: "secret + protected .env.*" },
      { path: join(WS, ".orbloop", "workspace", "out.txt"), label: "scratch exempt" },
      { path: join(EXTRA, "shared.txt"), label: "extra root (read+write)" },
      { path: OUTSIDE, label: "outside every root" },
      { path: systemWritePath(), system: true, label: "system path" },
    ];
    for (const c of cases) {
      await assertReadMatches(b, c.path, { secret: c.secret });
      await assertWriteMatches(b, c.path, { system: c.system });
    }
  } finally {
    _resetSecurityPathsConfigForTest();
  }
});

test("no selected workspace: project root stays readable but not writable", async () => {
  setSecurityPathsConfig({ workspaceRoot: WS });
  setSelectedWorkspace(null);
  try {
    const b = parseBlock(buildEnvironmentContext("ask").text);
    assert.deepEqual(b.writeRoots, [], "no write root is rendered");
    assert.ok(b.raw.includes("write_root: none selected"));
    for (const p of [join(WS, "src", "app.ts"), join(WS, ".orbloop", "workspace", "out.txt")]) {
      await assertReadMatches(b, p);
      await assertWriteMatches(b, p);
    }
    const blocked = await guardWrite(join(WS, "src", "app.ts"));
    assert.match(String(blocked), /no workspace selected/, "the denial names the missing selection");
  } finally {
    _resetSecurityPathsConfigForTest();
  }
});

test("secret-read opt-in flips the rendered read verdict together with guardRead", async () => {
  process.env["ORBLOOP_ALLOW_SECRET_READS"] = "1";
  setSecurityPathsConfig({ workspaceRoot: WS });
  setSelectedWorkspace(WS);
  try {
    const b = parseBlock(buildEnvironmentContext("ask").text);
    assert.equal(b.secretReads, true);
    await assertReadMatches(b, join(WS, ".env"), { secret: true });
    assert.equal(await guardRead(join(WS, ".env")), null, "opt-in actually opens the secret read");
    assert.notEqual(await guardWrite(join(WS, ".env")), null, "opt-in never opens the protected write");
  } finally {
    delete process.env["ORBLOOP_ALLOW_SECRET_READS"];
    _resetSecurityPathsConfigForTest();
  }
});

test("SSH deletion stays denied by the delete guard, not only by the write guard", () => {
  assert.equal(deleteVerdict(join(homedir(), ".ssh", "id_rsa")).kind, "deny");
});

test("the block's two delete tiers match the real verdicts (issue #76)", () => {
  setSecurityPathsConfig({ workspaceRoot: WS });
  setSelectedWorkspace(WS);
  try {
    const b = parseBlock(buildEnvironmentContext("ask").text);
    // Everything the block lists as protected-on-delete is refused outright…
    for (const seg of b.protectedDelete) {
      if (seg === "system paths" || seg.includes("/") || seg.includes("\\")) continue;
      if (seg === "node_modules") continue; // the approvable tier, asserted below
      assert.equal(deleteVerdict(join(WS, seg, "x")).kind, "deny", `block says ${seg} is delete-protected`);
    }
    // …and everything it lists as needing confirmation is exactly that.
    for (const name of b.deleteNeedsConfirmation) {
      assert.equal(deleteVerdict(join(WS, name, "pkg")).kind, "needs-approval", `block says ${name} needs confirmation`);
    }
    // The workspace root is the hard-deny case the block names on the same line.
    assert.match(field(b.raw, "protected_on_delete"), /workspace root itself/);
    assert.equal(deleteVerdict(WS).kind, "deny", "workspace root is a hard deny, not an approvable delete");
  } finally {
    _resetSecurityPathsConfigForTest();
  }
});

test("read-only latch is reported with the exact read-only toolset", () => {
  const b = parseBlock(buildEnvironmentContext("ask").text);
  // The latch is process-wide; this test file never enables it, so it must be
  // reported as off — and the block must not claim write tools are available.
  assert.equal(b.readOnly, false);
  for (const fqn of ["orbloop:bash", "orbloop:write", "orbloop:edit", "orbloop:rm"]) {
    assert.equal(READ_ONLY_TOOL_FQNS.has(fqn), false, `${fqn} is not part of the read-only surface`);
  }
});

// ---- injection: standalone message, hash-gated, never in the system prompt ----

test("queryLoop injects the block as its own message, replaces it on change, and never re-sends it unchanged", async () => {
  setSecurityPathsConfig({ workspaceRoot: WS });
  setSelectedWorkspace(WS);
  try {
    await import("../src/repl.js");
    const seam = (globalThis as any).__orbloopTest;
    assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");
    seam.resetHistory();
    seam.setSessionId("env-inject-session");
    seam.setCtxWin(10_000_000);
    seam.setCompressionEnabled(false);
    seam.setThinking("disabled");
    seam.setGroupContext(null);
    seam.setPendingWakePeers([]);
    seam.setPendingGroupFinalize(false);
    seam.setInbox(null);
    seam.setBlackboard(null);
    seam.setTodos([]);
    seam.setPermissionMode("ask");
    const captured: any[] = [];
    seam.setDeps({
      provider: {
        call: (params: any) => {
          captured.push(params);
          return (async function* () { yield { type: "text_delta", delta: "done" }; })();
        },
      },
      toolRegistry: { listAll: () => [], resolve: () => undefined },
      toolExecutor: { execute: async () => ({ success: true, output: "" }) },
      memoryStorage: { query: () => [] },
    });

    const envIn = (params: any): string[] =>
      (params.messages ?? [])
        .filter((m: any) => m.role === "system" && String(m.content).startsWith(ENVIRONMENT_CONTEXT_OPEN))
        .map((m: any) => String(m.content));

    await seam.queryLoop("first task");
    await seam.queryLoop("继续");
    assert.equal(envIn(captured[0]).length, 1, "first turn carries the environment block");
    assert.equal(envIn(captured[1]).length, 1, "unchanged facts are not re-sent or duplicated");
    assert.equal(envIn(captured[1])[0], envIn(captured[0])[0], "the same block rides along in history");
    assert.ok(!String(captured[0].systemPrompt).includes(ENVIRONMENT_CONTEXT_OPEN), "the block must not enter the system prompt");
    assert.equal(
      seam.history().filter((m: any) => m.role === "system" && String(m.content).startsWith(ENVIRONMENT_CONTEXT_OPEN)).length,
      1,
      "exactly one environment message lives in history",
    );
    const firstHash = seam.state().lastEnvironmentHash;

    seam.setPermissionMode("bypass");
    await seam.queryLoop("继续");
    const afterMode = envIn(captured[2]);
    assert.equal(afterMode.length, 1, "a mode change replaces the block instead of appending a second one");
    assert.match(afterMode[0], /permission_mode: bypass/);
    assert.notEqual(seam.state().lastEnvironmentHash, firstHash, "the hash tracks the new facts");
  } finally {
    _resetSecurityPathsConfigForTest();
    delete process.env.ORBLOOP_DATA_HOME;
    cleanupTempDir(HOME, "environment-context");
  }
});

test("explicit readOnly override renders a read-only boundary without a global latch", () => {
  const ro = buildEnvironmentContext("ask", { readOnly: true }).text;
  assert.equal(field(ro, "read_only_session"), "yes");
  assert.match(field(ro, "read_only_toolset"), /orbloop:read/);
  assert.match(field(ro, "read_only_toolset"), /orbloop:load_skill/);
});

// ---- the override is an eval-only seam ---------------------------------------
//
// `readOnly` exists so one process can render the normal / read-only / autonomous
// boundaries for the live-eval harness. If production code passed it, the block
// would state a boundary the guards do not enforce — exactly what the block-vs-
// guard matrix above exists to prevent. So: production may call the builder, but
// only without an override; tests2/prompt-live-eval.ts is the single allowed user.

/** Every `.ts` file under `dir`, recursively (absolute paths). */
function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Raw text of the `(...)` argument list starting at `open`, ignoring parens in strings. */
function readArguments(source: string, open: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return source.slice(open + 1, i);
  }
  return null;
}

/** Call sites of `callee` (declarations skipped), each with its 1-based line and argument text. */
function findCallSites(source: string, callee: string): Array<{ line: number; args: string }> {
  const sites: Array<{ line: number; args: string }> = [];
  const re = new RegExp(`\\b${callee}\\s*\\(`, "g");
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const open = m.index + m[0].length - 1;
    const args = readArguments(source, open);
    if (args === null) continue;
    const isDeclaration = /function\s+$/.test(source.slice(Math.max(0, m.index - 20), m.index));
    if (!isDeclaration) sites.push({ line: source.slice(0, m.index).split("\n").length, args });
    re.lastIndex = open + args.length + 2;
  }
  return sites;
}

test("production never passes the readOnly override; only the live-eval harness may", () => {
  const offenders: string[] = [];
  const prodSites: string[] = [];
  for (const file of tsFilesUnder(join(REPO_ROOT, "src"))) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    const source = readFileSync(file, "utf-8");
    for (const callee of ["buildEnvironmentContext", "collectEnvironmentFacts"]) {
      for (const site of findCallSites(source, callee)) {
        prodSites.push(`${rel}:${site.line}`);
        if (/\breadOnly\b/.test(site.args)) {
          offenders.push(`${rel}:${site.line} → ${callee}(${site.args.trim().replace(/\s+/g, " ")})`);
        }
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    [
      "production passes a readOnly override to the environment block builder.",
      "The block must derive read_only_session from the process latch, otherwise it can",
      "claim a boundary the guards do not enforce (see the block-vs-guard matrix above).",
      "Only tests2/prompt-live-eval.ts may override it. Violating call sites:",
      ...offenders.map((o) => `  ${o}`),
    ].join("\n"),
  );

  // Keep the scan honest: it must actually see the production call site...
  assert.ok(
    prodSites.some((s) => s.startsWith("src/repl.ts:")),
    `source scan found no buildEnvironmentContext call in src/repl.ts (found: ${prodSites.join(", ") || "none"})`,
  );
  // ...and the harness must still be the one place that uses the seam, or the
  // override would be dead code that production could later pick up unnoticed.
  const harnessSites = findCallSites(
    readFileSync(join(REPO_ROOT, "tests2/prompt-live-eval.ts"), "utf-8"),
    "buildEnvironmentContext",
  );
  assert.ok(
    harnessSites.some((s) => /\breadOnly\b/.test(s.args)),
    "tests2/prompt-live-eval.ts no longer passes a readOnly override to buildEnvironmentContext",
  );
});
