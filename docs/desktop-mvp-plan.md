# Desktop MVP plan — freeze features, make the agent usable to supervise

Status: **implemented in v1.25.0** (the analysis below is kept as the scope boundary; see "Implementation record" at the end for what landed, deltas and gaps). `src/engine.ts` remains the JSONL child protocol; the first-party client lives in `desktop/`.

## Decision

**Yes — freeze product features after the v1.24.3 full test/CI pass, then build one small desktop MVP.** Freeze *new product surface*, not engineering work:

- **Frozen**: new built-in tools, channels (WeChat/MCP/others), providers, autonomy/workflow/recipe features, new config knobs and new editors.
- **Allowed**: bug/security fixes; additive engine protocol needed for the six desktop capabilities; tests/docs; desktop UI/supervisor.
- **Timebox**: keep v1.24.x as maintenance; v1.25 is the desktop MVP. Exit the freeze only after the acceptance list below plus full tests/soak/mutation/CI are green.
- **Do not** build a settings platform, plugin marketplace, group/KB/workflow/auth editors, mobile/cloud/multi-user, auto-update/signing, or a second agent loop. The desktop must drive the existing engine, not reimplement it.

Rationale: backend capability is already broad (chat/tool protocol, permissions, diffs/preview, sessions, telemetry, notifications), but there is no first-party client in this repo. Adding more backend features increases permission/event/UI surface faster than it increases usable value; the next bottleneck is supervised usability.

## Current contract vs. the six required capabilities

| UI capability | Engine side today | Gap before "minimal usable" |
|---|---|---|
| Chat stream + tool calls + streaming | `ready`, `history`, `state`, `text_delta`, `tool_use_start/stop`, `tool_result`, `usage`, `context`, `done`, `error`; `session_history` re-push | Mostly ready. Bind deltas to the single active query id (single-flight); replay via `history`; define tool-card pairing by `tool_use_start.stop.id` ↔ `tool_result.toolCallId`. Add a stable message/turn id if the supervisor mixes reconnects. |
| Permission confirmation **readable** | `permission_request {id, tool, args}` → `permission_decision {reqId, allow, scope}`; `ask_request/ask_answer`; 120s auto-deny | **Biggest gap.** `caution` is not passed to the delegate / event; no risk label, human summary, expiry or preview. A raw args JSON dialog is not "看得清". Needs additive fields + summary helper (below). |
| File diff & preview | `file_preview` (text 64KB / image 1.5MB / binary / missing), `git_file_diff`, `git_status`, `session_files`, `file_written` (incl. delete in v1.24.1) | Works for git preview/diff and current-file preview. **No before/after diff for non-git folders**; no pre-image baseline for write/edit; preview is bounded and must show `truncated`/missing/binary states. |
| Session list & switch | `session_list`, `session_history` (current engine only), `session_delete`, `session_fork`; `resume <id>`/`continue <id>` only at CLI/child startup | No in-process switch/resume command. Supervisor should spawn one engine child per selected session (`resume <id>`), cancel/close the previous only when idle, and define what happens to an in-flight query/permission. Session list + owner/liveness need a small contract test. |
| Model / usage / context status bar | `config_get` (model/provider/limits), `usage` (tokens/cache/context), `context` (ctxUsage/ctxWin), `state`, `balance`, `history.usageState` (persistent tokens) | Pieces exist but no single initial snapshot. On connect/reconnect the UI must issue `config_get` + `session_history` and tolerate zero-usage (no `context` emitted when 0). Add a small `status` snapshot (model, provider, token usage, ctx, cost/limits, permissionMode, workspace) or emit it in `ready`. USD/cost is not in `usage` today. |
| Background completion notification | `done`/`error` events; model-invoked `orbloop:notify` tool (OS toast) | No automatic host notification, no notification for waiting permission/ask, no timeout event (120s deny is silent to UI beyond the missing decision). The app/tray must stay alive; if the app is closed, the engine child dies. Default `ask` mode can block a background run; do not auto-approve to avoid that. |

## Recommended shape

- **Shell**: Electron main process + local web renderer (plain TS/Preact is enough) that spawns `src/engine.ts` as a child over JSONL stdio. Electron is the shortest path because the backend is Node/TS and OS notifications/tray/window focus are built in; Tauri adds a Rust/webview toolchain for little MVP value. If an installable UI is preferred, a local-only web app + tiny tray launcher is an alternative, but browser notifications while the app/tab is closed are not reliable.
- **Supervisor** in the main process:
  - one child per active session; `session_list` from a lightweight child or supervisor; switch = wait for idle (or explicit cancel) → stop old child → spawn `engine resume <id>` → consume `ready`/`history`/status;
  - never switch silently during a query; block or ask; cancel pending permissions/asks deterministically and close their modals;
  - local only: bind `127.0.0.1`, per-launch token if a webview is served over HTTP, CSP, `contextIsolation`, no `nodeIntegration`, no remote content.
- **Do not** import `repl.ts` into the renderer or duplicate query/tool logic; all agent actions go through the engine protocol.

## Backend work before/with the UI (additive, small, testable)

1. **Permission clarity**
   - Pass `caution` through `PermissionDelegate` (`askPermission`/`permission-ask` already computes it for the CLI path) and emit `permission_request` with `{id, tool, args, caution?, risk?, summary?, explicitOnly?, expiresAt?}`.
   - A pure `summarizePermission(tool, args, caution)` helper: human tool label; command/path target; caution/danger reason; cwd/outside-workspace flag; redacted/truncated args (never raw secrets); for write/edit a bounded diff preview; for bash the command plus classifier reason.
   - Emit `permission_timeout` (or `permission_resolved {allowed:false, reason:"timeout"}`) so the modal does not hang; keep deny-by-default.
   - `ask_request` stays a distinct modal with options/free text; timeout event already exists (`ask_timeout`).
2. **Status snapshot**: a `status` event/command: active model/provider, token totals, `ctxUsage/ctxWin`, daily/session cost + limits, permission mode, workspace, busy/queued state. `ready` can carry it; reconnect can request it.
3. **Diff review**: keep git diff/preview; for non-git workspaces capture a bounded pre-image for write/edit targets (and reuse the v1.24.1 before/after bash snapshot idea), emit a per-turn changed-files/diff handle; expose `file_diff {path, turnId?}` with size caps, binary/missing/truncated states. Do not promise file restore/undo unless implemented (rewind does not restore files today).
4. **Session supervisor contract**: document/verify `resume <id>` history + `session_list` shape/order; test switching an idle engine, refusing/queuing a switch during a query, and closing pending permission/ask state.
5. **Completion notification**: main process listens to `done`/`error`/`permission_request`/`ask_request`; when the window is unfocused/minimized, show an OS notification (click focuses the session), tray badge for waiting permission; notify on completion even for short runs if the user is away. Use safe text (no secrets in notification body), rate-limit/dedupe per query. Keep the tray process alive for background runs; no claim of "works with app closed".

## MVP scope and non-goals

**In (only these):** one window; session list/new/switch; streaming chat with tool cards; permission/ask modals that are readable and fail-closed; file list + preview + diff (git first, non-git baseline); status bar (model / tokens / context / cost); tray + completion and permission-needed notifications; cancel.

**Out:** multi-agent/group visualization beyond existing peer events; KB/skills/workflows/recipes editors; settings screens beyond model, permissions, workspace; theme marketplace; mobile/cloud/sync; auto-update/signing; remote access; file restore; new tools/channels.

## Delivery order and acceptance

1. **P0 — safety and trust**: permission clarity (`caution` + summary + expiry + timeout), status snapshot, supervisor/session switch, streaming chat + cancel. Acceptance: every dangerous prompt shows tool + exact target/command + why + only valid choices (caution-confirm never offers "always allow all"); deny/timeout preserves state; switching during a query cannot lose it silently.
2. **P1 — review**: changed-files list + diff/preview; git works; non-git shows a bounded baseline or an explicit "no baseline" status; deletions remove rows; preview handles binary/large/missing.
3. **P2 — away**: OS completion notification, permission/ask-needed notification, tray focus/click; app stays alive when window minimized; no auto-approval under default `ask`.
4. **P3 — ergonomics**: keyboard shortcuts, reconnect/history, error states, session titles/rename? (not before P0–P2).

Suggested exit criteria: a user can start a session, watch streaming + tool calls, understand and answer every permission request, review every changed file, switch sessions without losing work, see model/token/context/cost, and leave the app minimized while a run finishes or waits for permission — with full `test:coverage`/soak/mutation/CI green and `:any`/empty-catch ratchets not regressing.

## Risks

- Permission dialog quality is a **backend contract** problem first; a pretty modal over `{tool,args}` still isn't clear.
- Non-git diff needs pre-images; retrofitting after UI work would force a protocol change — do it in P1 or explicitly mark non-git diff as preview-only.
- Background runs in `ask` mode will block on permissions; the honest behavior is notify + timeout/deny, not silent bypass. Pre-approve only via explicit mode/session grant.
- Electron adds a separate dependency/build/release surface; keep it out of `src/` coverage gates, with its own typecheck/tests, and keep the engine protocol as the only integration boundary.

## Implementation record (v1.25.0, 2026-12-23)

**Delivered** — all six capabilities have a working local web path and an Electron shell:

- `desktop/bridge.mjs` owns one `src/engine.ts` child per active session (spawn via `tsx` with `ORBLOOP_ENGINE=1`; strip inherited `ORBLOOP_SESSION_ID`/`ORBLOOP_AGENT_ID` for a new session). Switching to an existing session uses **`continue <id>` + pinned `ORBLOOP_SESSION_ID=<id>`** so the **same** id/transcript is reused; bare `resume <id>` intentionally forks history into a fresh id, so the proposal's "spawn resume <id>" wording was corrected in implementation. Switching/new-session is refused while busy. `stop()` sends `exit` and waits up to 1.8s for finalize/save (a 150ms cutoff broke resume by leaving session dirs unsaved).
- `desktop/server.mjs`: 127.0.0.1 HTTP + SSE, random per-launch token on page/API/SSE, static renderer assets, Node built-ins only; `desktop/renderer/` is plain DOM with no build step and text-only rendering.
- Engine additions: `permission_request` (`summary`, `caution`, `explicitOnly`, `expiresAt`), `permission_resolved`, `permission_timeout`; `status` snapshot; `file_diff`; pre-images captured for allowed direct `write`/`edit`/`rm` in `tool-batch`. `src/security/permission-summary.ts` produces redacted, bounded titles/targets/details/previews; `src/session/file-diff.ts` is a bounded memory-only baseline store + unified diff.
- UI: chat streaming/tool cards/cancel/history, session sidebar/new/switch, **fork current session** (`/api/session/fork`; copy history into a new id, auto-switch, original preserved) and **delete non-active session** (`/api/session/delete`; confirmation modal, permanent session dir removal, engine active-session guard + `instances_list` live-owner check, busy refusal), permission and ask modals (Deny default/Esc, Allow once; session/all hidden for `explicitOnly`; countdown; timeout closes and denies), file list + baseline diff → git diff → preview fallback, status bar (model/tokens/context/cost/mode), Electron tray + hide-to-tray + unfocused OS notifications, browser notification fallback in web mode. (Fork/delete wiring added in v1.25.2; the original v1.25.0 UI had a dead `/api/session/fork` route and a README `session_delete` claim with no route/UI.)

**Verification** — `tests2` 574/574, overall 83.73/76.14/84.19 (v1.25.2 rerun), 67 gates (new `permission-summary.ts` and `file-diff.ts` gated); `desktop/tests` 3/3 (auth, snapshot, chat stream, status, preview, new/switch with history replay; permission over API, allow-once write, file_diff review; fork + delete with active/live-owner guards); typecheck/imports/catches/dead/any green; mutation 11/11; legacy 15/15; soak 120+20. A hidden Electron window smoke verified connect → permission modal → allow → write → final text → files → diff with 0 console errors, and a v1.25.2 smoke verified fork → auto-switch → delete confirmation → delete original (fork retained), 0 console errors (not part of CI; Electron GUI is manual opt-in).

**Deferred / not claimed** — no file restore/undo; baselines are memory-only and write/edit/rm-only (bash in non-git folders falls back to preview/git diff); one active engine/session per window; Electron GUI/tray/OS notifications are not CI-tested; no packaging, signing, auto-update, remote access, settings/KB/group/workflow editors, or mobile/cloud; browser notifications need the page alive. See `desktop/README.md` and `CHANGELOG.md` for the user-facing boundary.

**CI evidence** — main `tests` [51353490064](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353490064) and tag `v1.25.0` `tests` [51353541642](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353541642) green on Windows+Linux; nightly `soak` [51354450692](https://github.com/zhi-zhi-z/orbloop/actions/runs/51354450692) green (500+50 soak, coverage gates, mutation).


## Implementation record (v1.25.5, 2026-12-26) — selected workspace is real + switchable

**Delivered** (merged PR #21, then hardened by the v1.25.5 audit):

- `--workspace <dir>` / `ORBLOOP_DESKTOP_WORKSPACE` is validated at startup by shared `bin/workspace-choice.js` rules (existing dir; refuses filesystem root, home itself, system dirs incl. `C:\Windows`; empty value rejected). The engine child is spawned with **cwd = the selected directory**; `ORBLOOP_DESKTOP_WORKSPACE_CWD=1` makes `bootstrap()` override any `security.workspaceRoot` from user/project config, so `status.workspace.root`, read/write gates, bash cwd, `workspace_get` and `meta.workDir` agree. CLI keeps config precedence.
- Electron main exposes a no-argument `pickWorkspace` IPC using `dialog.showOpenDialog({ properties: ["openDirectory"] })`; the renderer never supplies a path. `切换` stops the old engine, starts a **new session** in the picked directory, and refuses while busy or while another switch is in progress. A `switching` lock spans validate→stop→start; queries/new/switch/fork/delete reject during it (HTTP 409; renderer restores typed text) rather than being silently killed. `workspace_check` carries a correlation `id`.
- Sessions are workspace-scoped by `meta.workDir`: other-workspace sessions are hidden and can't be `continue`d/`switchSession`-ed; `resume <id>` still opens history as a new session. `workspace_set` was removed (a half-switch that changed gates without cwd/session); callers restart the engine in the new cwd. Session ids are validated (`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`); case/symlink aliases of the current path are no-ops; the renderer clears the old viewer/diff/timer on switch.
- **Config note**: `.env` and project `.orbloop/config.yaml` are read from the engine child cwd (the selected workspace) or from the launcher environment; a repo-root `.env` is not inherited automatically when `--workspace` points elsewhere. User-level `~/.orbloop/config.yaml` still applies except `workspaceRoot`, which desktop cwd overrides.
- **Tests**: `desktop/tests/desktop.test.mjs` now **10/10** (8 against real engine children + 2 static spawn-spec/renderer checks), covering launched-cwd, selected workspace, `workspaceRoot` override, workspace switch (busy/root/home/system refusal, restart/new session), config override, query-during-switch rejection, cross-workspace session hiding/refusal, session-id traversal and renderer cleanup.
- **Verification**: full tests2 **600/600**; desktop 10/10; coverage **84.66/75.81/85.66**; evidence and stability acceptance criteria in `docs/stability-acceptance-2026-12-26.md`. Electron GUI remains manual; workspace selection is not persisted across launches; no file restore/undo or new tools/channels.
