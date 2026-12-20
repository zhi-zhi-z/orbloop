# `repl.ts` / `queryLoop` refactor plan (incremental)

Status: **Phases 1–6 + 5c complete** (v1.3.0, then v1.4.0 security audit, v1.5.0 tests typecheck + RuntimeState 5c). `repl.ts` is bootstrap/wiring + queryLoop + dispatch; prompt, post-turn, model-call, tool-batch, runtime state/services and slash commands live in dedicated modules. Treating raw line count as the only target would still be the wrong metric.

## Baseline (2026-12-20, v1.5.0 after security audit + RuntimeState 5c)

| Metric | Value |
|---|---|
| `src/repl.ts` lines | **2904** (Phases 2–8; state module now pure factory, composition root owns live instance) |
| `queryLoop` span | L1054–L1452 (**398 lines**; recovery/backoff extracted to `runtime/model-recovery.ts`) |
| top-level `let` lines | **0** (down from 63: 50+ variables + 3 mutable consts moved to `RuntimeState`; turn control in `TurnState`) |
| remaining top-level mutable state | none via `let`; `RuntimeState` (37 state fields) + separate `services` (46 typed fields) own config/connectors/turn/loop/permission/accounting |
| `repl.ts` coverage | **60.95% lines / 69.42% branches / 62.4% funcs** (moved-out lines; trend only) |
| `runtime/prompt.ts` | 469 lines; **99.14% / 82.72% / 100%** |
| `runtime/post-turn.ts` | 118 lines; **99.15% / 86.11% / 100%** |
| `runtime/model-call.ts` | 197 lines; **100% / 88.23% / 100%** |
| `runtime/tool-batch.ts` | 300 lines; **93.7% / 71.27% / 100%** |
| `runtime/state.ts` | 342 lines; **100% / 100% / 100%**; 0 `undefined as any`, 1 `any` service field |
| `cli/slash/*` | 7 files / 547 lines; index 100% lines, rest 58–81% lines |
| `runtime/model-recovery.ts` | 107 lines; **100% / 93.54% / 100%** |
| total `tests2` coverage | **78.48% lines / 75.04% branches / 75.02% funcs** |

Coverage baseline command: `npm run test:coverage` (c8; output in `coverage/`, nightly artifact; per-module gates in `scripts/check-coverage.mjs`). See `tests2/README.md` for full per-area numbers.

## Already extracted (this batch + recent P0/P1 work)

- `src/runtime/prompt.ts` — turn prompt preparation (static prefix, role, goal, dynamic budget block, sections, history/messages)
- `src/runtime/post-turn.ts` — auto-learn, completed-todo clear, auto-receipt/CC, group spend
- `src/runtime/model-call.ts` — AbortController/stream/text/tool/usage/abort detection/token-cache logs/telemetry/persistent usage
- `src/runtime/tool-batch.ts` — plan/permission pre-pass/execution/finish_task/result messages/file indexing/auto-verify
- `src/runtime/state.ts` — explicit `RuntimeState` for history/todos/goals/peer wakes/abort hooks/permission/usage/accounting
- `src/runtime/state.ts` — `TurnState` for finish_task + auto-verify; `RuntimeState` also holds bootstrap services/config/connectors (Phase 5b)
- `src/cli/slash/*` — slash handlers by domain + dispatcher (`repl.ts` keeps parse + dispatch only)
- `src/coordination/auto-receipt.ts` — pure auto-receipt/CC plan (queryLoop only executes it)
- `src/coordination/group-protocol.ts`, `ask-dedupe.ts` — wake/ACK/CC/ask-budget decisions
- `src/security/permission-mode.ts` — `ask` / `accept-edits` / `bypass` policy
- `src/session/message-sanitize.ts` — orphan tool_call sanitizer shared by loop + resume
- `src/session/transcript-io.ts` — bounded transcript reads
- `src/session/session-gc.ts`, `src/observability/metrics-registry.ts` — separate maintenance/observability modules
- `src/session/prompt-budget.ts` — dynamic prompt section packer (called from loop)

## Target shape

```
repl.ts                  # bootstrap wiring + slash dispatch only
src/runtime/turn.ts      # queryLoop pipeline (calls phase modules with an explicit TurnContext)
src/runtime/prompt.ts    # stable prefix + dynamic sections + history prep
src/runtime/model-call.ts# abort/retry/telemetry/stream accumulation
src/runtime/tool-batch.ts# permission pre-pass, concurrency, file indexing, auto-verify
src/runtime/post-turn.ts # auto-learn, todo clear, auto-receipt/CC, group spend (done)
src/runtime/finish.ts    # finish_task handler (next)
src/runtime/state.ts     # explicit session/turn state object (replaces module globals)
```

## Phases (each phase must keep tests2 + soak + mutation gates green)

### Phase 0 — baseline (done)
- c8 coverage script + nightly artifact; record per-file baseline.
- Keep P0/P1 mutation evidence as the regression gate for protocol/transcript/GC changes.
- No feature work mixed with a purely mechanical move unless the move is tiny and reviewed.

### Phase 1 — prompt assembly extraction (done)
- `src/runtime/prompt.ts` takes an explicit `TurnPromptInput` snapshot and returns prompt/messages/goal state.
- Golden fixture (`tests2/fixtures/turn-prompt-golden.json`) proves byte-identical output for plain / continuation / autonomous scenarios; `prompt-module.test.ts` covers role/group/inbox/memory/budget/history paths.
- `prefix-stability`, `prompt-budget-wire`, group suites and golden test all green.

### Phase 2 — finish/auto-receipt/spend/auto-learn extraction (done)
- `src/runtime/post-turn.ts` runs auto-learn → completed-todo clear → auto-receipt/CC → group spend in the exact old order; callbacks keep repl logging.
- `post-turn.test.ts` covers auto-learn save/update/skip/throw, todo clearing, ACK/CC rules, spend; `group-loop-guards`, `p2-finalize`, soak green.
- `finish_task` handler itself remains in the tool-execution block for Phase 3/4 (`tool-batch` extraction).

### Phase 3 — model-call extraction (done)
- `src/runtime/model-call.ts` owns the provider stream lifecycle: AbortController hook, text/tool/usage accumulation, abort detection (thrown + cleanly-ended), token/cache summary callbacks, telemetry, `LLM_RESPONSE_COMPLETE`, persistent usage and autonomous token accounting.
- `queryLoop` no longer touches `abortCurrent` directly; it passes `setAbortCurrentHook` and an `isGlobalAborted` getter.
- Tests: `model-call.test.ts` + `abort-signal.test.ts` + `loop.test.ts` + `prefix-stability`; mutation covers clean-abort ignoring.
- **Not moved here**: `classifyError` and recovery/backoff decisions (context rollback, transient backoff, strategy switch) stay in `queryLoop` for Phase 4/5, because they control the loop (`continue`/`break`) and share recovery state.

### Phase 4 — tool batch extraction (done)
- `src/runtime/tool-batch.ts` owns planning gates, serial permission pre-pass, IN boxes, concurrent execution, finish_task control handler, bash tree-diff, ordered tool results/file indexing and auto-verify feedback/blocking.
- Live state (todoList/activeGoal/goalRow) is read/written via accessors so patched tools (`plan_tasks`/`update_todo`) that replace the list during execution are never overwritten by a stale local copy.
- Tests: `tool-batch.test.ts` + `completion` + `p4-finish-edges` + `auto-verify` + `tool-execution` + `permission-mode` + soak.
- **Not moved**: `classifyError`/recovery/backoff remains in queryLoop (Phase 5/6).

### Phase 5a — turn/loop/permission RuntimeState (done)
- `src/runtime/state.ts` owns conversationHistory/userInputs/todoList/goals, pending peer wakes, abort hooks, query queue, permission mode/cache, token/context accounting, persistent role/usage, auto-learn flags and active-agent list.
- 30 top-level `let` variables + 3 mutable const singletons migrated; top-level `let` lines 63 → 37. `createRuntimeState()`/`resetRuntimeState()` provide fresh defaults; seam mutators write through (`runtime-state.test.ts`).
- Mutation covers disconnected permission-mode state reads; existing loop/permission/abort/group tests pass unchanged.

### Phase 5b — services/config + turn-local state (done)
- Remaining 50 top-level `let` variables (bootstrap wiring/services/config/connectors, delegates, autonomy timers, registries/tools, memory/transcript/checkpoint, inbox/blackboard/responder/groups, hook/JIT, CLI tools) migrated into `RuntimeState`; top-level `let` lines 37 → 0. Key service fields are typed; the rest remain `any` pending further narrowing.
- `finishRequested/finishSummary/finishStatus/verifyFailures/verifyStepKey` moved into explicit `TurnState` (`createTurnState()`), shared by queryLoop + tool-batch.
- Residual: the incremental reset helper list (`resetHistory`, `resetAutonomyState`, `resetAskState`, …) is kept for test compatibility until tests switch to fresh state; error classification/recovery remains in queryLoop.

### Phase 6 — slash command split (done)
- Handlers moved to `src/cli/slash/{sessions,memory,coordination,workflows,runtime,index,context}.ts`; `repl.ts` `slash()` only parses + calls `dispatchSlash` with injected log/colors/state/telemetry/callbacks.
- `/help`, `/memory`, `/skills`+`/install`, `/sessions`+`/session`+`/checkpoint`+`/fork`+`/rewind`+`/history`+`/tasks`, `/instances`+`/groups`+`/group-sync`+`/send`, `/switch`+`/diff`+`/sandbox`+`/metrics`+`/debug`, `/resume`+`/recipe`, dynamic workflow triggers + unknown suggestions preserved.
- `slash-commands.test.ts` (6 tests) covers handlers; `session-switch-disabled` passes through the dispatcher; 6 slash modules added to coverage gates (19 total).
- Residual: incremental reset helper list; error classification/recovery in queryLoop; some service fields still `any`; handler tests do not exercise `/switch` browser launch, `/fork`/`/rewind` success paths, or `/debug` fresh start (covered indirectly/no network).

### Phase 5c — RuntimeState typing + domain split (done, v1.5.0)
- `RuntimeState` no longer a flat 83-field bag: ConversationState(8) + LoopControlState(8) + PermissionState(3) + AccountingState(14) + RuntimeIdentity(4) + one `services` container with 46 typed fields (config/provider/connectors/registries/engines/delegates/tooling).
- `any` fields 36 → 1 (`engineSink` callback); `undefined as any` defaults 22 → 0; typed `ReadyRuntimeServices`/`ReadyRuntimeState` describe the post-bootstrap contract with one documented boundary cast.
- 334 repl + 49 slash + 13 test references moved to `runtimeState.services.*`; all slash handlers receive `state: ReadyRuntimeState` through `SlashContext`.
- New tests: state/services separation, fresh services isolation, no `undefined as any` source guard; `runtime/state.ts` stays 100%/100%/100%.
- Residual: `runtimeState` is still a module singleton filled by bootstrap (full constructor/context DI threading not done); incremental reset helpers remain; error recovery remains in queryLoop; dead-code baseline not cleaned yet.

### Phase 7 — error recovery extraction + secret-file policy (done, v1.7.0)
- `runtime/model-recovery.ts` (107 lines) owns classification/root-cause/fatal auth+balance/context rollback/transient backoff/content switch/max-recovery failure memory; `queryLoop` catch only cleans up and delegates.
- `security/secrets.ts` + `guardRead`/grep walker deny secret-like file reads by default; `security.allowSecretReads` / `OUROBOROS_ALLOW_SECRET_READS=1` opt-in with redaction.
- Tests: `model-recovery.test.ts` (4); secret policy covered in `security-seams.test.ts`; gates 27; dead:check now blocking.
- Residual: RuntimeState singleton / full DI, reset helpers, 5 N/A skips, shell secret reads.

### Phase 8 — state module purity + zero skipped tests (done, v1.8.0)
- `runtime/state.ts` is now a pure factory/type module (330 lines); removed `runtimeState` and `resetRuntimeState` exports. The composition root in `repl.ts` owns the live `ReadyRuntimeState` instance; seam provides `state()`/`resetRuntimeState()`.
- Removed the final 5 N/A `test.skip` cases (scout/pitfalls); `tests2` 453/453 with 0 skip.
- Residual: repl still owns one process-level instance closed over by its helpers; full per-instance DI threading and removal of seam reset helpers are not done yet.

## Guardrails

- Never combine a mechanical move with a behavior change; move first, test byte/semantic equality, then change behavior separately.
- Keep `prefix-stability`, `prompt-budget-wire`, `group-loop-guards`, `group-autonomy-wake`, `transcript-boundary-adversarial`, `session-gc-adversarial`, `abort-signal`, `file-tool-limits`, `permission-mode` green.
- Track: file/function size, top-level mutable count, coverage of extracted modules, mutation checks for security/loop gates.
- Do not set a global coverage gate on `repl.ts`; set per-module thresholds after extraction.
- Out of scope for this plan: full thread depth, desktop UI, transcript segment rotation, GC CLI restore/global lock.
