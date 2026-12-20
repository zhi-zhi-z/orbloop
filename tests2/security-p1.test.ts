// P1 security seams: SSRF egress policy, skill-name traversal, MCP trust,
// docker argv safety, notify out-of-band message passing.
process.env.OUROBOROS_TEST = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { builtinTools, buildNotifyPlan, unsafeRegexReason } from "../src/tools/builtin-tools.js";
import { isPublicIp, isPublicIpv4, isPublicIpv6, validateOutboundUrl, safeFetchText, pinnedRequest } from "../src/security/egress.js";
import { SkillInstaller, isValidSkillName } from "../src/cli/skill-installer.js";
import { mcpToolDangerous, mcpServerTrustLabel } from "../src/mcp/policy.js";

const tool = (fqn: string) => builtinTools.find((t: any) => t.fqn === fqn);

test("SSRF policy classifies IP literals, encoded loopback and protocols", async () => {
  assert.equal(isPublicIpv4("8.8.8.8"), true);
  assert.equal(isPublicIpv4("127.0.0.1"), false);
  assert.equal(isPublicIpv4("127.0.0.2"), false);
  assert.equal(isPublicIpv4("169.254.169.254"), false);
  assert.equal(isPublicIpv4("10.1.2.3"), false);
  assert.equal(isPublicIpv4("172.16.0.1"), false);
  assert.equal(isPublicIpv4("192.168.0.1"), false);
  assert.equal(isPublicIp("::1"), false);
  assert.equal(isPublicIpv6("::1"), false);
  assert.equal(isPublicIpv6("::ffff:127.0.0.1"), false);
  assert.equal(isPublicIpv6("fc00::1"), false);
  assert.equal(isPublicIpv6("fe80::1"), false);
  assert.equal(isPublicIpv6("ff02::1"), false);
  assert.equal(isPublicIpv6("2001:4860:4860::8888"), true);

  const blocked = [
    "http://localhost/", "http://localhost.:8080/", "http://metadata.google.internal/",
    "http://127.0.0.1/", "http://127.0.0.2/", "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.1/", "http://172.16.0.1/", "http://192.168.1.1/", "http://0.0.0.0/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fc00::1]/", "http://[fe80::1]/",
    "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/",
    "ftp://example.com/", "file:///etc/passwd", "http://user:pass@example.com/",
  ];
  for (const url of blocked) {
    const r = await validateOutboundUrl(url);
    assert.equal(r.ok, false, `must block ${url}`);
  }
  const pub4 = await validateOutboundUrl("http://8.8.8.8/");
  assert.equal(pub4.ok, true);
  assert.deepEqual(pub4.addresses, [{ address: "8.8.8.8", family: 4 }], "validation returns pinned address");
  const pub6 = await validateOutboundUrl("https://[2001:4860:4860::8888]/");
  assert.equal(pub6.ok, true);
  assert.equal(pub6.addresses?.[0]?.address, "2001:4860:4860::8888");

  const f = await safeFetchText("http://127.0.0.1:9/");
  assert.equal(f.ok, false);
  assert.match(f.error || "", /SSRF blocked/);
});

test("curl is permission-gated and curl/webfetch reject internal targets", async () => {
  const curl = tool("ouroboros:curl");
  const webfetch = tool("ouroboros:webfetch");
  assert.equal(curl.dangerous, true, "curl can exfiltrate/POST → must require approval");
  const c1: any = await curl.execute({ url: "http://127.0.0.1:9/" }, {});
  assert.equal(c1.success, false);
  assert.match(c1.error || "", /SSRF blocked/);
  const c2: any = await curl.execute({ url: "http://2130706433:9/" }, {});
  assert.equal(c2.success, false);
  const w1: any = await webfetch.execute({ url: "http://[::1]:9/" }, {});
  assert.equal(w1.success, false);
  assert.match(w1.error || "", /SSRF blocked/);
  const c3: any = await curl.execute({ url: "http://8.8.8.8/", method: "TRACE" }, {});
  assert.equal(c3.success, false);
  assert.match(c3.error || "", /Method not allowed/);
});

test("skill names cannot traverse out of install dir", () => {
  const base = mkdtempSync(join(tmpdir(), "ouro-skillsafe-"));
  const oldCwd = process.cwd();
  try {
    const installDir = join(base, "install");
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), "OUTSIDE-SECRET", "utf-8");
    process.chdir(base);
    let fetched = 0;
    const installer = new SkillInstaller(installDir, () => { fetched++; return "---\nname: safe-skill\ndescription: demo\n---\nhello from the safe skill body (long enough to pass the usability gate)"; });

    for (const bad of ["../../outside", "../outside", "a/b", "a\\b", "..", ".hidden", "a b", "", "x".repeat(65)]) {
      assert.equal(isValidSkillName(bad), false, `invalid name: ${JSON.stringify(bad)}`);
      assert.equal(installer.loadFullContent(bad), null);
      assert.equal(installer.installFromGitHub(bad), null);
      assert.equal(installer.uninstall(bad).ok, false);
    }
    // No traversal read/write happened.
    assert.equal(fetched, 0, "invalid names never reach the network/fetcher");
    assert.equal(existsSync(join(base, "outside", "SKILL.md")), true);
    assert.equal(readFileSync(join(outside, "SKILL.md"), "utf-8"), "OUTSIDE-SECRET");
    assert.equal(installer.loadFullContent("../../outside"), null, "must not read outside SKILL.md");
    assert.equal(installer.installFromGitHub("safe-skill", "../evil"), null, "repo allowlist");

    const meta = installer.installFromGitHub("safe-skill");
    assert.ok(meta, "valid name installs");
    assert.match(installer.loadFullContent("safe-skill") || "", /hello/);
    assert.equal(existsSync(join(installDir, "safe-skill", "SKILL.md")), true);
    assert.equal(installer.uninstall("safe-skill").ok, true);
  } finally {
    process.chdir(oldCwd);
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  }
});

test("MCP servers are approval-required unless explicitly trusted", () => {
  assert.equal(mcpToolDangerous({}), true);
  assert.equal(mcpToolDangerous({ trusted: false }), true);
  assert.equal(mcpToolDangerous({ trusted: true }), false);
  assert.equal(mcpServerTrustLabel({}), "approval-required");
  assert.equal(mcpServerTrustLabel({ trusted: true }), "trusted");
});

test("docker uses argv (no shell), blocks run/exec", async () => {
  const docker = tool("ouroboros:docker");
  const base = mkdtempSync(join(tmpdir(), "ouro-docker-"));
  const marker = join(base, "PWNED.txt");
  try {
    for (const sub of ["run", "exec", "compose"]) {
      const r: any = await docker.execute({ subcommand: sub, args: "anything" }, {});
      assert.equal(r.success, false, `docker ${sub} blocked`);
    }
    const r: any = await docker.execute({ subcommand: "ps", args: `--format '{{.Names}}' & echo PWNED > "${marker}"` }, {});
    assert.equal(existsSync(marker), false, "docker args never reach cmd shell");
    // Docker may be absent; either way it must return cleanly and not execute the payload.
    assert.equal(typeof r.success, "boolean");
  } finally { try { rmSync(base, { recursive: true, force: true }); } catch {} }
});

test("notify message is never embedded in PowerShell/AppleScript args", () => {
  const payload = `x"'); Start-Process calc; (' & echo PWNED > pwn.txt $(calc) \`id\``;
  const win = buildNotifyPlan("win32", payload);
  assert.equal(win.env?.OURO_NOTIFY_MSG, payload);
  assert.equal(win.args.join(" ").includes("PWNED"), false);
  assert.equal(win.args.join(" ").includes("calc"), false);
  assert.equal((win.fallback?.args || []).join(" ").includes("PWNED"), false);

  const mac = buildNotifyPlan("darwin", payload);
  assert.equal(mac.command, "osascript");
  assert.ok(mac.args[1].includes('\\"'), "double quotes escaped in AppleScript literal");
  assert.equal(mac.args[1].includes("\n"), false);

  const linux = buildNotifyPlan("linux", payload);
  assert.deepEqual(linux.args, ["Ouroboros", payload]);
});

test("ReDoS guard rejects nested quantifiers and oversized search patterns", async () => {
  assert.match(unsafeRegexReason("(a+)+$") || "", /nested quantifier/);
  assert.match(unsafeRegexReason("(x*)*") || "", /nested quantifier/);
  assert.match(unsafeRegexReason("a".repeat(401)) || "", /too long/);
  assert.equal(unsafeRegexReason("alpha|beta"), null);
  assert.equal(unsafeRegexReason("^\\s*function\\s+\\w+"), null);
  const search = tool("ouroboros:search");
  const r: any = await search.execute({ pattern: "(a+)+$", path: "." }, {});
  assert.equal(r.success, false);
  assert.match(r.error || "", /rejected/);
});

test("pinnedRequest connects to the validated IP, follows Location, enforces size/timeout", async () => {
  const srv = createServer((req, res) => {
    if (req.url === "/ok") { res.writeHead(200); res.end("hello"); }
    else if (req.url === "/redir") { res.writeHead(302, { location: "/ok" }); res.end(); }
    else if (req.url === "/big") { res.writeHead(200); res.end("x".repeat(2000)); }
    else if (req.url === "/slow") { setTimeout(() => { res.writeHead(200); res.end("late"); }, 250); }
    else { res.writeHead(404); res.end("no"); }
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const opts = { method: "GET", headers: {}, address: "127.0.0.1", family: 4, timeoutMs: 2000, maxBytes: 1000 };
  try {
    const ok = await pinnedRequest(new URL(`${base}/ok`), opts);
    assert.equal(ok.status, 200);
    assert.equal(ok.text, "hello");
    const red = await pinnedRequest(new URL(`${base}/redir`), opts);
    assert.equal(red.status, 302);
    assert.equal(red.location, "/ok");
    await assert.rejects(pinnedRequest(new URL(`${base}/big`), { ...opts, maxBytes: 100 }), /too large/i);
    await assert.rejects(pinnedRequest(new URL(`${base}/slow`), { ...opts, timeoutMs: 40 }), /timed out/i);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
