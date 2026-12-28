// =============================================================================
// Golden prompt fixture for Phase 2 (prompt extraction).
//
// Locks the exact system prompt + normalized dynamic block/messages for three
// deterministic scenarios BEFORE extracting the prompt builder. After the move,
// the same fixture must still match byte-for-byte. Update only intentionally:
//   UPDATE_PROMPT_FIXTURE=1 npx tsx --test tests2/prompt-golden.test.ts
// =============================================================================

process.env.ORBLOOP_TEST = "1";
process.env.ORBLOOP_NETWORK_PROFILE = "cn"; // golden locks the default profile's facts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers/tsx-spawn.js";

process.env.ORBLOOP_DATA_HOME = mkdtempSync(join(tmpdir(), "ouro-golden-"));

await import("../src/repl.js");
const seam = (globalThis as any).__orbloopTest;
assert.ok(seam, "test seam must be exposed when ORBLOOP_TEST=1");

const FIXTURE = join(REPO_ROOT, "tests2", "fixtures", "turn-prompt-golden.json");
const TIME_RE = /Current time: [^\n]+/g;

// The ONLY absolute roots the golden may mask. Both are path placeholders, so
// the separator normalization below can be applied to the exact span each one
// replaces — nothing else in the fixture is rewritten.
const PATH_ROOTS = [
  { value: REPO_ROOT, placeholder: "<REPO>" },
  { value: homedir(), placeholder: "<HOME>" },
] as const;

/** Keys whose value is a path list; used by the "no third path placeholder" test. */
const PATH_VALUE_KEYS = new Set(["cwd", "read_root", "extra_roots", "write_root", "scratch", "protected_on_delete"]);

/** A path token ends at whitespace, a comma, a closing paren, or a semicolon. */
const PATH_DELIMITERS = new Set([" ", "\t", "\r", "\n", ",", ")", ";"]);

/**
 * Replace one absolute root and normalize separators in the path span that
 * follows it, so Windows (`<REPO>\dir`) and POSIX (`<REPO>/dir`) fixtures are
 * byte-identical. Backslashes outside that span are left untouched.
 */
function replaceRootPath(content: string, root: string, placeholder: string): string {
  if (!root) return content;
  let out = "";
  let from = 0;
  for (;;) {
    const at = content.indexOf(root, from);
    if (at < 0) return out + content.slice(from);
    out += content.slice(from, at) + placeholder;
    let end = at + root.length;
    while (end < content.length && !PATH_DELIMITERS.has(content[end])) end++;
    out += content.slice(at + root.length, end).replace(/\\/g, "/");
    from = end;
  }
}

/** Machine-independent form of one message; injected for the determinism test. */
function normalizeWithRoots(
  content: string,
  roots: ReadonlyArray<{ value: string; placeholder: string }>,
): string {
  let out = content.replace(TIME_RE, "Current time: <TIME>");
  for (const r of roots) out = replaceRootPath(out, r.value, r.placeholder);
  return out
    .replace(/^platform: .*$/gm, "platform: <PLATFORM>")
    .replace(/^shell: .*$/gm, "shell: <SHELL>")
    .replace(/^path_style: .*$/gm, "path_style: <PATH_STYLE>")
    .replace(/^python_command: .*$/gm, "python_command: <PYTHON>");
}

function normalizeContent(content: string): string {
  // Observed environment facts (absolute roots, OS, shell binary) differ per
  // machine/runner but are still asserted structurally by
  // environment-context.test.ts; the golden only locks the prompt assembly.
  return normalizeWithRoots(content, PATH_ROOTS);
}

const fakeMem = { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) };
const emptyRegistry = { listAll: () => [], resolve: () => undefined };
const fakeExec = { execute: async () => ({ success: true, output: "" }) };

function resetSeam(sessionId: string) {
  seam.resetHistory();
  seam.setSessionId(sessionId);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setThinking("disabled");
  seam.setGroupContext(null);
  seam.setPendingWakePeers([]);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(null);
  seam.setBlackboard(null);
  seam.setTodos([]);
  seam.setDeps({ toolRegistry: emptyRegistry, toolExecutor: fakeExec, memoryStorage: fakeMem });
}

function captureProvider(captured: any[]) {
  const provider = {
    call: (params: any) => {
      captured.push(params);
      return (async function* () { yield { type: "text_delta", delta: "done" }; })();
    },
  };
  seam.setDeps({ provider });
}

function normalize(params: any) {
  return {
    systemPrompt: String(params.systemPrompt),
    messages: (params.messages ?? []).map((m: any) => ({
      role: m.role,
      content: typeof m.content === "string" ? normalizeContent(m.content) : m.content,
    })),
  };
}

async function capturePlain(): Promise<any> {
  resetSeam("golden-plain");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("task alpha");
  return { plain: normalize(captured[0]) };
}

async function captureSecondTurn(): Promise<any> {
  resetSeam("golden-second");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("task alpha");
  await seam.queryLoop("继续");
  return { first: normalize(captured[0]), second: normalize(captured[1]) };
}

async function captureAutonomous(): Promise<any> {
  resetSeam("golden-auto");
  const captured: any[] = [];
  captureProvider(captured);
  await seam.queryLoop("autonomous patrol", { source: "autonomous" });
  return { autonomous: normalize(captured[0]) };
}

test("golden prompt snapshot matches the extracted prompt builder byte-for-byte", async () => {
  const actual = {
    ...(await capturePlain()),
    ...(await captureSecondTurn()),
    ...(await captureAutonomous()),
  };
  if (process.env.UPDATE_PROMPT_FIXTURE === "1") {
    writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n", "utf-8");
    return;
  }
  assert.ok(existsSync(FIXTURE), `missing prompt fixture: ${FIXTURE}`);
  const expected = JSON.parse(readFileSync(FIXTURE, "utf-8"));
  assert.deepEqual(actual, expected, "prompt output changed — this must be an intentional, separately-tested behavior change");
});

/** Collect `<TOKEN>` placeholders used in path-bearing values of the fixture. */
function pathPlaceholdersInFixture(node: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof node === "string") {
    for (const line of node.split("\n")) {
      const m = /^([a-z_]+): (.*)$/.exec(line);
      if (!m || !PATH_VALUE_KEYS.has(m[1])) continue;
      for (const token of m[2].match(/<[A-Z][A-Z0-9_]*>/g) ?? []) found.add(token);
    }
    return found;
  }
  if (Array.isArray(node)) {
    for (const value of node) pathPlaceholdersInFixture(value, found);
    return found;
  }
  if (node && typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) pathPlaceholdersInFixture(value, found);
  }
  return found;
}

test("golden fixture uses exactly two PATH placeholders: <REPO> and <HOME>", () => {
  assert.deepEqual(PATH_ROOTS.map((r) => r.placeholder), ["<REPO>", "<HOME>"], "the substitution table is the allowlist");
  const expected = JSON.parse(readFileSync(FIXTURE, "utf-8"));
  assert.deepEqual(
    [...pathPlaceholdersInFixture(expected)].sort(),
    ["<HOME>", "<REPO>"],
    "a third PATH placeholder would let a platform-specific path into the golden; normalize both platforms to the same bytes instead of adding a placeholder",
  );
});

test("path separators are normalized only inside <REPO>/<HOME> spans, so Windows and POSIX produce identical bytes", () => {
  const body = (cwd: string, scratch: string, ssh: string): string =>
    "<environment_context>\n" +
    `cwd: ${cwd}\n` +
    `read_root: ${cwd}\n` +
    `scratch: ${scratch}\n` +
    `protected_on_delete: .git, .orbloop, node_modules, ${ssh}, system paths\n` +
    "read_only_session: no\n" +
    "</environment_context>";
  const win = normalizeWithRoots(
    body("C:\\work\\repo", "C:\\work\\repo\\.orbloop\\workspace", "C:\\Users\\me\\.ssh"),
    [{ value: "C:\\work\\repo", placeholder: "<REPO>" }, { value: "C:\\Users\\me", placeholder: "<HOME>" }],
  );
  const posix = normalizeWithRoots(
    body("/srv/repo", "/srv/repo/.orbloop/workspace", "/home/me/.ssh"),
    [{ value: "/srv/repo", placeholder: "<REPO>" }, { value: "/home/me", placeholder: "<HOME>" }],
  );
  assert.equal(win, posix, "one fixture must serve both platforms");
  assert.match(win, /^scratch: <REPO>\/\.orbloop\/workspace$/m);
  assert.match(win, /<HOME>\/\.ssh/);

  // Bytes outside a replaced root span keep their original backslashes.
  const untouched = "regex: a\\b \\\\ c";
  assert.equal(normalizeWithRoots(untouched, PATH_ROOTS), untouched);
});
