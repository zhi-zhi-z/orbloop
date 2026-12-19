// =============================================================================
// Bootstrap E2E for permissions.defaultMode:
//   real bootstrap() + real ConfigLoader/env → permission prepass → tool result.
// The child probe never calls seam.setPermissionMode(); the mode must come from
// YAML or OUROBOROS_PERMISSION_MODE, closing the "parsed but not wired" gap.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTsx, REPO_ROOT } from "./helpers/tsx-spawn.js";
import { isolatedEngineEnv } from "./helpers/isolated-env.js";

const PROBE = join(REPO_ROOT, "tests2", "helpers", "permission-mode-probe.ts");

async function runBootstrapProbe(opts: {
  yaml: string;
  tools: string;
  env?: Record<string, string>;
}): Promise<{ mode: string; result: string; stdout: string; stderr: string }> {
  const root = mkdtempSync(join(tmpdir(), "ouro-perm-boot-"));
  const work = join(root, "project");
  const home = join(root, "data");
  mkdirSync(join(work, ".ouroboros"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(work, ".ouroboros", "config.yaml"), opts.yaml, "utf-8");
  try {
    const r = await runTsx([PROBE, opts.tools], {
      cwd: work,
      timeoutMs: 90_000,
      env: isolatedEngineEnv({
        OUROBOROS_DATA_HOME: home,
        OUROBOROS_WORKSPACE_ROOT: work,
        ...(opts.env ?? {}),
      }),
    });
    const stdout = r.stdout;
    const mode = /^PERMISSION_MODE=(.+)$/m.exec(stdout)?.[1]?.trim() ?? "";
    const result = /^RESULT=(.+)$/m.exec(stdout)?.[1]?.trim() ?? "";
    return { mode, result, stdout, stderr: r.stderr + `\n[exit ${r.code}]` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("bootstrap E2E: project YAML permissions.defaultMode=bypass reaches the permission prepass", { timeout: 150_000 }, async () => {
  const r = await runBootstrapProbe({
    yaml: "permissions:\n  defaultMode: bypass\n",
    tools: "ouroboros:write",
  });
  assert.equal(r.mode, "bypass", `bootstrap mode wrong; stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.result, /ouroboros:write=yes/, `bypass write should execute; stderr:\n${r.stderr}`);
});

test("bootstrap E2E: env OUROBOROS_PERMISSION_MODE=accept-edits overrides YAML ask, allows write, denies bash", { timeout: 150_000 }, async () => {
  const r = await runBootstrapProbe({
    yaml: "permissions:\n  defaultMode: ask\n",
    tools: "ouroboros:write,ouroboros:bash",
    env: { OUROBOROS_PERMISSION_MODE: "accept-edits" },
  });
  assert.equal(r.mode, "accept-edits", `env should override YAML; stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.result, /ouroboros:write=yes/, "accept-edits should auto-allow write");
  assert.match(r.result, /ouroboros:bash=no/, "accept-edits must not auto-allow bash");
});
