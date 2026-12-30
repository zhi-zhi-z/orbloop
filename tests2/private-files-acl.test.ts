// Windows ACL hardening for writePrivateFile/appendPrivateFile.
// POSIX mode-bit behavior is covered in jit-secret-persistence.test.ts.
//
// The real-ACL test needs the host's icacls. When EDR / controlled-folder-access
// policy blocks it (spawn EPERM, or the child is killed before writing a byte)
// one capability probe skips the test with the signature, so a host policy
// cannot block `npm test` / `npm publish`. Assertion failures are never
// swallowed: only those environment signatures skip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  writePrivateFile, appendPrivateFile, setPrivateFilesEnvForTest, isAclToolBlocked,
} from "../src/util/private-files.js";
import { clearErrorReports } from "../src/util/error-report.js";

const isWin = process.platform === "win32";
const USERS = "S-1-5-32-545";
const SYSTEM = "S-1-5-18";
const ADMINS = "S-1-5-32-544";
const SYS_EXE = (name: string): string => process.platform === "win32"
  ? join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", name)
  : name;
const WHOAMI = SYS_EXE("whoami.exe");
const ICACLS = SYS_EXE("icacls.exe");

function currentUserSid(): string {
  const out = execFileSync(WHOAMI, ["/user", "/fo", "csv", "/nh"], { encoding: "utf-8", windowsHide: true, timeout: 5000 });
  const m = out.match(/"(S-1-[0-9-]+)"/);
  assert.ok(m, "whoami returned current user SID");
  return m![1].toUpperCase();
}
function aclOf(file: string): Array<{ sid: string; inherited: boolean }> {
  // Locale-independent: icacls /save writes UTF-16LE SDDL with account SIDs
  // (well-known accounts may be abbreviated: SY/BA/BU/WD/AU).
  const save = join(mkdtempSync(join(tmpdir(), "ouro-acl-read-")), "acl.txt");
  try {
    execFileSync(ICACLS, [file, "/save", save, "/Q"], { windowsHide: true, timeout: 15000 });
    const txt = readFileSync(save, "utf16le");
    const sddl = txt.split(/\r?\n/).find((l) => l.trim().startsWith("D:")) || "";
    const alias: Record<string, string> = {
      SY: SYSTEM, BA: ADMINS, BU: USERS, WD: "S-1-5-1", AU: "S-1-5-11",
    };
    return [...sddl.matchAll(/\(([^()]*)\)/g)].map((m) => {
      const parts = m[1].split(";");
      const raw = parts[5] || "";
      return { sid: (alias[raw] || raw).toUpperCase(), inherited: (parts[1] || "").includes("ID") };
    });
  } finally {
    try { rmSync(join(save, ".."), { recursive: true, force: true }); } catch {}
  }
}

const isEmptyOutput = (v: unknown): boolean =>
  v === null || v === undefined
  || (typeof v === "string" && v.length === 0)
  || (ArrayBuffer.isView(v) && v.byteLength === 0);

/**
 * Host-policy signature only, for the capability probe: spawn failure, signal
 * termination, or a non-zero exit with no stdout/stderr at all. Returns a
 * reason for t.skip(), or null when icacls actually ran (so the test must
 * assert normally).
 */
function aclHostBlockSignature(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: unknown; status?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown };
  if (e.code === "EPERM" || e.code === "EACCES" || e.code === "ENOENT") return `spawn ${String(e.code)}`;
  if (typeof e.signal === "string" && e.signal.length > 0) return `terminated by ${e.signal}`;
  if (typeof e.status === "number" && e.status !== 0 && isEmptyOutput(e.stdout) && isEmptyOutput(e.stderr)) {
    return `exit ${e.status} with no output`;
  }
  return null;
}

/** One probe, using the same mutating step as the runtime (/reset) on a
 *  throwaway file: does icacls run on this host at all? */
function probeAclHost(dir: string): string | null {
  const probe = join(dir, "acl-probe.txt");
  writeFileSync(probe, "probe");
  try {
    execFileSync(ICACLS, [probe, "/reset", "/Q"], { windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    return null;
  } catch (e) {
    return aclHostBlockSignature(e);
  }
}

test("Windows: writePrivateFile/appendPrivateFile reset ACL to user + SYSTEM + Administrators (no inherited/Users ACEs)", (t) => {
  if (!isWin) return;
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-acl-"));
  try {
    const blocked = probeAclHost(dir);
    if (blocked) {
      t.skip(`icacls blocked by host policy: ${blocked}`);
      return;
    }
    const f = join(dir, "secret.txt");
    const user = currentUserSid();
    // SDDL may abbreviate the built-in local Administrator account as LA.
    const isCurrentUser = (a: { sid: string }): boolean => a.sid === user || (a.sid === "LA" && /-500$/.test(user));
    // Make the parent grant Users full control so a new file would inherit it,
    // and add an explicit Users ACE on the file itself.
    execFileSync(ICACLS, [dir, "/grant", `*${USERS}:(OI)(CI)F`, "/Q"], { windowsHide: true });
    writeFileSync(f, "before");
    execFileSync(ICACLS, [f, "/grant", `*${USERS}:F`, "/Q"], { windowsHide: true });
    assert.ok(aclOf(f).some((a) => a.sid === USERS), "precondition: Users has access before hardening");

    writePrivateFile(f, "after");
    let acl = aclOf(f);
    assert.ok(acl.some(isCurrentUser), `current user retains full control (user=${user}, acl=${JSON.stringify(acl)})`);
    assert.ok(acl.some((a) => a.sid === SYSTEM), "SYSTEM retained");
    assert.ok(acl.some((a) => a.sid === ADMINS), "Administrators retained");
    assert.ok(!acl.some((a) => a.sid === USERS), "Users ACE removed (explicit and inherited)");
    assert.ok(acl.every((a) => !a.inherited), "no inherited ACEs remain");
    assert.equal(acl.length, 3, `exactly 3 ACEs after hardening (acl=${JSON.stringify(acl)})`);
    assert.ok(acl.some(isCurrentUser) && acl.some((a) => a.sid === SYSTEM) && acl.some((a) => a.sid === ADMINS), `ACL principal set (user=${user}, acl=${JSON.stringify(acl)})`);
    assert.equal(readFileSync(f, "utf-8"), "after");

    // Broad acl re-applied (e.g. by another tool) → next append re-hardens.
    execFileSync(ICACLS, [f, "/grant", `*${USERS}:F`, "/Q"], { windowsHide: true });
    appendPrivateFile(f, "+more");
    acl = aclOf(f);
    assert.ok(!acl.some((a) => a.sid === USERS), "append re-hardens Users access");
    assert.ok(acl.every((a) => !a.inherited));
    assert.equal(readFileSync(f, "utf-8"), "after+more");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Runtime degradation paths: inject the ACL child so these run on every OS and
// never depend on real icacls behavior.
// ---------------------------------------------------------------------------

const INJECTED_SID = "S-1-5-21-1111-2222-3333-1001";

type ExecLike = (file: string, args: string[], options: unknown) => unknown;

/** whoami succeeds with a SID; icacls throws `failure` (and is recorded). */
function fakeAclExec(failure: unknown, calls: string[] = []): ExecLike {
  return (file) => {
    calls.push(file);
    if (file.endsWith("whoami.exe")) return `"host","${INJECTED_SID}",""`;
    if (file.endsWith("icacls.exe")) throw failure;
    throw new Error(`unexpected child process: ${file}`);
  };
}

function spawnError(code: string): Error & { code: string; errno: number } {
  return Object.assign(new Error(`spawn ${code}`), { code, errno: -4048 });
}

function terminatedError(status: number): Error & { status: number; signal: null; stdout: null; stderr: null } {
  return Object.assign(new Error("Command failed: icacls.exe <path> /reset /Q"), {
    status, signal: null, stdout: null, stderr: null,
  });
}

/** Capture stderr writes so assertions see exactly what the user would see. */
function captureStderr(fn: () => void): string[] {
  const original = process.stderr.write;
  const lines: string[] = [];
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    fn();
    return lines;
  } finally {
    (process.stderr as unknown as { write: typeof original }).write = original;
  }
}

test("blocked icacls (spawn EPERM) writes the file and prints one degradation notice, never an error", () => {
  clearErrorReports();
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-degrade-"));
  try {
    setPrivateFilesEnvForTest({ platform: "win32", execFileSync: fakeAclExec(spawnError("EPERM")) });
    const f = join(dir, "secret.txt");
    const lines = captureStderr(() => {
      assert.doesNotThrow(() => writePrivateFile(f, "one"));
      assert.equal(readFileSync(f, "utf-8"), "one", "the write succeeded even though hardening was blocked");
      writePrivateFile(f, "two");
      appendPrivateFile(f, "+three");
    });
    assert.equal(readFileSync(f, "utf-8"), "two+three");
    assert.deepEqual(lines.filter((l) => l.includes("[orbloop:error]")), [], "a blocked ACL child is not a write failure");
    const warns = lines.filter((l) => l.includes("[orbloop:warn] util.private-files:"));
    assert.equal(warns.length, 1, "one notice per process, not one per file or per icacls attempt");
    assert.match(warns[0], /owner-only ACL hardening was NOT applied/);
    assert.match(warns[0], /spawn EPERM/);
    assert.match(warns[0], /The file was written/);
    assert.match(warns[0], /stays readable by other local accounts/);
    assert.doesNotMatch(warns[0], /has been hardened|is now hardened|secured/i);
  } finally {
    setPrivateFilesEnvForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminated icacls (status 4294967295, empty output) degrades to the same notice", () => {
  clearErrorReports();
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-degrade-"));
  try {
    setPrivateFilesEnvForTest({ platform: "win32", execFileSync: fakeAclExec(terminatedError(4294967295)) });
    const f = join(dir, "secret.txt");
    const lines = captureStderr(() => {
      assert.doesNotThrow(() => writePrivateFile(f, "kept"));
    });
    assert.equal(readFileSync(f, "utf-8"), "kept");
    assert.deepEqual(lines.filter((l) => l.includes("[orbloop:error]")), []);
    const warns = lines.filter((l) => l.includes("[orbloop:warn] util.private-files:"));
    assert.equal(warns.length, 1);
    assert.match(warns[0], /exit 4294967295 with no output/);
  } finally {
    setPrivateFilesEnvForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real icacls failure keeps the existing error report and claims no degradation", () => {
  clearErrorReports();
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-realerr-"));
  try {
    const failure = Object.assign(new Error("Command failed: icacls.exe <path> /reset /Q"), {
      status: 5, signal: null, stdout: "", stderr: "Access is denied.\r\n",
    });
    setPrivateFilesEnvForTest({ platform: "win32", execFileSync: fakeAclExec(failure) });
    const f = join(dir, "secret.txt");
    const lines = captureStderr(() => {
      assert.doesNotThrow(() => writePrivateFile(f, "ok"));
    });
    assert.equal(readFileSync(f, "utf-8"), "ok");
    assert.equal(lines.filter((l) => l.includes("[orbloop:error] util.private-files:")).length, 1, "diagnosed failure is still surfaced");
    assert.equal(lines.filter((l) => l.includes("ACL hardening was NOT applied")).length, 0);
  } finally {
    setPrivateFilesEnvForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write still throws, attempts no ACL child, and prints no notice", () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-writefail-"));
  try {
    const calls: string[] = [];
    setPrivateFilesEnvForTest({
      platform: "win32",
      execFileSync: fakeAclExec(new Error("icacls must not run when the write failed"), calls),
    });
    const bad = join(dir, "missing-dir", "secret.txt");
    const lines = captureStderr(() => {
      assert.throws(() => writePrivateFile(bad, "x"));
      assert.throws(() => appendPrivateFile(bad, "x"));
    });
    assert.deepEqual(calls, [], "a failed write must not reach ACL hardening");
    assert.deepEqual(lines, [], "the write error is raised to the caller, not reinterpreted as an ACL notice");
  } finally {
    setPrivateFilesEnvForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the capability probe skips only spawn/termination signatures, never a diagnosed ACL failure", () => {
  assert.equal(aclHostBlockSignature(spawnError("EPERM")), "spawn EPERM");
  assert.equal(aclHostBlockSignature(spawnError("ENOENT")), "spawn ENOENT");
  assert.equal(aclHostBlockSignature(terminatedError(4294967295)), "exit 4294967295 with no output");
  assert.equal(aclHostBlockSignature(Object.assign(new Error("killed"), { signal: "SIGKILL" })), "terminated by SIGKILL");
  // A real ACL rejection (diagnostics present) must not be turned into a skip.
  assert.equal(aclHostBlockSignature(Object.assign(new Error("denied"), { status: 5, signal: null, stdout: "", stderr: "Access is denied." })), null);
  assert.equal(aclHostBlockSignature(new Error("plain failure")), null);
  assert.equal(aclHostBlockSignature(null), null);
});

test("only spawn/signal/no-output ACL failures classify as host-policy blocked", () => {
  assert.equal(isAclToolBlocked(spawnError("EPERM")), true);
  assert.equal(isAclToolBlocked(spawnError("ENOENT")), true);
  assert.equal(isAclToolBlocked(spawnError("EACCES")), true);
  assert.equal(isAclToolBlocked(terminatedError(4294967295)), true);
  assert.equal(isAclToolBlocked(Object.assign(new Error("killed"), { signal: "SIGKILL", status: null })), true);
  assert.equal(isAclToolBlocked(Object.assign(new Error("blocked"), { status: 5, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })), true);
  // Diagnostics present ⇒ a real ACL rejection, not a policy skip.
  assert.equal(isAclToolBlocked(Object.assign(new Error("denied"), { status: 5, signal: null, stdout: "", stderr: "Access is denied." })), false);
  assert.equal(isAclToolBlocked(Object.assign(new Error("partial"), { status: 5, signal: null, stdout: "", stderr: Buffer.from("x") })), false);
  assert.equal(isAclToolBlocked(new Error("no status")), false);
  assert.equal(isAclToolBlocked("boom"), false);
  assert.equal(isAclToolBlocked(null), false);
});
