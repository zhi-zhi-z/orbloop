# Security seam audit — 2026-12-20 (post v1.3.0)

Scope: built-in tool execution, workspace path guards, bash classifier, secrets,
network tools, LLM loop limits, test/build hygiene. This is a focused audit, not a
third-party penetration test.

> **v1.5.0 update**: SSRF egress, skill-name traversal, MCP trust default, docker argv,
> notify tests, search ReDoS guard, test typecheck and RuntimeState 5c are now closed —
> see "Batch 2 (v1.5.0)" at the end. Remaining open: dead-code cleanup, caution
> bypass policy, finite secret-redaction coverage, and the RuntimeState singleton /
> reset-helper compatibility layer.

## Fixed in v1.4.0

| # | Severity | Seam | Fix |
|---|---|---|---|
| 1 | P0 | `USER_INPUT` logged twice per turn (`repl.ts` L1075–1076; introduced by Phase 2 prompt extraction, shipped in v1.3.0) | removed duplicate; transcript test asserts exactly one event per turn |
| 2 | P0 | Workspace guards were lexical: junction/symlink inside workspace allowed reading/writing outside (confirmed with a junction probe); `.git/.orbloop/.claude/.env` were writable and `.GIT` bypassed `rm` denyPaths | `canonicalPath()` uses `realpathSync.native` + nearest-existing-ancestor resolution for all containment/system checks; protected-write/delete rules (case-insensitive, canonical) including workspace root and `node_modules`; tests |
| 3 | P0 | `orbloop:git` was labelled read-only but interpolated `args` into a shell and had an incomplete write-op blocklist (`branch`, `config`, `show --output`, `-c`, etc. reachable; available to autonomous/responder/worker) | `execFileSync` argv only, no shell; subcommand allowlist (status/diff/log/show/branch); per-subcommand flag allowlist, value validation, branch list-only, `--` handling; tests |
| 4 | P0 | `search` / `grep` / `find` interpolated model-controlled pattern/path into shell (`rg`/`grep`/`find` tiers) while marked `dangerous:false` and available to autonomous/responder/worker | pure-Node search/grep/find walkers; no shell interpolation; output redaction; tests |
| 5 | P0 | `notify` interpolated message into PowerShell/osascript/notify-send shell commands (`dangerous:false`, autonomous/responder allowlisted) | `execFileSync` argv on Unix; PowerShell receives message via `ORBLOOP_NOTIFY_MSG` env var, never in script text |
| 6 | P1 | `caution` classification was dead metadata (only `dangerous` blocked); caution reasons never shown | `classifyBashCommand` → tool-batch plan `cautionReason`; `onCaution` audit/log (`BASH_CAUTION`); warning printed by `askPermission` before cache/auto/delegate/TTY paths; test |
| 7 | P1 | Provider API keys/tokens inherited by child bash/search/git processes; secret outputs redacted only in some tools | `shellEnv()` strips `*_API_KEY/*_TOKEN/*_SECRET/*_PASSWORD` env vars from child tools; search/grep/git outputs redacted (bash already redacted stdout/stderr); tests |
| 8 | P1 | `while(true)` had only soft gates; no step/wall-clock/turn-token cap; no explicit LLM timeout (SDK defaults; SDK retries) | `runtime/turn-limits.ts`: defaults max 40 steps, 15 min wall, 300k tokens, 180s per LLM call; env overrides `ORBLOOP_MAX_STEPS`, `ORBLOOP_TURN_TIMEOUT_MS`, `ORBLOOP_TURN_MAX_TOKENS`, `ORBLOOP_LLM_TIMEOUT_MS`; `TURN_LIMIT_EXCEEDED` event; per-call `AbortSignal.any` timeout; provider `maxRetries: 0`; tests |
| 9 | P2 | `iconv-lite` used via `require()` in ESM and undeclared; effectively always threw | Node built-in `TextDecoder("gbk")`; test |
| 10 | P2 | stale `dist/` made `npm start` run pre-refactor code; unused deps `adm-zip/docx/pptxgenjs`; permanently skipped `subtask-notice.test.ts` (9 tsc errors) | `start` = `tsx src/repl.ts`; stale `dist/` removed; unused deps uninstalled (`figlet` was kept at the time — dynamically imported in bootstrap — and removed in v1.25.14 when the banner became two lines of text); obsolete N/A spec removed |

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
- New regression tests: `tests2/security-seams.test.ts` (5), `tests2/turn-limits.test.ts` (5), plus a tool-batch caution test.

## Batch 2 (v1.5.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | `curl`/`webfetch` SSRF substring filter bypasses; network tools unpermissioned | New `security/egress.ts`: URL protocol/credential checks, IPv4/IPv6 special-range classification (loopback/private/link-local/ULA/multicast/documentation/NAT64/6to4), DNS lookup of all addresses (fail closed), redirect revalidation with manual redirect loop, response caps. `curl` is now `dangerous:true`; `webfetch` uses validated GET; headers cannot override Host. Tests cover encoded loopback (`2130706433`, `0x7f000001`, `0177.0.0.1`), `[::1]`, `[::ffff:127.0.0.1]`, metadata, redirects code path. |
| P1 | Skill installer/loader path traversal (`../`, separators, bad repo) | `isValidSkillName` allowlist + repo allowlist; enforced in `installFromGitHub`, `installFromLocal`, `loadMeta`, `loadFullContent`, `uninstall`, `update`; tests include outside `SKILL.md` non-disclosure and invalid names never reaching fetcher. |
| P1 | MCP tools all `dangerous:false` | `McpServerConfig.trusted?: boolean` (default false); `mcpToolDangerous()` returns true unless explicitly trusted; tool registration uses it; startup log shows trust label; unit test. |
| P1 | `docker` args still shell-interpolated | argv-only `execFileSync`, subcommand allowlist (ps/logs/build/images/inspect/version/info; run/exec/compose blocked), tokenization with control-char rejection; injection test. |
| P2 | `notify` had no independent test | Pure `buildNotifyPlan()` (Windows env `ORBLOOP_NOTIFY_MSG`, macOS escaped AppleScript argv, Linux argv) + test asserting message never appears in script args. |
| P2 | Pure-Node search/grep lost external timeout → model regex ReDoS | `unsafeRegexReason()` (400-char cap, nested-quantifier and repeated-wildcard guards) applied to `search`/`grep`; unit + tool test. |
| P1 | Tests excluded from typecheck; `subtask-notice` removed but 28 other test type errors remained | Added `tsconfig.tests.json`; `npm run typecheck` now runs both `tsc --noEmit` and `tsc -p tsconfig.tests.json`; fixed 28 errors across 12 files (non-null spawn tickets, OrbloopEvent typing, N/A scout expect-error, event type, etc.); CI's existing `npm run typecheck` now covers tests. |
| P1 | RuntimeState 83-field object, 36 `any` fields, 22 `undefined as any` | Phase 5c: state split into Conversation/Loop/Permission/Accounting/Identity domains (37 fields) + `services` (46 typed service fields); only 1 `any` service field (`engineSink` callback) remains; **0 `undefined as any`**; 334 repl + 49 slash + 13 test refs moved to `runtimeState.services.*`; `ReadyRuntimeState` / `ReadyRuntimeServices` contract + single documented boundary cast; fresh-state/domain tests. |

## Still open after v1.5.0

- Dead-code cleanup: configured knip baseline is **6 unused files (701 lines) / 45 unused exports** (see [dead-code-baseline-2026-12-20.md](dead-code-baseline-2026-12-20.md)); no deletions yet — review public/dynamic entries first, then advisory CI.
- Caution under explicit `bypass`/auto remains advisory (logged + `BASH_CAUTION` + prompt warning, not blocked); `>` redirection makes caution noisy; decide hard-block policy / refine patterns.
- RuntimeState is still a module-level singleton filled by `bootstrap()`; `ReadyRuntimeState` boundary cast documents the invariant, and reset helpers remain. Full constructor/context DI threading is not done.
- Secret redaction is pattern-based; `.env`-like content via unusual formats or non-redacted tools may leak; revisit secret-file deny policy.
- DNS rebinding between validation and fetch is reduced but not fully pinned (no custom pinned-dns dispatcher); redirect hops are revalidated.
- Dead-code numbers vs earlier user claim (119/7/780): configured baseline differs (45/6/701); configuration-dependent.

## Verification (v1.5.0)

- `tests2`: 449 tests / 444 pass / 5 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` (src + tests) clean.
- `test:soak`: 120 turns + 20 group cycles pass.
- Coverage: 78.13% lines / 74.82% branches / 74.59% functions; **24** module gates pass (added `security/egress.ts`, `mcp/policy.ts`, `cli/skill-installer.ts`).
- `test:mutation`: 11/11 killed.
- New/updated tests: `tests2/security-p1.test.ts` (7), runtime-state Phase 5c checks (+2), golden fixture refreshed for the intentional docker tool-description change.

## Batch 3 (v1.6.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Dead code/export drift (6 unused files / 45 value exports / 120 type exports baseline) | Deleted 6 unused files (701 lines); removed unused value/type exports; removed `@types/figlet`; checked-in `knip.json`, `npm run dead:check` and advisory CI step; **dead:check = 0**. See [dead-code-baseline-2026-12-20.md](dead-code-baseline-2026-12-20.md). |
| P1 | Caution only advisory + `>` redirection made every write caution | Refined `CAUTION_PATTERNS`: redirects are safe again; publish/deprecate, docker rm/prune, recursive `rm -rf`, `git clean -f*`, `git branch -D` are caution. New `security.cautionPolicy` (`confirm` default / `warn` / `block`, env `ORBLOOP_CAUTION_POLICY`); `confirm` requires explicit approval even under bypass/accept-edits/cache and non-TTY denies; `warn` restores old bypass semantics; `block` hard-denies. Tests: policy defaults/env, classification and bypass integration. |
| P2 | DNS rebinding between `validateOutboundUrl` and fetch | `safeFetchText` now uses a pinned `http`/`https` request to the validated IP (custom `lookup`), no second DNS answer can redirect the connection; redirect hops revalidate and re-pin; `Accept-Encoding: identity`; byte cap. Egress tests assert pinned address is returned. |

## Still open after v1.6.0

- RuntimeState is still a module-level singleton filled by `bootstrap()` (ReadyRuntimeState boundary cast); full constructor/context DI threading and reset-helper removal not done.
- Error classification/recovery/backoff remains in `queryLoop`; extraction not done.
- Secret-file policy: redaction is pattern-based; `.env`-like files remain readable through tools (redacted where patterns match); no deny-by-default secret file policy.
- TLS/certificate details of the pinned request rely on Node defaults; no explicit pinned-IP certificate pinning; redirect count capped at 5.
- Remaining 5 N/A skips (scout / task-tree / workflow pitfalls); dead:check advisory, not blocking yet.

## Verification (v1.6.0)

- `tests2`: 454 tests / 449 pass / 5 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` (src + tests) clean; `npm run dead:check` = 0.
- `test:soak`: 120 turns + 20 group cycles pass.
- Coverage: 78.30% lines / 74.80% branches / 74.90% functions; **25** module gates pass (`security/caution-policy.ts` added); mutation 11/11 killed; pinned-DNS tests added (`tests2/security-p1.test.ts` 8 tests).

## Batch 4 (v1.7.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Error classification/recovery/backoff inline in `queryLoop` | Extracted `src/runtime/model-recovery.ts` (107 lines): classify → root cause → fatal auth/balance → context rollback/compress → transient exponential backoff (1s/2s/4s) → content strategy switch → max-3 failure memory + telemetry. `queryLoop` catch only delegates; 452→398 lines. Unit tests: 4 (`model-recovery.test.ts`); coverage 100/93.54/100. |
| P1 | Secret-like files readable through file tools (`.env`, keys, credentials) | `src/security/secrets.ts`: classify `.env` (docs-suffixed examples allowed), `*.pem/key/p12/pfx/jks`, `id_rsa*`, `.npmrc/.pypirc/.netrc`, `credentials`, `secrets.*`, `.ssh/.aws/.kube`; `guardRead` + grep/search walker deny by default; `security.allowSecretReads` / `ORBLOOP_ALLOW_SECRET_READS=1` opt-in (reads still redacted); tests updated. |
| P2 | dead:check only advisory | Now a **blocking** CI step (`npm run dead:check` = 0 with 27 modules / new files included). |

## Still open after v1.7.0

- RuntimeState remains a composition-root-owned process singleton filled by `bootstrap()` (ReadyRuntimeState boundary cast); full per-instance DI threading and reset-helper removal not done.
- 5 explicit N/A skips (scout / task-tree / workflow pitfalls).
- Secret reads via shell remain redaction-based (file tools are deny-by-default); non-standard secret formats may evade the pattern-based redactor.
- DNS/TLS uses Node defaults with pinned validated IP; no explicit certificate pinning; redirects capped at 5.

## Verification (v1.7.0)

- `tests2`: 458 tests / 453 pass / 5 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking CI).
- Coverage: 78.48% lines / 75.04% branches / 75.02% functions; **27** module gates; mutation 11/11; soak 120+20 pass.

## Batch 5 (v1.8.0) — closed

- **State module purity**: removed `runtimeState` singleton and `resetRuntimeState()` from `src/runtime/state.ts` (now pure factory/types; 330 lines; 100/100/100). Live instance is owned by the `repl.ts` composition root; test seam exposes `state()` / `resetRuntimeState()`; runtime-state tests no longer import a state-module singleton.
- **Zero skipped tests**: deleted the remaining 5 N/A `test.skip` cases (3 scout subtasks, 1 scout replay, 1 workflow pitfalls); `tests2` is 453/453/0 skip/0 fail.

## Still open after v1.8.0

- `repl.ts` still holds one process-level live `runtimeState` closed over by its functions; full per-instance DI threading (constructor/context injection through all runtime helpers) is not done.
- Seam reset helpers (`resetHistory`, `resetAutonomyState`, `resetAskState`, `resetRuntimeState`) remain as test-compatibility wrappers.
- Secret reads via shell remain redaction-based; non-standard secret formats may evade; DNS/TLS uses Node defaults with pinned validated IP.

## Verification (v1.8.0)

- `tests2`: 453 tests / 453 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: 78.48% lines / 75.04% branches / 75.04% functions; 27 module gates; mutation 11/11.

## Batch 6 (v1.9.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P0 | WeChat second ReAct loop: no signal/timeout, direct `toolExecutor.execute`, classifier null → bash ran | New `wechat/headless-loop.ts` + `headless-policy.ts`: read-only allowlist (no bash/write/edit/rm/mkdir/docker/db/curl/github), schema filtered + hard allowlist re-check before execute, provider `AbortSignal` + per-call timeout (120s), wall 300s, max 5 turns, 120k tokens; wechat-bot thin read-only entry. Tests: bash never reaches executor, schema excludes it, timeout aborts in 40ms. Residual: separate read-only loop (full shared runtime for writes not done). |
| P0 | Windows/PowerShell/cmd destructive commands classified safe | Expanded BashSandbox dangerous patterns: Remove-Item/ri/rd recursive force; del/erase /f /s /q on roots; system/user targets; chmod 777/-R 777; credential moves/copies; base64→shell; curl/wget/irm→shell; irm→iex; Invoke-Expression; EncodedCommand; FromBase64String; icacls/takeown/attrib; Windows recursive delete caution. Tests: 5 reported + 20 variants dangerous, benign controls safe/caution. Residual: still denylist, no central fail-closed gate for null classifier. |
| P1 | `abort-signal.test.ts` fixed-80ms race (`requests 0 !== 1`) | Await server `requestSeen` promise (3s guard) before abort; assert request count before abort. Stress: abort test 5× pass, full tests2 460/460 twice. |
| P1 | Group policy write silently swallowed (seen as full-run flake: `allowAutonomousDangerous` false after set) | `groups.writeGroup` retries rename 6×(25ms) and throws on persistent failure instead of empty catch; full runs stable. |

## Still open after v1.9.0

- **WeChat shared runtime**: read-only allowlist contains the RCE surface, but WeChat still has its own loop; write-capable/shared runtime (ToolBatch/permission/cost) not wired. Do not re-enable writes until that is done.
- **Classifier completeness**: patterns are still a denylist; no universal fail-closed gate when classifier is null across all entrypoints; OS-level sandboxing is the real boundary. Variable/encoding obfuscation beyond covered forms can evade.
- **rewind durability**: still memory-only + append audit, no transcript truncation/barrier and no file snapshots.
- **Cost cap**: only step/wall/token limits; no pricing/cost budget.
- **withFileLock**: still fail-open on acquisition failure (TTL may steal live locks).
- **Empty catches**: 234 AST-count empty catch clauses (repl 69, archive 20, storage 10); critical persistence paths still silent except group write fixed.
- **Config keys/cwd**: `toolAliases`, `contextMerge`, `virtualization.bash.timeoutMs` unread; `BashSandbox` still constructed from `process.cwd()`.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.9.0)

- `tests2`: 460 tests / 460 pass / 0 skip / 0 fail (two consecutive full runs); `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: 78.56% lines / 74.87% branches / 75.16% functions; **29** module gates; mutation 11/11; abort-signal 5× stable.

## Batch 7 (v1.10.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | `withFileLock` failed open and TTL could steal live locks | Strict default: acquisition failure throws `FileLockError`, critical section not run; explicit `bestEffort:true` opt-in; owner `{pid,host,token,acquiredAt}`; same-host live pid never stolen by TTL; release only own token. Tests: strict/live/ttl/bestEffort/token + old stale/serial. |
| P1 | No cost ceiling (only step/wall/token) | `runtime/cost.ts` + `cost` config: per-model pricing, conservative fallback, maxTurnUsd 1 / maxSessionUsd 10 / maxDailyUsd 25 (env override); queryLoop accumulates prompt/completion/cache cost and stops before tools/next call; `persistentUsage.cost` persists and daily bucket rolls; `TURN_LIMIT_EXCEEDED` includes costUsd. Tests: math/cache/env/day rollover/queryLoop stop. Residual: planning estimates; override prices for exactness. |
| P1 | Config keys unread; bashSandbox cwd fixed at process.cwd | `toolAliases` applied in `resolveToolFqn`; `virtualization.bash.enabled` blocks bash; `bash.timeoutMs` default; bash cwd + `BashSandbox` root follow selected workspace and rebuild on `workspace_set`; dead `contextMerge` + orphaned `src/types/context.ts` removed. Tests: alias/disabled/cwd. |

## Still open after v1.10.0

- **rewind durability**: still memory-only + audit append; no transcript boundary/truncate and no file snapshots.
- **Empty catches**: ~234 AST-count empty catch clauses; only group write/lock paths improved; critical archive/storage/checkpoint/indexer failure reporting not yet addressed.
- **WeChat full shared runtime**: read-only allowlist contains the RCE; still separate loop; no shared ToolBatch/cost/permission for writes.
- **Classifier central fail-closed** and complete Windows/PowerShell parsing; OS sandboxing is the real boundary.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.10.0)

- `tests2`: 469 tests / 469 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: 78.73% lines / 75.21% branches / 75.43% functions; **31** module gates; mutation 11/11.

## Batch 8 (v1.11.0) — closed

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Rewind was memory-only; transcript kept post-checkpoint turns and returned after restart; no file rollback | `CheckpointData.transcriptLineCount`; `/checkpoint` + desktop pass transcript count; `TranscriptWriter.truncateTo(n)` temp+rename/reopen/reset count; `rewindTo` truncates before rewind audit event → `resumeSession` replays only pre-checkpoint turns + marker; legacy checkpoints return `durable:false` + warning; `filesRestored:0`, `modifiedFiles`, explicit files-NOT-restored warning surfaced in `/rewind` and `engineRewind`. Tests: durable truncation + resume no resurrection; legacy no truncate/warn; files warning. |

## Still open after v1.11.0

- **Empty catches**: ~234 AST-count empty catch clauses (repl 69, archive 20, storage 10); critical persistence/indexer failure reporting not yet systematically fixed.
- **WeChat full shared runtime**: read-only allowlist fixed; still separate loop, no shared ToolBatch/cost/permission for writes.
- **Classifier central fail-closed** + complete Windows/PowerShell parsing; OS sandboxing is the real boundary.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.11.0)

- `tests2`: 471 tests / 471 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: 78.77% lines / 75.20% branches / 75.45% functions; **32** module gates; mutation 11/11.

## Batch 9 (v1.12.0) — partial (empty-catch critical paths + central gate)

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Memory write/tombstone failures swallowed (`catch {}`) → facts could vanish/resurrect while callers see success | `MemoryStorage.writeIds` throws; `writeEntities` throws `failed to persist <path>` if tmp+rename and direct fallback both fail; test unwritable tier → throws. Indexer's stray ESM `require("node:fs")` replaced by import (cache invalidation works). |
| P1 | `ToolExecutor` could run bash with classifier null (new entrypoint forgetting bootstrap) | `isBashClassifierConfigured()`; executor returns `BLOCKED: bash classifier not initialized (fail-closed)` for `orbloop:bash`; test null→blocked, wired→runs. Direct `builtinTools[].execute` test path still bypasses (production path is executor). |
| Process | 238 empty catches with no guard against growth | `scripts/check-empty-catches.mjs` AST count + baseline 238; `npm run audit:catches`; CI step (test.yml). Top: repl 70, archive 20, tool-batch 9, storage 8, skill-installer 7, indexer 7, session-gc 6. |

## Still open after v1.12.0

- **Empty catches beyond critical writes**: 238 remain (archive 20, session-gc 6, indexer 7, repl 70, tool-batch 9, etc.); policy/reporting per module not yet done. Ratchet blocks growth only.
- **WeChat full shared runtime**: read-only allowlist fixed; still separate loop, no shared ToolBatch/cost/permission for writes.
- **Classifier**: central executor gate added, but parsing remains denylist; no OS sandbox boundary; direct builtin execution bypass.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.12.0)

- `tests2`: 473 tests / 473 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 238); soak 120+20 pass.
- Coverage: 78.80% lines / 75.22% branches / 75.66% functions; **34** module gates; mutation 11/11.

## Batch 10 (v1.13.0) — empty-catch policy wave 2

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Non-fatal archive/GC/indexer/memory-read failures silently dropped (41 empty catches) | `util/error-report.ts`: reportError records last 200 + `[orbloop:error]` stderr; ENOENT ignored; quiet env; tests. AST-guided instrumentation: archive 20, session-gc 6, project-indexer 7, memory/storage 8. Empty-catch count 238→198; ratchet baseline lowered to 198 (blocking in CI). Behavior remains non-fatal for generated mirrors/GC/index, but observable. |

## Still open after v1.13.0

- **Empty catches**: 198 remain — repl 70, tool-batch 9, skill-installer 7, builtin-tools 6, file-lock 5, engine 5, transcript 5, etc. Not all are expected-best-effort; classification/reduction continues.
- **WeChat full shared runtime**: read-only allowlist fixed; still separate loop, no shared ToolBatch/cost/permission for writes.
- **Classifier**: central executor gate added; parsing remains denylist; OS sandbox boundary not implemented.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.13.0)

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 198); soak 120+20 pass.
- Coverage: 78.83% lines / 75.31% branches / 75.58% functions; **35** module gates; mutation 11/11.

## Batch 11 (v1.14.0) — empty-catch policy wave 3

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | 198 silent catches remained outside archive/GC/storage | Instrumented 138 empty catches across all non-repl `src` modules + 11 persistence-related repl catches with `reportError`. Kept 6 deliberately benign silent: shell-harness reg.exe probes (normal absent key), file-lock cleanup/legacy JSON parse (acquire errors still throw). Empty-catch count **198→66** (59 repl, 5 file-lock, 1 shell-harness, 1 error-report self-guard); ratchet baseline 66. Full-suite noise check: 12 error lines total. |

## Still open after v1.14.0

- **Empty catches**: 66 remain — repl UI/optional 59, file-lock expected-cleanup 5, shell-harness expected probe 1, error-report self-guard 1. Deliberately retained; no silent persistence-critical paths known (memory write, lock acquire, transcript/rewind throw/report).
- **WeChat full shared runtime**: read-only allowlist fixed; still separate loop, no shared ToolBatch/cost/permission for writes.
- **Classifier**: central executor gate added; parsing remains denylist; OS sandbox boundary not implemented.
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.14.0)

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: 78.88% lines / 75.31% branches / 75.58% functions; **35** module gates; mutation 11/11.

## Batch 12 (v1.15.0) — WeChat shared runtime (custom loop deleted)

| Severity | Seam | Fix / evidence |
|---|---|---|
| P0 residual | WeChat still ran its own ReAct/tool loop (read-only allowlist, but no shared ToolBatch/permission/caution/cost/transcript/classifier) | `wechat/shared-runtime.ts` boots the shared `repl.bootstrap()` in `ORBLOOP_ENGINE=1` (no banner/update/autostart) and calls `handle.query` — shared queryLoop/ToolBatch/permission/classifier/turn+cost limits/transcript/telemetry. `wechat-bot.ts` is a thin server entry. Deleted `wechat/headless-loop.ts` + old loop tests. |
| P0 residual | Allowlist only in deleted loop; shared runtime would expose all tools | `security/headless-policy.ts` installed before bootstrap; enforced in `repl.mkTools` (schema) and `ToolExecutor.execute` (central gate); bootstrap failure clears allowlist. Tests: allowlist read-only, shared handle query/session/abort, bootstrap-missing/exception cleanup, central block of registered bash. |

## Still open after v1.15.0

- **WeChat write capability** remains intentionally disabled (read-only allowlist). Full shared runtime is wired, but enabling writes would need an explicit unattended permission/approval policy; real `bootstrap()` path requires API key and is not exercised in CI (tests inject fake handle).
- **Classifier**: central executor gate + headless gate; parsing is still denylist; OS sandbox boundary not implemented.
- **Empty catches**: 66 remain (59 repl UI/optional, 5 file-lock expected cleanup, 1 shell-harness probe, 1 error-report self-guard).
- RuntimeState full per-instance DI + seam reset helpers; shell secret reads/redaction breadth; TLS certificate pinning.

## Verification (v1.15.0)

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: 78.84% lines / 75.43% branches / 75.65% functions; **36** module gates; mutation 11/11.

## Batch 13 (v1.16.0) — shared secret redaction breadth

| Severity | Seam | Fix / evidence |
|---|---|---|
| P2 | Redaction only covered `.env`/sk-/ghp_/Bearer; AWS/GitHub fine-grained/Slack/Google/Stripe/npm/JWT/Basic/URL creds/JSON key names/PEM gaps; duplicate dead redactor in filesystem | New `security/redact.ts` shared by read/grep/bash; PEM full/truncated, AWS IDs, gh[pousr]/github_pat_, xox*, AIza, Stripe, npm_, JWT, Basic, URL user:pass, quoted/JSON secret keys, aws_secret_access_key/client_secret; normal config preserved. Tests `secret-redaction-breadth.test.ts` (helper + read integration); dead filesystem block removed; mutation redaction target updated and 11/11. |

## Still open after v1.16.0

- **Classifier**: central executor/headless gates; parsing remains denylist; OS sandbox boundary not implemented.
- **RuntimeState** full per-instance DI + seam reset helpers.
- **TLS certificate pinning** (still default platform CA only; no explicit pinning option).
- Empty catches: 66 remain (59 repl optional/UI, 5 file-lock expected cleanup, 1 shell-harness probe, 1 error-report self-guard).
- WeChat write capability intentionally disabled; enabling needs an unattended approval policy.

## Verification (v1.16.0)

- `tests2`: 476 tests / 476 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: 78.77% lines / 75.36% branches / 75.79% functions; **37** module gates; mutation 11/11.

## Batch 14 (v1.17.0) — first-priority verification/closure

| Severity | Seam | Fix / evidence |
|---|---|---|
| Verification gap | Real WeChat shared-runtime path never exercised (v1.15 tested fake handle only) | New `wechat-shared-e2e.test.ts`: real child `bootstrap()` + local OpenAI-compatible SSE stub (temp home/workspace, isolated env). Bash excluded from schema and marker not written; allowed read executes through ToolBatch and body reaches follow-up; real transcript persisted. Found/fixed: remaining ESM `require("node:fs")` in project indexer; git branch/log stderr noise on non-git workspace; engine-mode import notice now suppressed for embedded host via ORBLOOP_EMBEDDED=1. |
| P1 | `allowAutonomousDangerous` existed only as a stored toggle; permissionMode=bypass auto-allowed dangerous tools on autonomous turns | `runToolBatch`: autonomous + dangerous is hard-denied unless `groupAllowsAutoDangerous(myGroupContext)` (lead + group opt-in); bypass does not auto-approve; tests cover missing policy, member, lead+opt-in. `allowAutonomousCreate` documented reserved/no-op (no autonomous create tool). Worker schema test proves dangerous write/edit/bash/rm excluded. |
| P1 recovery | Rewind truncated transcript irreversibly (no backup) | `TranscriptWriter.truncateTo` backs up full pre-rewind transcript (`transcript.jsonl.rewind-*.bak`, newest 5 retained; backup failure throws before truncate); `transcriptBackupPath` returned by rewind/engine and printed by `/rewind`; tests for content + retention bound. |

## Still open after v1.17.0 (deferred; no pending P0/P1 known)

- **Classifier**: denylist parsing + central/headless gates; OS sandbox is a separate design/project, not scheduled.
- **RuntimeState** full per-instance DI + seam helpers: only if multi-instance-per-process becomes a requirement.
- **TLS**: default CA verification; optional custom CA / pinning not implemented (static pinning not recommended as default).
- Empty catches: 66 retained (59 repl UI/optional, 5 file-lock expected cleanup, 1 shell-harness probe, 1 error-report guard).
- WeChat write capability intentionally off (read-only allowlist); enabling needs an unattended approval policy.
- Stabilization recommendation: pause new security releases until new evidence/regression or a concrete feature need.

## Verification (v1.17.0)

- `tests2`: 481 tests / 481 pass / 0 skip / 0 fail (includes real-bootstrap WeChat E2E); `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: 79.57% lines / 75.51% branches / 76.47% functions; **38** module gates; mutation 11/11.

## Batch 15 (v1.18.0) — path-aware command actions + snapshot performance

| Severity | Seam | Fix / evidence |
|---|---|---|
| P1 | Recursive delete risk was purely textual: `rm -rf ./build` and `rm -rf ~/foo` both caution; outside/home targets not escalated | New `security/command-actions.ts` action table: tokenizer + segment chains + wrappers (`bash -c`, `cmd /c`, `powershell -Command`, sudo/env/nice/timeout, xargs, find -delete/-exec rm), `cd` tracking, `~`/`$HOME`/`%USERPROFILE%`/`$env:USERPROFILE`, glob base. Recursive delete inside workspace/explicit allowed root = caution; home/outside/system/sensitive/unresolved = dangerous. Regex remains monotonic floor; generic PowerShell-force/`rd /s`/absolute-path rm patterns refined so inside deletes stay caution while system/root remains hard-dangerous. cwd threaded from bash tool → classifier → tool-batch. Tests cover cwd-sensitive, wrappers, unresolved fail-closed, write-intent. |
| P1 perf | SnapshotDirTree ~220ms per scan (user 1.4s), two scans blocking per bash; gate coarse (`npm test`, `node -e`, any `>` snapshot) | Hoisted canonical root + workspace/allowed roots; per-file lexical prefix vs system blocks instead of 3–4 realpath calls. Local 475 entries: 216–235ms → 16–22ms/scan. Fixed snapshot/classifier cwd mismatch (bashCwd = selected workspace, not process.cwd). `commandMayWrite` now uses shared semantic write-intent: skips npm test/lint/typecheck, tsc --noEmit, git status, echo, quoted `>`, mkdir, rm, ffprobe, versions; scans builds/unknown scripts/installs/git checkout/interpreters/producers/redirects. Single post-scan (mtime) deferred pending re-measure. |

## Still open after v1.18.0 (deferred; no pending P0/P1 known)

- Post-scan by mtime only if hoisted two-scan remains too slow on target machines; known blind spots: mtime-preserving `mv`/`cp -p`/tar/unzip/rsync, timestamp granularity/skew, concurrent writers.
- Classifier is still denylist + focused action table; full shell/PowerShell grammar and OS sandbox remain a separate project.
- RuntimeState per-instance DI; TLS custom CA/pinning; 59 repl optional catches; WeChat write opt-in.

## Verification (v1.18.0)

- `tests2`: 485 tests / 485 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: 79.85% lines / 75.74% branches / 76.88% functions; **39** module gates; mutation 11/11.

## Batch 16 (v1.19.0) — snapshot remainder, JIT secret persistence, CI Linux/PR coverage

| Item | Resolution |
|---|---|
| Snapshot still ~300ms sync per write command (user re-measure) | `commandSnapshotMode`: known-output simple commands (redirects/cp/mv/touch/ffmpeg) skip scan (registerBashCommand records outputs); opaque writers (node/python/npm run build/git checkout/sed -i/unknown redirect) do one async post-scan by `mtime >= start - 1.5s` (new-vs-edit by birthtime); mtime-preserving/unparsed commands (tar/unzip/zip/rsync/robocopy/copy-item, cp -p, globbed cp, subshell) do async before+after. `snapshotDirTreeAsync` uses withFileTypes + parallel lstat batches (~20–26ms local, non-blocking). Blind spots documented. |
| JIT secret regenerated per process; tokens died on restart; tokens.jsonl/engine config/.env modes open | New `util/private-files.ts` (writePrivateFile/appendPrivateFile, 0o600 + POSIX tighten). JIT secret persisted `permissions/jit-secret` 0o600 and reused; tokens.jsonl 0o600; one-shot never reloaded; revoke/consume audit records persist; env override still wins. Engine config.yaml/.env use writePrivateFile. Windows mode bits != ACL boundary (documented). Tests added. |
| CI judgement: Linux job? coverage gates on PR? | Both adopted. Windows PR job now runs `npm run test:coverage` (gates before merge; mutation/500 soak remain nightly). New ubuntu-latest job runs typecheck/dead/ratchet/legacy/tests2/soak. First Linux run exposed 3 cross-platform bugs fixed: POSIX bash abort/timeout killed only shell (now detached process-group `kill(-pid)`); Inbox rapid same-ms sends reordered (monotonic sentAt); Windows drive paths in command-actions on POSIX now fail closed outside. Platform-aware subtasks-security assertions; config-server TTL test accepts ECONNRESET under load. Linux job green. |

## Verification (v1.19.0)

- `tests2`: 489 tests / 489 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass; mutation 11/11.
- Coverage: 80.07% lines / 75.73% branches / 77.24% functions; **41** module gates; CI Windows coverage job + Linux job green.

## Batch 17 (v1.20.0) — structural refactors (behavior-preserving)

| Item | Resolution |
|---|---|
| `runtime/autonomy.ts` | Extracted seam/whitelist/poll/fingerprint/directive/tick into `createAutonomyController({state, engineMode, groups, gate?, budget?, pollMs?})`. No repl import; repl keeps shims + imports `AUTONOMOUS_TOOL_FQNS/NAMES`. `recentAsks`/`askBudget` (ask-tool loop guard) stay in repl. `engine.ts` unchanged. Direct DI unit test added. |
| `engine/api.ts` | Pure move of all `engine*` + `FilePreviewResult` + `readRangeFs` + `IMAGE_MIME/caps` + `EngineHandle`; signatures unchanged. `api → repl` runtime (runtimeState/saveSessionState/effectiveCoordCtxWin/createBashSandbox); repl imports `EngineHandle` type only; `engine.ts` imports split. `writeForkTranscript`/`archiveSessionData` from `session/persist.ts`. Typecheck + API smoke test confirm no cycle. |
| `session/persist.ts` | Leaves (`writeForkTranscript`, `archiveSessionData`), meta/usage (`stampOwnerMeta`, role/usage load/stamp/persist), and stateful (`saveSessionState`, `applyRunState`) extracted with state injected; no repl import/rendering. Repl keeps same-signature wrappers for `saveSessionState`/`applyRunState`/meta and owns "Saved"/todo rendering. |
| Size/coverage | repl 2931 → 2211 lines; repl coverage 61.94% → 64.85%. New gates: autonomy (80/65/80), persist (60/45/75), engine/api (45/45/30); **44** gates. Tests +3 → **492**. |

## Verification (v1.20.0)

- `tests2`: 492 tests / 492 pass / 0 skip / 0 fail; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) clean; soak 120+20 pass; mutation 11/11.
- Coverage: 80.35% lines / 75.89% branches / 78.14% functions; 44 module gates; CI Windows (coverage) + Linux jobs.

## Batch 18 (v1.20.1) — unused imports / dead exports / import gate

| Item | Resolution |
|---|---|
| Unused imports left by refactors + pre-existing | AST-assisted removal: 58 import declarations/specifiers across 24 files (incl. 3 test files). `tsc --noUnusedLocals` now reports 0 unused imports in src + tests. |
| Dead exports only kept alive by unused imports | Removed `stopConfigWatching` (never called), `sendMarkdown` (never called), unused `ToolOverride`; un-exported `LlmErrorKind` / `ProviderConfig` (still used internally as types). Removed dead `recentConversation` local in persist. |
| Regression prevention | New blocking `npm run audit:imports` (`scripts/check-unused-imports.mjs`) — TypeScript AST, src + tests, wired into Windows and Linux CI after typecheck. |
| Residual | `noUnusedLocals` still reports ~68 unused locals/parameters/dead functions; not enabled repo-wide (separate cleanup). |

## Verification (v1.20.1)

- `tests2`: 492 / 492 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: 80.36% lines / 75.88% branches / 78.27% functions; 44 module gates.

## Batch 19 (v1.21.0) — engine/persist regression nets, JIT cross-process, Windows ACL

| Item | Resolution |
|---|---|
| Engine API test gap | 10 real-integration tests: workspace set/get, checkpoint create/list/rewind (durable boundary/backup), clearHistory live/foreign/busy, fork transcript, memory CRUD, workflow YAML/reload, file preview text/binary/image/oversize/missing, translate stream/timeout/errors, JIT/instances/context/task tree. **Bug found/fixed**: `engineSetWorkspace("")` resolved to cwd and returned ok → empty/whitespace now rejected (`empty path`). Coverage 99.04/71.53/100; gate 90/65/95. |
| Persist test gap | 6 tests: meta owner/role/usage round-trip + malformed/missing tolerance, saveSessionState caps/failure isolation, applyRunState goal binding, writeForkTranscript events, archive backups. Coverage 100/74.64/100; gate 90/70/95. |
| JIT cross-process semantics | `validate`/`listActive` reload shared token store (tokens/revocations from other live engines visible without restart); `revoke` under `withFileLock` + refresh, audit append must succeed before in-memory delete, lock-busy fail-closed (no false success); one-shot remains process-local/never reloaded. Tests: cross-manager issuance/revoke + lock contention. JIT coverage 91.55/76.05/100. |
| Windows ACL gap | `writePrivateFile`/`appendPrivateFile` on Windows run `icacls /reset`, `/inheritance:r`, grant current-user SID + SYSTEM + Administrators; broad explicit/inherited ACEs (e.g. Users) removed; append re-hardens. Test verifies via SID-translated Get-Acl on windows-latest. private-files line gate 90→85 (each OS runner misses the other OS branch). |

## Verification (v1.21.0)

- `tests2`: 510 / 510 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: 81.91% lines / 75.91% branches / 80.43% functions; 44 gates; CI Windows coverage + Linux.

## Batch 20 (v1.22.0) — engine API context injection (remove api → repl edge)

| Item | Resolution |
|---|---|
| `engine/api.ts` runtime import of repl | Removed. `runtimeState` remains owned by repl (Phase 8: no state-module singleton); repl calls `configureEngineApi({ state, saveSessionState, effectiveCoordCtxWin, createBashSandbox })` at module init. api reads the injected context; throws clear error if unconfigured. |
| Thin helpers moved out | `effectiveCoordCtxWin(state)` → `runtime/coord-window.ts`; `createBashSandboxFor(workspaceRoot, dangerousCommands)` → `runtime/bash-sandbox-factory.ts`. repl keeps no-arg wrappers (`effectiveCoordCtxWin`, `createBashSandbox`, `saveSessionState`) so behavior/"Saved" output unchanged. |
| Dependency edge | `repl → engine/api` (configure + type EngineHandle); api → coord-window/bash-sandbox-factory/persist/etc; no runtime cycle. Static test asserts api source has no `../repl.js` import. Gates added for coord-window (95/90/95) and bash-sandbox-factory (85/60/90) → 46 gates. |
| Residual | Still a single composition-root-owned context, not per-instance EngineContext; intentionally did not create a `runtime/instance` module singleton (would regress Phase 8). |

## Verification (v1.22.0)

- `tests2`: 511 / 511 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: 81.94% lines / 75.94% branches / 80.53% functions; 46 gates; engine/api 99.08/71.42/100; repl 64.51% lines.

## Batch 21 (v1.23.0) — six review findings: MCP/inbox boundary, repl gate, global daily USD, engine.ts coverage, delete intent/diffs, docs drift

| Finding | Resolution |
|---|---|
| MCP output + peer inbox not sanitized | MCP results → `formatMcpToolOutput` (`sanitizeExternal("mcp:<server>")`); descriptions → `sanitizeMcpDescription`; thrown MCP errors also wrapped. Peer inbox wrapped once in `[UNTRUSTED (peer inbox)]…[/UNTRUSTED]` in prompt.ts; injection fingerprints flagged/stripped per mode. Tests: clean/injection/undefined/circular + static repl guard; inbox injection + budget regression. |
| repl.ts excluded while 53/65 silent catches live there | Added ratchet gate `src/repl.ts`: lines **60** / branches 65 / functions 70 (actual 66.30/74.32/86.23), raise-only. `coverage-gates.test.ts` asserts it is gated. |
| maxDailyUsd per-session → N×25 | New `runtime/daily-cost.ts` global `dataPath("cost","daily-usd.json")` with `withFileLock` + atomic rename; queryLoop syncs before checks, adds spend after each step, session meta dayUsd mirrors global; corrupt/lock failure falls back to stricter in-memory total. Tests: rollover, corruption, 4-process concurrency (no lost updates), cross-session queryLoop pre-call stop. Upgrade note: prior per-session dayUsd not migrated. |
| engine.ts absent from coverage (subprocess) | `isolatedProcessEnv` pins `NODE_V8_COVERAGE` absolute; engine E2Es exit cleanly (`exit`); new `engine-protocol-e2e.test.ts` drives the JSONL protocol (config/session/workspace/preview/files/memory/groups/kb/skills/workflows/query/checkpoint/rewind/fork/translate/git/config_set/clear/errors/exit). engine.ts = 77.88/42.17/70.58; gate 70/35/60. |
| rm/chmod/mkdir in READ_ONLY → rm writeIntent none | Removed deletes/chmod/chown from READ_ONLY; added delete/chmod/chown/xcopy verbs to WRITE_VERBS; delete commands (incl. find -delete / find -exec rm) set deletes → before-after snapshot. diffDirTree emits delete; FileOp/tool-batch/file-index/transcript handle `op:"delete"`; bash rm + direct orbloop:rm emit delete file_written/FILE_WRITTEN. Tests added. chmod/mkdir now write-intent (post-only; mode bits not in snapshot). |
| Docs drift | README CI = Windows+Linux + PR coverage; per-module numbers refreshed from coverage-summary (openai-provider 91.05, file-lock 84.44, tool-batch 97.31, etc.); repl-refactor-plan updated to v1.23 with new modules, baseline, and module-level state/singletons table. |

## Verification (v1.23.0)

- `tests2`: 522 / 522 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: 82.34% lines / 75.20% branches / 82.65% functions; **49** gates (engine.ts, repl.ts, daily-cost added); engine.ts 77.88/42.17/70.58; repl 66.30/74.32/86.23.

## Batch 22 (v1.24.0) — stabilization/polish: boundary docs, read-only hard path, experimental gates, repl split, debt cleanup

| Item | Resolution |
|---|---|
| Three small fixes | ACL test + `util/private-files.ts` use absolute `%SystemRoot%\System32\whoami.exe` / `icacls.exe`; README "No hard step limit" → actual defaults 40 steps / 15 min / 300k tokens / 180s LLM call + env switches (0 disables); `package.json` repository → `zhi-zhi-z/orbloop`. |
| Security boundary at README top | "可信本地工具，不是沙箱" warning; bypass = hand machine over; two hard paths: container/VM (OS boundary; recipe, not CI-verified) and **`ORBLOOP_READ_ONLY=1`** (new: `READ_ONLY_TOOL_FQNS` + `enableReadOnlyToolset`; mkTools schema + ToolExecutor central gate; bypass cannot execute non-allowlisted tools; WeChat uses same set; only constrains model tool calls — runtime still persists session data). |
| Coverage gaps: wechat / mcp / skills adapters / recipes | README "非生产推荐 / Experimental" list. Gates 49 → 64: mcp/client 85/60/90, wechat/api-client 30/90/5, wechat/server 15/90/5, recipes/auto-learn 55/60/50, recipe-save 45/60/55, session-learn 30/90/10, skills adapters builtin 85/90/50, claude-code 75/40/85, mcp 30/90/50, openclaw 25/90/50 (low baseline ratchets, not endorsements). New real stdio MCP client wiring test → mcp/client 27.77% → 93.43% lines. |
| Continue repl.ts split + catches + any | New modules: `tui/render.ts` (pure terminal render), `tools/output.ts` (sanitizeToolOutput), `security/permission-ask.ts` (modes/cache/delegate/JIT/TTY prompt), `runtime/tool-handlers.ts` (load_skill/ask/group_report), `session/control.ts` (rename/metrics/GC/finalizeQuery); repl 2217 → 1906 lines, queryLoop L538–L954 (~417 lines), top-level let 0. Empty catches **65 → 1** (only reportError self-guard; baseline 66 → 1). src `: any` **362 → 314** (prompt 33→3, tool-batch 29→3, repl 73→68), `as any` 131→130. |
| Polish / stop-new-features | README: security/TOC/start-here/quickstart, concise CI+coverage bullet (detailed per-module in tests2/README), user-facing Experimental list; CHANGELOG reading guide + v1.24 Highlights/Upgrade/Internal split; tests2 README refreshed; repl-refactor-plan updated; no product features added this cycle. |

## Verification (v1.24.0)

- `tests2`: 531 / 531 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:imports (0) / audit:catches (1 ≤ baseline 1) clean; soak 120+20; mutation 11/11 (permission-mode mutation retargeted to security/permission-ask.ts).
- Coverage: **83.01% lines / 75.32% branches / 83.75% functions**; **64** gates; repl 66.15/77.05/87.25; engine.ts 77.88/42.17/70.58.

## Batch 23 (v1.24.1) — four review invariants: read-only latch, MCP paging, move deletes, daily-cost recovery

| Finding | Resolution |
|---|---|
| `ORBLOOP_READ_ONLY=1` was fail-open: global mutable allowlist, `clearHeadlessToolAllowlist()` set `null`; WeChat bootstrap-failure catch cleared it; env only installed at repl module init. | `headless-policy.ts` now separates a one-way `readOnlyLocked` base from per-runtime narrowing: effective = base ∩ allowlist; `set` only narrows; `clear` only clears narrowing; env is latched lazily too (`.env` loaded inside bootstrap is observed at first check); `isReadOnlyToolsetLocked` diagnostic. Tests: set/clear cannot widen, WeChat bootstrap failure keeps lock, late-env child probe. |
| MCP results were hard-cut at 4000 chars by `sanitizeExternal` before injection scan (9000 → ~4154), no offset retrieval, while ordinary tool cap is 8000. | Split `sanitizeExternalContent` (FULL-content detection + warning/strip decision) from length budget; `sanitizeExternal` defaults to no truncation with explicit `{maxChars}` where prompt-side cap is intended (peer inbox/MCP descriptions = 4000; tool outputs use 8KB). New `mcp/output.ts`: 8KB page budget, `McpResultStore` (32 entries / 2M chars / 30min), `formatMcpResultForTool`, companion `orbloop:mcp_read_result` (`result_id`, `offset`) registered at bootstrap; results > 8KB are paged losslessly. Tests reconstruct 9000-char payload, detect injection at char 5000, check bad handles/end offsets. |
| Simple `mv a b` had `snapshotMode="none"` (writeIntent was actually `write`); `ren`/`rename`/`Rename-Item` had writeIntent none; candidate extraction only stat'd existing files, so source never got a delete event → desktop ghost row. | `command-actions.ts`: MOVE_VERBS (`mv`, `move`, `move-item`, `ren`, `rename`, `rename-item`) + rename verbs added to write verbs; git write subcommands that can delete (`mv/rm/checkout/restore/reset/clean/...`) set `mayDelete`; both force `before-after`. file-index adds rename verbs to FILE_PRODUCING_VERBS; EngineEvent `file_written.op` includes `"delete"`. Tests: command-actions modes, snapshot diff (move out/in workspace), tool-batch integration asserting source delete + FILE_WRITTEN. Residual: opaque interpreters/`npm run` still post-only by design (can delete untracked files); docs note bounded snapshot limits. |
| Corrupt `cost/daily-usd.json` threw forever: sync kept local-only totals, add never wrote; global daily cap multiplied per engine; tests codified the throw. | `runtime/daily-cost.ts`: strict `readDailyCost` throws typed `DailyCostCorruptionError`; `readDailyCostRecovering`/`addDailyCost` quarantine bad primary (`*.corrupt-…`), try `.bak`, else caller seed; **if maxDailyUsd configured, recovery seeds at least cap (fail closed)**; no-cap seeds local total; write atomic temp+fsync+rename + `.bak` (Windows EPERM/EINVAL fsync best-effort); `addDailyCost` takes `seedUsd` to reconcile prior failed writes; repl passes cap/seed on sync/add and reports recovery once. Tests: cap block, backup, old/bad backup, IO errors not misclassified, zero delta, pending reconciliation, concurrency. |

## Verification (v1.24.1)

- `tests2`: 539 / 539 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:imports (0) / audit:catches (1 ≤ baseline 1) clean; soak 120+20; mutation 11/11.
- Coverage: **83.17% lines / 75.46% branches / 84.03% functions**; **65** gates (new `mcp/output.ts`); repl 65.62/76.61/87.25 (1929 lines); daily-cost 92.72/89.47/100; command-actions 90.86/79.32/95.83.

## Verification (v1.24.2)

- MCP near-boundary follow-up: paging decision uses the final formatted output (UNTRUSTED wrapper + injection warning + paging footer), not raw body length; 7950-char MCP body must page and stay ≤8000. Tests 539/539; coverage **83.18% lines / 75.49% branches / 84.03% functions**; 65 gates; repl 65.62/76.55/87.25.

## Batch 24 (v1.24.3) — WeChat latch, error-report noise, explicit-any baseline

| Finding | Resolution |
|---|---|
| WeChat runtime only installed a mutable per-runtime allowlist; `clearHeadlessToolAllowlist()` on bootstrap failure could reopen it. | `createWechatSharedRuntime` now calls `lockHeadlessToolset([...WECHAT_ALLOWED_TOOLS])` (one-way base) before bootstrap; custom `opts.allowlist` is only applied as runtime narrowing filtered to canonical WeChat set; bad bootstrap clears narrowing but base stays locked. Tests cover failure/malformed handle + set/clear cannot widen. Embedded WeChat now keeps the process read-only for its lifetime (fail-closed, documented). |
| Two policy modules could drift (`security/headless-policy.ts` vs `wechat/headless-policy.ts`). | `wechat/headless-policy.ts` is a pure compatibility facade: `WECHAT_ALLOWED_TOOLS` is the same object as `READ_ONLY_TOOL_FQNS` (identity test), no local `new Set`; `wechatToolAllowed` queries canonical set; `wechatWritesAllowed` derived from canonical set. Shared-runtime locks canonical set. Static test rejects an independent allowlist. |
| `reportError` had no dedupe; `session.resume: git diff` in non-git folders printed a stderr line every resume (plus inherited git usage text). | `reportError` coalesces same `(scope, code, message, context)` into one `recentErrorReports` record with `occurrences/lastAt`; stderr line printed once per 5-minute window (`ORBLOOP_ERROR_DEDUPE_MS`, 0 disables), bounded 200 distinct records, `clearErrorReports` clears maps. `resume.ts` classifies git non-repo (Linux 128 / Windows 129, localized message patterns) as expected, captures git usage via `stdio:["ignore","pipe","pipe"]`, no `session.resume` report for non-git; other errors still report. Tests: dedupe/count/window/distinct scope/eviction/primitive/circular/broken stderr + non-git resume. |
| No linter; should `no-explicit-any: warn` be added? | Did **not** add ESLint: repo had no linter and only one rule; full stack would add dependencies/config and ~464 noisy warnings, with global `--max-warnings` not per-file. Added zero-dependency AST audit `npm run audit:any` (TS `AnyKeyword` = annotations/assertions/generics; values `as any` semantics) with `scripts/any-baseline.json`: **464 occurrences / 61 files** warn-equivalent debt; any per-file/total increase fails; decrease prompts ratchet; CI Windows+Linux step. Existing audit style consistent. |

## Verification (v1.24.3)

- `tests2`: 546 / 546 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:imports (0) / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) clean; soak 120+20; mutation 11/11.
- Coverage: **83.20% lines / 75.61% branches / 83.88% functions**; **65** gates; repl 65.62/76.55/87.25 (1929 lines); `error-report.ts` standalone 100/95/100, full-run merge 86.31/94.64/60 (c8 multi-child loses helper paths; gate 80/75/55 documented); `headless-policy.ts` 100/100/100.

## Batch 25 (v1.25.0) — Desktop MVP: local bridge, readable permissions, reviewable diffs, safe session switching

| Item | Resolution / boundary |
|---|---|
| Permission dialog over raw `{tool,args}` is not readable and can display secrets/full file content. | `security/permission-summary.ts` produces a redacted, bounded `summary` (`title/risk/target/details/preview/caution/explicitOnly/truncated/redacted`) using `redactSecrets`; every field is capped; malformed/circular args never throw (reported, fallback summary). `permission_request` adds `summary`, `caution`, `explicitOnly`, `expiresAt`; `permission-ask` passes `caution`/`explicitOnly` to the delegate; raw args remain for protocol compatibility but the renderer displays only the summary. Local-only desktop display; the central permission/JIT gates are unchanged. |
| Unanswered permission had no UI-visible timeout/resolution; a modal could hang 120s silently. | Engine emits `permission_resolved` on decision and `permission_timeout` before resolving deny; modal countdown; timeout closes and never auto-allows. `ORBLOOP_PERMISSION_TIMEOUT_MS` (200ms–10min) only overrides the desktop child backstop; tests cover timeout deny + no file write. `explicitOnly` (caution-confirm) cannot choose session/all in UI; Esc = deny; Enter does not allow. |
| Non-git write/edit/rm had no before-image to review. | `session/file-diff.ts`: memory-only, session-scoped first-capture-wins baselines with 256 KiB/file, 256 files/session, 8 MiB total; unified diff cap 200 KiB; binary/oversized/unreadable return `ok:false` (never partial-text diff); LF-normalized; no absolute home in headers; `clearFileBaselines`. `tool-batch` captures only for **allowed** direct write/edit/rm; engine exposes `file_diff`. Not a restore/undo feature; baseline dies with the child; bash in non-git folders remains preview/git-diff only. |
| Desktop server could expose the engine to other local/remote pages or browser content. | Binds `127.0.0.1`; random 24-byte per-launch token required for page, SSE and every API; static assets are public only (no data); no wildcard CORS; body cap 1 MB; fixed renderer asset map (no arbitrary path serving); text-only DOM rendering (no innerHTML for model/tool/server content); CSP default-src self, img data:, scripts self, inline styles only for the context bar; Electron `contextIsolation:true`, `nodeIntegration:false`, navigation + window-open denied; no remote content. |
| Switching sessions could fork silently, pin the wrong identity, or kill an in-flight query/permission. | `switchSession`/`newSession` refuse while `busy`; old child gets `exit` and up to 1.8s to finalize/save before kill (150 ms cutoff could lose the session dir); new child gets `continue <id>` + pinned `ORBLOOP_SESSION_ID` (same id + transcript); host `ORBLOOP_SESSION_ID`/`ORBLOOP_AGENT_ID` are stripped for new children. `resume <id>` is still a fork-to-new-id and is not used for switching; documented. Pending permission/ask maps clear on exit. Desktop test covers new → switch back with history replay. |
| Background notifications could auto-approve or silently lose a run. | Electron main only **notifies** when unfocused/minimized for `done`/`error`/`permission_request`/`ask_request`/`notify`; clicking focuses; no auto-approval. Body is bounded (240 chars); permission body uses the summary target. Window close hides to tray; tray Quit stops the child; no claim of working when the process is closed. Default `ask` + timeout deny remains fail-closed. Browser mode uses permission-gated Notifications only while the page is alive. |
| Desktop GUI/Electron not covered by CI. | CI runs `npm run test:desktop` (real engine child, auth/snapshot/chat/status/preview/new-switch, permission + file_diff) on Windows+Linux; `ELECTRON_SKIP_BINARY_DOWNLOAD=1` (no GUI dependency in CI). A hidden Electron smoke (connect → modal → allow-once → final text → files → diff, 0 console errors) was run manually; tray/OS notification behavior and packaging remain manual/not production-released. |

## Verification (v1.25.0)

- `tests2`: 574 / 574 pass / 0 skip; `desktop/tests`: 2 / 2 (Node bridge/server); `tests/`: 15/15; typecheck / dead:check / audit:imports (0) / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) clean; soak 120+20; mutation 11/11.
- Coverage: **83.72% lines / 76.13% branches / 84.19% functions**; **67** gates; new `permission-summary.ts` 93.04/80/87.5 (gate 85/70/80), `file-diff.ts` 95.31/88.34/95.65 (gate 90/80/90); engine.ts 81.16/47.51/76.47; repl 66.61/75.4/87.25; `permission-ask.ts` 72.22/89.09/100.
- Hidden Electron smoke (manual): 0 console errors; permission modal → allow once → write; file list → non-git baseline diff; no network/real model call (test provider, temp home/workspace).
- CI: main `tests` [51353490064](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353490064) and tag `tests` [51353541642](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353541642) green on Windows+Linux (typecheck/audit/coverage/desktop/soak); nightly [51354450692](https://github.com/zhi-zhi-z/orbloop/actions/runs/51354450692) green (500+50 soak, coverage, mutation).

## Batch 26 (v1.25.1) — public-readiness: dependency advisories, lockfile, CI/community hardening

| Finding | Resolution |
|---|---|
| Production dependencies had 2 High advisories (`figlet` 1.11.0 whitespaceBreak DoS; `js-yaml` 4.1.1 merge-key/!!omap quadratic CPU), plus a Low esbuild via tsx; no automated production-audit gate/updates. | Upgraded `figlet` → 1.13.2, `js-yaml` → 4.3.3, `tsx` → 4.23.16 (esbuild → 0.28.2). `npm audit --omit=dev --audit-level=high` = **0**; added `audit:prod` script and CI (Windows+Linux) + nightly steps. Full audit residual = 4 moderate dev-only via `c8 → test-exclude → glob/minimatch`; `--force` would downgrade c8 to 10.1.3, so not applied; documented. Dependabot config added for npm + GitHub Actions. |
| Lockfile pinned 170 tarballs to regional mirrors (131 Tencent + 39 npmmirror), harming public reproducibility and coupling installs to a third-party mirror. | Normalized every `resolved` URL to `https://registry.npmjs.org/`; verified with clean temp `npm ci --ignore-scripts --registry=https://registry.npmjs.org/` (102 packages, exit 0). No package version changes beyond the three root deps. |
| Public repo lacked contribution/issue/PR guidance, and SECURITY scope/reporting was minimal; `.gitignore` missed `.env.*`/key files. | Added `CONTRIBUTING.md`, Issue Forms (bug/feature/config) + PR template, expanded `SECURITY.md` scope/reporting/safe-harbor, README Privacy & data flow + Contributing & Security + source-first status. `.gitignore` adds `.env.*` + `!.env.example`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.npmrc`. Current tree/history re-checked: no real secrets, `.env` never tracked, author email is GitHub noreply, only env placeholders; test fixtures contain intentionally fake keys (possible secret-scanner false positives). |
| CI/CD trust boundary: checkout persisted credentials by default; Actions allowed all with no SHA pinning; dependency alerts/fixes, secret scanning/push protection, private vulnerability reporting and branch protection were disabled/unavailable; repo is still private. | Workflows use `persist-credentials: false`; `audit:prod` added; nightly skips Electron binary; Dependabot added. **Remaining maintainer action (not changed by this patch):** make repo public then enable Dependabot alerts + automated security fixes, secret scanning + push protection, private vulnerability reporting, `main` branch ruleset/required checks, restrict Actions (allow selected/GitHub actions, pin to SHAs), require approval for outside fork PRs. Branch protection API is unavailable while private without Pro. No repository secrets/variables exist; workflows reference none. |

## Verification (v1.25.1)

- `tests2`: 574 / 574 pass / 0 skip; desktop 2/2; legacy 15/15; mutation 11/11; soak 120+20; typecheck / audit:imports / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) / dead:check clean; `audit:prod` **0**; full `npm audit` = 4 moderate dev-only (c8 chain).
- Coverage: **83.73% lines / 76.15% branches / 84.19% functions**; 67 gates; repl 66.61/75.47/87.25; engine 81.16/47.51/76.47; permission-summary 93.04/80/87.5; file-diff 95.31/88.34/95.65.
- Lock verification: clean temp `npm ci --ignore-scripts --registry=https://registry.npmjs.org/` succeeded; all 170 resolved URLs are npmjs.
- CI reliability: one post-release Windows coverage run lost a tsx worker's file-lock coverage (57.35% lines vs 86.02% local; branches 66.66%, functions 88.23%); rerun was green. The file-lock line floor was lowered 60 → 50 with the existing child-process c8 caveat documented; branches 55/functions 70 unchanged. Dependabot was immediately observed opening semver-major PRs (TypeScript 7, OpenAI 7, js-yaml 5, @types/node 26); config now ignores semver-major updates (deliberate migrations only) and those four auto-PRs were closed.

## Batch 27 (v1.25.2) — session-management consistency: wire fork UI, implement route/UI for delete

| Finding | Resolution |
|---|---|
| `/api/session/fork` + `EngineBridge.forkSession()` existed but no renderer code called them (dead route). | Sidebar **“分叉”** button now calls `/api/session/fork`, verifies the result, switches to the returned new id (`continue` + pinned id) and shows the copied history; original remains. Disabled while busy; error path refreshes session list; removed premature intermediate `sessions` render before the switch so a freshly forked row cannot be acted on as non-active during the transition. Desktop test covers fork → original preserved → switch to fork → history replay. |
| Root README storage section claimed desktop `session_delete`, but `desktop/server.mjs` had no `/api/session/delete`, bridge had no `deleteSession`, and the UI had no delete entry. | Added `EngineBridge.deleteSession(id)` (active-session guard, busy guard, `instances_list` live-owner guard, engine `session_delete`, refresh sessions), `/api/session/delete` route with 409 mapping, per-row **“删除”** action (disabled for active/busy), confirmation modal (irreversible; names session id; states scope), Esc handling, and session-list refresh. Engine `session_delete` removes only `sessions/<id>/` (transcript, session-state, meta, checkpoints, sidechains); workspace files, Git history and global memory are untouched; **no undo**. Desktop test covers active refusal, live-owner refusal, successful non-active delete (dir gone, active fork intact), and active-fork refusal. |
| Docs claimed capabilities not reachable from UI, and other routes could have the same drift. | Route audit: all 15 `/api/*` routes in `desktop/server.mjs` now have a renderer caller. README storage/Desktop sections, `desktop/README.md`, `docs/desktop-mvp-plan.md`, and CHANGELOG updated to the actual delete/fork semantics and guards. No engine protocol changes/new features. |

## Verification (v1.25.2)

- `tests2`: 574 / 574 pass / 0 skip; desktop **3 / 3** (fork/delete test added); legacy 15/15; mutation 11/11; soak 120+20; typecheck / audit:imports / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) / audit:prod (0) / dead:check clean.
- Coverage: **83.73% lines / 76.14% branches / 84.19% functions**; 67 gates (unchanged; desktop tests are outside c8).
- Hidden Electron smoke: message → fork (2 rows) → auto-switch to fork → delete-confirm modal → delete original (dir removed, fork retained) → 1 row; 0 console errors (manual; Electron GUI not in CI).
- Remaining explicit limits: session deletion is permanent (no undo/trash UI); fork copies conversation history, not a live query or arbitrary session (only current); delete only from this desktop for non-active sessions with no live other instance.

## Batch 28 (v1.25.3) — WeChat inline path bypassed the read-only boundary

| Finding | Resolution |
|---|---|
| `src/repl.ts` auto-started `createWechatServer()` whenever `WECHAT_CORP_ID` + `WECHAT_TOKEN` were present and forwarded external messages to the CLI's own `enqueueQuery` / writable `queryLoop`. It never called `lockHeadlessToolset()`, so a WeChat message could reach write/edit/bash/rm tools — contradicting README's "external input must use read-only toolset or container/VM" boundary. | **Removed** the inline server, `enqueueQuery` bridge, blackboard `wechat` port and `cloudflared` spawn from `repl.ts`; the CLI only prints a notice when WeChat credentials are configured (`run npm run wechat`). The **only** WeChat entrypoint is now `npm run wechat` → `src/wechat-bot.ts` → `createWechatSharedRuntime()` (one-way `lockHeadlessToolset([...WECHAT_ALLOWED_TOOLS])` before importing/bootstrap) → `runtime.query` → `createWechatServer`. CLI/desktop do not auto-start WeChat. |
| The genuinely read-only `wechat-bot.ts` / shared-runtime path had no npm script and was undocumented; the old inline path also owned the only Cloudflare-tunnel auto-launch. | Added **`npm run wechat`** (`tsx src/wechat-bot.ts`); moved optional `cloudflared` tunnel into the dedicated entry (`ORBLOOP_WECHAT_TUNNEL=0` disables; best-effort); `WECHAT_PORT` is read after bootstrap so `.env` applies; SIGINT/SIGTERM close the server. README security boundary, Multi-Channel and WeChat sections document the read-only separate entry, no-auto-start notice, tunnel opt-out and container/VM caveat. `tests2/smoke-multi.ts` no longer sets WECHAT_* for the removed inline port. |
| No regression test covered the CLI-vs-bot boundary. | New `tests2/wechat-entrypoint.test.ts` (4): `repl.ts` has no `createWechatServer`/`cloudflared`/inline `enqueueQuery`; npm script + bot uses shared-runtime with lock-before-import ordering; README claims; real bot boot → `/health` (tunnel disabled). New `tests2/wechat-server.test.ts` (4): `/health`/404/bad signature; valid encrypted URL verification; encrypted text callback → UNTRUSTED marker → injected query → encrypted passive reply; `enter_agent` event does not enqueue. WeChat server handler coverage is now real; its old 90% branch floor was an import-only artifact and is replaced by 80/40/80 (file-send/markdown/error branches remain untested). |

## Verification (v1.25.3)

- `tests2`: **591 / 591 pass / 0 skip**; desktop 3/3; legacy 15/15; mutation 11/11; soak 120+20; typecheck / audit:imports / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) / audit:prod (0) / dead:check clean.
- Coverage: **84.5% lines / 75.81% branches / 84.85% functions**; 67 gates; `repl.ts` 67.4/75.47/87.25; `engine.ts` 81.16/47.51/76.47; `wechat/server.ts` 85.81/45.71/90.9; `wechat/api-client.ts` 37.3/100/5.88.
- Boundary check: static source assertions + real bot boot health; CLI notice only; no WeChat listener on CLI; the dedicated bot's read-only latch comes from `createWechatSharedRuntime` (covered by existing shared-runtime/E2E tests).
- CI reliability: v1.25.3 tag and nightly first attempts lost a tsx/c8 test worker for `src/util/error-report.ts` (42.1% lines / 92.72% branches / 50% functions vs normal full run 86.31/94.64/60; standalone 100/95/100); both reruns were green. The gate was lowered from 80/75/55 to **40/70/45** with the worker-loss rationale documented (the module remains covered at 100/95/100 standalone).
- Remaining limits: WeChat is a separate read-only session/process (not the CLI's live conversation); `wechat/server.ts` HTTP handler tests do not cover file-send/markdown/error branches or a real WeChat API callback; auto tunnel is best-effort and requires `cloudflared`; read-only is a model-tool gate, not an OS sandbox (container/VM still recommended for untrusted traffic).

## Batch 29 (v1.25.4) — WeChat callback authentication, fail-closed config, bin launcher

| Finding | Resolution |
|---|---|
| POST `/wechat` decrypted and enqueued without verifying `msg_signature`; GET only checked it. A replayed captured callback (or a request crafted with a missing/default key) could trigger read-only queries without a fresh authenticated request. | Added one shared `verifyWechatCallback` for GET and POST: required `msg_signature`/`timestamp`/`nonce`/encrypted payload, SHA-1 signature compare via `timingSafeEqual`, ±300s timestamp window. Invalid/missing/stale requests get **403** before decryption/query. Per-server replay cache (5 min TTL, 1024 cap) ignores repeated signed callbacks after first processing. |
| `WECHAT_ENCODING_AES_KEY` silently fell back to a hardcoded default; `npm run wechat`/server could start with missing WECHAT_* credentials; server constants were read at import time (before `.env` was loaded) and `WECHAT_BIND_HOST` did not exist (all-interface listen). | Removed the default AES key; `assertWechatConfig()` fails closed unless `WECHAT_TOKEN`, `WECHAT_CORP_ID`, and a 43-char base64 key (32 decoded bytes) are present. `wechat-bot.ts` now dynamically imports the server **after** bootstrap loads `.env` (so `.env` credentials and `WECHAT_PORT` are honored). Default bind is `127.0.0.1`; `WECHAT_BIND_HOST=0.0.0.0` is explicit opt-in. Tunnel connects to `127.0.0.1`. |
| #15 replaced `shell:true` with manual cmd.exe quoting; `%VAR%` is still expanded inside cmd quotes, launcher args were untested, and `npx` adds a cmd layer. | `bin/orbloop.js` now runs `process.execPath` + local `node_modules/tsx/dist/cli.mjs` with `shell:false`; no npx/cmd/quoteArg, arguments pass verbatim, clear error if tsx missing. Pure `bin/launch.js` spec + `tests2/bin-launch.test.ts` (verbatim special args, real `sessions` smoke, no DEP0190). |
| Docs/CI drift after #15/#17: README still claimed `error-report` gate 80/75/55 and 4 dev-only audit moderates; full audit is 0 after overrides; latest release lacked #15/#17. | README audit/gate metrics corrected to 40/70/45 and 0; release v1.25.4 includes #15/#17 and callback hardening; CHANGELOG/tests2 README updated. |

## Verification (v1.25.4)

- `tests2`: **596 / 596 pass / 0 skip**; desktop 3/3; legacy 15/15; mutation 11/11; soak 120+20; typecheck / audit:imports / audit:catches (1 ≤ baseline 1) / audit:any (464 ≤ baseline 464) / audit:prod (**0**) / full `npm audit` (**0**) / dead:check clean.
- Coverage: **84.52% lines / 75.9% branches / 85% functions**; 67 gates; `repl.ts` 68.13/75.47/88.23; `engine.ts` 81.16/47.51/76.47; `wechat/server.ts` 86.6/62.13/92.85; `wechat/api-client.ts` 37.3/100/5.88.
- WeChat tests: old/new callback signature matrix (bad/missing/stale POST, bad GET), replay dedupe, health/404, encrypted URL verification, UNTRUSTED text reply, enter_agent event; `.env`-driven bot boot on loopback + `/health`; fail-closed startup when credentials are missing; loopback bind assertion.
- Remaining limits: same signed callback replay **within** 5 minutes is suppressed only for identical signature/ciphertext; a genuinely new signed callback with valid key can still query (read-only tools only); `wechat/server.ts` file-send/markdown/error branches remain untested; `api-client.ts` is import-only (no real WeChat API calls); auto tunnel is best-effort and still exposes the read-only endpoint when enabled; container/VM remains recommended for untrusted traffic.

## Batch 30 (v1.25.5) — desktop workspace/session boundary + stability

### Merged #19/#20/#21 (previously unreleased on main)

| Change | Resolution |
|---|---|
| #19 publish/bin cwd | Published file set fixed (`src/`, `bin/`, `desktop/` minus tests, docs); removed invalid `main`; `publishConfig` + `prepublishOnly`; bin keeps **caller cwd** and absolute tsx/entry paths; Electron-binary boundary documented. |
| #20 desktop cwd | Engine child starts in the launcher's directory, not the package; foreign-cwd decoy entries cannot shadow the package. |
| #21 selected workspace | `--workspace`/`ORBLOOP_DESKTOP_WORKSPACE` becomes child cwd; Electron native picker IPC; workspace switch stops/restarts engine and forces a new session; `workspace_get`/`workspace_check` protocol. |

### Findings fixed in the stability/audit pass

| Finding | Resolution |
|---|---|
| **P1** cross-workspace session resume: `listSessions` showed all sessions; `continue`/`switchSession` replayed a session from another cwd into the new workspace and overwrote `meta.workDir`. | `meta.workDir` now scopes sessions (`src/session/workspace-scope.ts`, engine `listSessions`, CLI `/sessions`/`sessions`); `initSession` refuses pinned continue when workDir differs (before writing meta); bridge re-filters and refuses `switchSession`; CLI `continue` prechecks. `resume <id>` keeps its documented new-session semantic. Legacy missing workDir stays unscoped. |
| **P1** `security.workspaceRoot` config silently overrode the desktop-selected cwd, so status/meta said picked dir while read/write gate + bash used the configured dir. | Bridge sets `ORBLOOP_DESKTOP_WORKSPACE_CWD=1`; `bootstrap()` overrides config `security.workspaceRoot` with cwd and selects cwd, so status/workspace_get/meta/bash/gates agree. CLI keeps config precedence. Tests cover project config pointing elsewhere. |
| **P2** workspace guard bypassed at startup and with no live child (home/root/system accepted); empty `--workspace` fell back silently. | Shared `bin/workspace-choice.js` (used by bare-node bridge and engine via re-export) runs in `resolveEngineWorkspace` (constructor, buildEngineSpawn, switch) and `workspace_check`; refuses empty/missing/file/root/home/system dirs incl. `C:\Windows`; `--workspace` missing value is an error. |
| **P2** switch busy check was check-then-act: a query accepted during switch was killed without a terminal event. | `switching` lock covers validation→stop→start; `query`/new/switch/fork/delete reject while locked (HTTP 409; renderer restores input); engine `workspace_check` echoes correlation `id`; tests use a delayed check + concurrent query. |
| **P3** case/symlink aliases restarted as a new workspace; session ids could traverse paths; renderer kept old viewer/timer; `workspace_set` half-switched root without cwd/session. | Canonical `sameWorkspacePath` no-op; `isValidSessionId` at bridge/engine/lifecycle/CLI (traversal ids rejected); renderer clears viewer/timer/usage + `viewEpoch`; `workspace_set`/`engineSetWorkspace` removed; `workspace_get`/`workspace_check` remain. |
| **CI flake** `file-lock.ts`/`error-report.ts` coverage dropped intermittently (57%/42% lines) and floors had been lowered. | Root cause: temp `child.ts`/`holder.ts` outside package scope compiled CJS by tsx, creating a second source map under the same URL as the ESM run; c8 chose last raw report. Temp children are now `.mts` + `file://` imports (ESM only). `check-coverage.mjs` fails if any raw report for `src/` contains CJS wrappers. Floors restored and raised: `file-lock` 90/60/90 (actual 95.9/68.18/100); `error-report` 95/90/95 (actual 100/96/100). |
| **CI flake** cleanup EPERM, orphaned children, 60s timer leak, port listen/close race, fixed sleeps. | `spawnTsx` uses `node + tsx loader` directly (no CLI wrapper); `test-cleanup.ts` waits for exit + retries EPERM; 60s timer cleared; `wechat-entrypoint` uses port 0 and parses actual callback port; `group-workspace` polls instead of 800ms sleep; `runTsx`/capture resolves on `close`; config-server TTL margins widened; file-lock waits get deadlines. Details + acceptance steps: `docs/stability-acceptance-2026-12-26.md`. |
| **Docs drift**: stale test counts/coverage/gates; desktop config/cwd claims; missing #19–#21 changelog/audit; package excludes linked docs; npm-global web fallback wrong; tool table omissions. | README/desktop README/tests2 README/CHANGELOG/desktop plan updated; `files` includes docs/CHANGELOG/CONTRIBUTING/SECURITY/tests2 README; `npm i -g` caveat clarified; `node <package>/desktop/server.mjs --open`; missing registered tools listed; `audit:any` baseline lowered 464→463. |

## Verification (v1.25.5)

- Local acceptance (Windows, Node 24): `test:coverage` **5/5** consecutive (38/39/44/41/39s; 600/600, 0 skip, 67 gates, raw CJS guard clean, no cleanup warnings); `test:desktop` **10/10 ×3** (18/18/19s); stress file-lock **20/20**, desktop-protocol **10/10**, wechat-entrypoint **10/10**, wechat-shared-e2e **3/3**, group-workspace **3/3**, engine-protocol-e2e **3/3**; legacy 15/15; mutation 11/11; soak 120+20; typecheck/imports/dead/catches(1)/any(463)/audit:prod(0)/full audit(0) green. Acceptance record: `docs/stability-acceptance-2026-12-26.md`.
- Coverage: **84.66% lines / 75.81% branches / 85.66% functions**; `repl.ts` 68.14/74.13/88.23; `engine.ts` 81.41/48.46/76.47; `wechat/server.ts` 86.6/62.13/92.85; `file-lock.ts` 95.9/68.18/100; `error-report.ts` 100/96/100.
- CI: PR #22 checks first attempt green (51929601797 push branch / 51929610141 PR); tag v1.25.5 run 51929866041 first attempt green; nightly 500+50 run 51929875967 first attempt green; extra main dispatches 51929889319 and 51930199369 green. Main push 32e324e run 51929835524 was **cancelled by our own concurrently dispatched tests run** (concurrency group `tests-refs/heads/main`), not a test failure; rerun attempt 2 green. Full evidence: `docs/stability-acceptance-2026-12-26.md` §5.
- Remaining limits: old sessions whose `meta.workDir` points at the package root are hidden (no auto-migration; `resume` works); `session_delete` can still delete by id across workspaces (non-recovery; UI hides other-workspace sessions); `meta.workDir` missing stays unscoped; `resume` cross-workspace allowed by design; same-path switch with dead child is a no-op (restart app/session); Electron GUI remains manual; npm publish readiness does not mean the package is already on npm; WeChat server branch coverage 62.13% / api-client import-only; auto tunnel best-effort; read-only is a model-tool gate, not an OS sandbox.

## Batch 31 (v1.25.10) — startup provider gate blocked non-DeepSeek configs

| Finding | Resolution |
|---|---|
| `bootstrap()` kept an unconditional `if (!process.env.DEEPSEEK_API_KEY) exit(1)` before `resolveModel()`. A valid `providers: [{ apiKey: "${OPENAI_API_KEY}" }]` config with `OPENAI_API_KEY` set but no `DEEPSEEK_API_KEY` was rejected with "还没设置访问密钥" and told to set the DeepSeek variable; `missingApiKeyHint()` also hard-coded `DEEPSEEK_API_KEY`. Pre-existing, but directly undermined v1.25.9/v1.25.10's provider gate and README's OpenAI/SiliconFlow/Moonshot support. | Removed the early key gate; `resolveModel()` now decides whether a usable provider exists. On `NO_PROVIDER`, `missingProviderKeyEnvs()` inspects configured provider `${ENV}` templates: unset env → `missingApiKeyHint(env)` names the actual variable; otherwise `missingProviderHint()` (legacy `providers: []` + `DEEPSEEK_API_KEY` path unchanged). New tests: OpenAI-only boot without DEEPSEEK_API_KEY, missing OPENAI_API_KEY hint, `missingProviderKeyEnvs` classification, env-param hint. |
| Docs/test metrics drifted after rapid v1.25.6–10 releases: README/tests2 README still said 600 tests / v1.25.5 coverage; actual was 643 after v1.25.10 and 647 after this fix. | README, tests2 README, CHANGELOG v1.25.10 and tests2 test inventory synced: **647 tests / desktop 10**, coverage **85.47/76.41/86.18**, `repl.ts` 72.34/76.13/90.47, `engine.ts` 81.41/48.46/76.47, `startup-guidance.ts` 100/96.66/100, `llm/factory.ts` 92.5/81.25/100; 67 gates; `audit:any` 463/61; empty-catch 1. |
| PR #28 (Windows getting-started guide + installer) was based on v1.25.8 and still taught `✕ DEEPSEEK_API_KEY not set` and `OrbLoop v1.25.8`, with no `当前工作区` / Chinese provider gate. | Updated PR #28 branch onto v1.25.10: output/copy aligned, README link added, no stale version instructions; tracked in PR (see PR #28). |

### Verification (v1.25.10 gate fix)

- `tests2` 647/647; desktop 10/10; coverage 85.47/76.41/86.18; 67 gates; typecheck/imports/dead/catches(1)/any(463/61)/audit:prod(0) green.
- Repro: OpenAI-only `providers` + `OPENAI_API_KEY` set + `DEEPSEEK_API_KEY` unset → exit 0, `Coordinator: openai/…`, `Saved · orbloop continue`; missing `OPENAI_API_KEY` → exit 1, hint names `OPENAI_API_KEY` (no DeepSeek instructions).
- Not changed: `type: ollama` still has no factory branch and falls through legacy; `providers: []` with no keys keeps the missing-key hint; `resume`/workspace semantics from Batch 30 unchanged.

## Batch 32 (v1.25.11) — clean npm release; Windows trial kit outside repo/npm

| Item | Resolution |
|---|---|
| v1.25.10 tag/release accidentally contained the Windows getting-started guide + installer (#28), which the maintainer decided should be a separate tester kit rather than public docs/npm content. | Reverted #28 via #33 (guide, installer, README link removed from main). v1.25.10 tag is protected from move/delete; its GitHub release was marked prerelease/withdrawn and npm was never published for it. v1.25.11 is the clean replacement tag/release and first npm release containing the startup-gate fixes. npm previous release was v1.25.8. |
| Tester onboarding should be one path, with no separate trial runtime mode. | Standalone local kit: `Start-Orbloop.bat` → `orbloop-trial.ps1` + one-page `先读我.txt`, outside repo/npm. It bootstraps portable Node when needed (no admin), installs orbloop into an isolated prefix, stores the DeepSeek key only in the trial workspace `.env`, and launches the normal CLI. No runtime prompts/modes were branched; no `ORBLOOP_TRIAL` user mode. |
| Verification | 647/647 tests, desktop 10/10, coverage 85.48/76.44/86.18, 67 gates; npm tarball excludes `docs/getting-started-windows.md` and `scripts/install-windows.*`; clean-prefix registry install smoke; trial .bat validated with system and portable Node, key paste/read, missing key, rerun, and Chinese/space paths. |
