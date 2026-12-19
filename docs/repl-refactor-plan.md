# `repl.ts` / `queryLoop` refactor plan (incremental)

Status: **not a big-bang refactor**. This batch extracted the easy pure pieces and established a coverage baseline so the next steps can be measured. `repl.ts` is still the wiring/turn orchestration monolith; treating line count as a target would be the wrong metric.

## Baseline (2026-12-19, before the next extraction phase)

| Metric | Value |
|---|---|
| `src/repl.ts` lines | **3814** |
| `queryLoop` span | L1065–L2046 (**982 lines**) |
| top-level `let` declarations | **63** |
| additional mutable top-level state | many (`conversationHistory`, `recentAsks`, `askBudget`, `permissionCache`, `pendingWakePeers`, `telemetry`, …) |
| `repl.ts` coverage | **61.09% lines / 65.96% branches / 60.76% funcs** (includes new bootstrap-probe coverage) |
| total `tests2` coverage | **75.26% lines / 74.38% branches / 72.80% funcs** |

Coverage baseline command: `npm run test:coverage` (c8; output in `coverage/`, nightly artifact; per-module gates in `scripts/check-coverage.mjs`). See `tests2/README.md` for full per-area numbers.

## Already extracted (this batch + recent P0/P1 work)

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
src/runtime/finish.ts    # finish_task, auto-receipt plan, group spend, auto-learn
src/runtime/state.ts     # explicit session/turn state object (replaces module globals)
```

## Phases (each phase must keep tests2 + soak + mutation gates green)

### Phase 0 — baseline (done)
- c8 coverage script + nightly artifact; record per-file baseline.
- Keep P0/P1 mutation evidence as the regression gate for protocol/transcript/GC changes.
- No feature work mixed with a purely mechanical move unless the move is tiny and reviewed.

### Phase 1 — prompt assembly extraction (highest leverage, low behavior risk)
- Move static prefix + dynamic block construction into `src/runtime/prompt.ts` (or `src/prompt/`).
- Inputs: explicit snapshot object (`sessionId`, `role`, `goal`, `time`, `memories`, `skills`, `subtasks`, `coordination`, `contextNote`, …). No module globals.
- Test: byte-identical prompt for fixed fixtures vs current `queryLoop` output; `prefix-stability`; dynamic budget tests; group integration tests.
- Delete the corresponding ~300 lines from `queryLoop`.

### Phase 2 — finish/auto-receipt/spend/auto-learn extraction
- Auto-receipt already planned; move finish_task cleanup (`todo/taskRegistry/activeGoal`), group spend, and conditional auto-learn behind `postTurn()`.
- `finish_task` handler becomes a small pure state transition + side-effect list.
- Tests: `completion`, `p4-finish-edges`, `group-loop-guards`, `soak-groups`.

### Phase 3 — model-call extraction
- `callModel(ctx, provider, params)` owns AbortController/timer/stream/turn usage/telemetry; queryLoop no longer touches `abortCurrent` directly.
- Tests: `abort-signal`, `retry`, `prefix-stability`, `loop`.
- This should make timeout/abort behavior testable without the monolithic loop.

### Phase 4 — tool batch extraction
- `runToolBatch(ctx, plan)` owns permission pre-pass, concurrency (`withConcurrency`), file-index side effects, auto-verify, shell output redaction.
- Inject `askPermission`, `toolExecutor`, `emitEngine`, file-index hooks via context.
- Tests: `tool-execution`, `file-tool-limits`, `permission-mode`, `subtasks-security`, `loop`.

### Phase 5 — explicit state object / globals removal
- Replace the 63 top-level `let`s and mutable singletons with a `RuntimeState` instance created in `bootstrap()` and passed to handlers.
- Keep module-level constants/pure singletons read-only.
- Add seam methods that operate on the passed state; tests use fresh state per case (no manual reset checklist).
- Remove the growing reset helper list (`resetHistory`, `resetAutonomyState`, `resetAskState`, …).

### Phase 6 — checkpoint/rewind/slash command split
- Move slash command handlers out of `repl.ts` into domain modules (memory, sessions, groups, skills, debug/metrics).
- Keep `repl.ts` as bootstrap + dispatch/readline.

## Guardrails

- Never combine a mechanical move with a behavior change; move first, test byte/semantic equality, then change behavior separately.
- Keep `prefix-stability`, `prompt-budget-wire`, `group-loop-guards`, `group-autonomy-wake`, `transcript-boundary-adversarial`, `session-gc-adversarial`, `abort-signal`, `file-tool-limits`, `permission-mode` green.
- Track: file/function size, top-level mutable count, coverage of extracted modules, mutation checks for security/loop gates.
- Do not set a global coverage gate on `repl.ts`; set per-module thresholds after extraction.
- Out of scope for this plan: full thread depth, desktop UI, transcript segment rotation, GC CLI restore/global lock.
