# Security seam audit — 2026-12-20 (post v1.3.0)

Scope: built-in tool execution, workspace path guards, bash classifier, secrets,
network tools, LLM loop limits, test/build hygiene. This is a focused audit, not a
third-party penetration test.

## Fixed in v1.4.0

| # | Severity | Seam | Fix |
|---|---|---|---|
| 1 | P0 | `USER_INPUT` logged twice per turn (`repl.ts` L1075–1076; introduced by Phase 2 prompt extraction, shipped in v1.3.0) | removed duplicate; transcript test asserts exactly one event per turn |
| 2 | P0 | Workspace guards were lexical: junction/symlink inside workspace allowed reading/writing outside (confirmed with a junction probe); `.git/.ouroboros/.claude/.env` were writable and `.GIT` bypassed `rm` denyPaths | `canonicalPath()` uses `realpathSync.native` + nearest-existing-ancestor resolution for all containment/system checks; protected-write/delete rules (case-insensitive, canonical) including workspace root and `node_modules`; tests |
| 3 | P0 | `ouroboros:git` was labelled read-only but interpolated `args` into a shell and had an incomplete write-op blocklist (`branch`, `config`, `show --output`, `-c`, etc. reachable; available to autonomous/responder/worker) | `execFileSync` argv only, no shell; subcommand allowlist (status/diff/log/show/branch); per-subcommand flag allowlist, value validation, branch list-only, `--` handling; tests |
| 4 | P0 | `search` / `grep` / `find` interpolated model-controlled pattern/path into shell (`rg`/`grep`/`find` tiers) while marked `dangerous:false` and available to autonomous/responder/worker | pure-Node search/grep/find walkers; no shell interpolation; output redaction; tests |
| 5 | P0 | `notify` interpolated message into PowerShell/osascript/notify-send shell commands (`dangerous:false`, autonomous/responder allowlisted) | `execFileSync` argv on Unix; PowerShell receives message via `OURO_NOTIFY_MSG` env var, never in script text |
| 6 | P1 | `caution` classification was dead metadata (only `dangerous` blocked); caution reasons never shown | `classifyBashCommand` → tool-batch plan `cautionReason`; `onCaution` audit/log (`BASH_CAUTION`); warning printed by `askPermission` before cache/auto/delegate/TTY paths; test |
| 7 | P1 | Provider API keys/tokens inherited by child bash/search/git processes; secret outputs redacted only in some tools | `shellEnv()` strips `*_API_KEY/*_TOKEN/*_SECRET/*_PASSWORD` env vars from child tools; search/grep/git outputs redacted (bash already redacted stdout/stderr); tests |
| 8 | P1 | `while(true)` had only soft gates; no step/wall-clock/turn-token cap; no explicit LLM timeout (SDK defaults; SDK retries) | `runtime/turn-limits.ts`: defaults max 40 steps, 15 min wall, 300k tokens, 180s per LLM call; env overrides `OUROBOROS_MAX_STEPS`, `OUROBOROS_TURN_TIMEOUT_MS`, `OUROBOROS_TURN_MAX_TOKENS`, `OUROBOROS_LLM_TIMEOUT_MS`; `TURN_LIMIT_EXCEEDED` event; per-call `AbortSignal.any` timeout; provider `maxRetries: 0`; tests |
| 9 | P2 | `iconv-lite` used via `require()` in ESM and undeclared; effectively always threw | Node built-in `TextDecoder("gbk")`; test |
| 10 | P2 | stale `dist/` made `npm start` run pre-refactor code; unused deps `adm-zip/docx/pptxgenjs`; permanently skipped `subtask-notice.test.ts` (9 tsc errors) | `start` = `tsx src/repl.ts`; stale `dist/` removed; unused deps uninstalled (`figlet` retained — dynamically imported in bootstrap); obsolete N/A spec removed |

## Open findings — next security batches

| Severity | Seam | Planned fix |
|---|---|---|
| P1 | `curl`/`webfetch` SSRF filter is substring-based (`localhost`, `127.0.0.1`, `169.254.169.254`); bypassable with `[::1]`, `127.0.0.2`, decimal IPs, redirects/DNS rebinding; network tools are `dangerous:false` | URL parse + DNS/IP classification (all resolved addresses), redirect re-validation or no auto-redirect, explicit egress policy; permission/allowlist for `curl`; tests |
| P1 | Skill installer/loader joins raw `skillName` into paths (`load_skill`, `/install`, `uninstall`/`update`); traversal/writes outside install dir possible | strict skill-name validation (`^[a-z0-9][a-z0-9._-]*$`, no separators/`..`), canonical containment assertion; tests |
| P1 | MCP-registered tools all `dangerous:false`, no per-server trust/permission policy | default dangerous + server allowlist/approval; explicit trust config |
| P1 | `docker` args still interpolated into shell (tool is `dangerous:true` and prompts, but approved calls remain injectable) | argv tokenization/allowlist or block args with shell metacharacters; tests |
| P1 | Tests not typechecked (`tsconfig` includes only `src`); probe with a test tsconfig showed remaining test type errors (groups/session-persistence) | separate `tsconfig.tests.json` + CI `typecheck:tests`, fix errors, no permanent `test.skip` |
| P1 | RuntimeState remains one 83-field module singleton with 36 `any` fields and 22 `undefined as any` defaults; reset helpers remain | Phase 5c: split by domain, real service types, bootstrap-constructed injected context, remove `undefined as any`, fresh-state tests |
| P2 | Dead exports / zero-reference modules (~119/7/780 claimed; not yet independently verified) | knip/ts-prune baseline, review dynamic/public entries, clean up; advisory CI check |
| P2 | Caution is advisory under explicit `bypass`/auto modes (logged + audited, not blocked); `>` redirection makes caution noisy | product decision on hard-block semantics; refine CAUTION_PATTERNS; surface caution in desktop delegate prompt |
| P2 | Broad `.env`/secret read paths other than redacted outputs; redaction patterns are finite | secret scanning, deny-by-default secret files or explicit prompt; revisit threat model |

## Verification (v1.4.0)

- `tests2`: 440 tests / 435 pass / 5 skip / 0 fail; `tests/`: 15/15; `tsc --noEmit` clean.
- `test:soak`: 120 turns + 20 group cycles pass.
- Coverage: 77.73% lines / 75.13% branches / 74.13% functions; 21 module gates pass (`runtime/turn-limits.ts`, `security/paths.ts` added).
- `test:mutation`: 11/11 killed.
- New regression tests: `tests2/security-seams.test.ts` (6), `tests2/turn-limits.test.ts` (5), plus a tool-batch caution test.
