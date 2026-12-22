// Windows ACL hardening for writePrivateFile/appendPrivateFile.
// POSIX mode-bit behavior is covered in jit-secret-persistence.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivateFile, appendPrivateFile } from "../src/util/private-files.js";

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

test("Windows: writePrivateFile/appendPrivateFile reset ACL to user + SYSTEM + Administrators (no inherited/Users ACEs)", () => {
  if (!isWin) return;
  const dir = mkdtempSync(join(tmpdir(), "ouro-private-acl-"));
  try {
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
