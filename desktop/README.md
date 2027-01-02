# OrbLoop Desktop MVP

A small first-party desktop client for supervising the existing agent engine. It drives `src/engine.ts` over the JSONL protocol; it does **not** reimplement the agent loop or import `repl.ts` into the renderer.

## Run

**前置条件**：Node.js **22+**。下面带 `npm run ...` 的命令**都是仓库内脚本**——`npm i -g orbloop` 安装的用户既没有这些 script，包里也不含 Electron 二进制。npm 安装用户可用的桌面入口是包内 web server：`node <包安装目录>/desktop/server.mjs --open`。

```bash
# 0. 仓库内先安装依赖：npm install

# 1. local web mode (opens the default browser; tokenized localhost URL) —— 仅仓库内
npm run desktop
# or headless/printing the URL only —— 仓库内与 npm 安装用户都可用
node desktop/server.mjs --workspace "D:/path/to/project"
node <包安装目录>/desktop/server.mjs --open --workspace "D:/path/to/project"

# 2. native window + tray + OS notifications —— 仅仓库内可用（需 Electron devDependency）
npm run desktop:electron -- --workspace "D:/path/to/project"

# tests (real engine child with deterministic test providers) —— 仅仓库内可用
npm run test:desktop
```

- `--workspace <dir>` (or `ORBLOOP_DESKTOP_WORKSPACE`) selects the workspace and defaults to the current directory. It is validated at startup with the same shared rules as the engine's `workspace_check` / `switchWorkspace`: it must be an existing directory, not a filesystem root, not the home directory itself, and not a system directory (including `C:\Windows`). An empty `--workspace` is rejected (no silent fallback). The engine child is spawned with **cwd = that directory**; in desktop mode (`ORBLOOP_DESKTOP_WORKSPACE_CWD=1`, set by the bridge) that cwd wins over `security.workspaceRoot` from user/project config, so `status.workspace.root`, relative paths, bash cwd, write gates and session `meta.json.workDir` all agree. **Config/API keys**: the child cwd is the workspace, so `.env` and project `.orbloop/config.yaml` are read from the selected workspace (or supplied through the launcher environment); a repo-root `.env` is NOT loaded automatically when `--workspace` points elsewhere. The user-level `~/.orbloop/config.yaml` still applies, except its `workspaceRoot` is overridden in desktop mode. `ORBLOOP_DESKTOP_WORKSPACE_CWD` is internal/desktop-only; the CLI keeps `security.workspaceRoot` precedence.
- **Switch workspace** (Electron only; the sidebar has a workspace picker showing a folder icon + the current **folder name** and an `打开文件夹` / `选定工作区` action; the full path is only the tooltip, and the topbar sub no longer repeats it): the renderer can only ask the main process to open `dialog.showOpenDialog({ properties: ["openDirectory"] })` — it never passes a path. When the current session already has messages, the picker first shows a confirmation modal ("切换工作区会新建会话；旧会话仍保留在原来的工作区，不会丢失。"); a cancelled dialog changes nothing; selecting the same directory (or a case/symlink alias) is reported as `当前工作区未变化` without a "switched" toast, state reset or engine restart. The picked directory restarts the engine (`bridge.stop()` → new spawn cwd) and forces a **new session**. Sessions are scoped by `meta.workDir`: other-workspace sessions are hidden from the list and `continue` / `switchSession` refuses them (`resume <id>` still opens history in a new session). Refused: filesystem roots (`C:\`), the home directory itself, system directories (shared `bin/workspace-choice.js` rules used by both startup validation and live `workspace_check`), an invalid/missing directory, and any switch while a query is running. A `switching` lock covers validation→stop→start and rejects concurrent query/new/switch/fork/delete calls (HTTP 409; the renderer restores the typed text) instead of silently killing them. Case/symlink/junction aliases of the current workspace are a no-op. On success the renderer clears the old file viewer/diff and pending file-refresh timers. Nothing is persisted — `security.workspaceRoot` is overridden only for this process by the desktop cwd flag. `workspace_set` was removed; callers restart the engine in the new cwd. `desktop:web` has no Electron shell, so it shows the path read-only with no switch button.
- `--port 0` picks a random loopback port; the server binds `127.0.0.1` and prints a per-launch tokenized URL. The token is required for the page, SSE and all `/api/*` requests.
- `desktop:web` / `npm run desktop` needs no Electron binary. `desktop:electron` uses the Electron devDependency and is **repository-only** (npm-installed users do not get the script or the binary); `desktop/launch-electron.mjs` removes a host `ELECTRON_RUN_AS_NODE` variable so the GUI actually opens. In CI, `ELECTRON_SKIP_BINARY_DOWNLOAD=1` is used because only the Node-side bridge tests run there.
- **没有可分发安装包**：Electron 只在仓库内以 `devDependencies` 运行（`npm run desktop:electron`），不随 npm 包安装，也不提供打包/签名/自动更新/系统级安装包或云同步。npm 安装用户的可视化入口是包内 web 桌面（`node <包安装目录>/desktop/server.mjs --open`），其余场景用 CLI（`orbloop`）。
- Closing the Electron window hides it to the tray; the engine keeps running so a background query can finish and notify. Tray → **退出** or process exit actually stops the child. In browser mode, keep the browser page open (notifications also require the page to be open and notification permission).

## What is in the MVP

- **Chat stream**: `text_delta`, tool cards with arguments/results, cancel, history replay on resume/switch, text-only safe rendering (no `innerHTML` for model/server content).
- **Readable permission dialog**: title, risk badge, target, caution reason, details, bounded preview, countdown to expiry; **Deny (default) / Allow once**, plus a single-tool session scope and an **「其它所有工具」(all other tools)** scope that opens **its own confirm dialog** naming what it covers (`curl`/`docker`/`db`/`groups`) and what it spares (`write`/`edit`/`rm`/`bash`; `mkdir` and friends never ask anyway); never offered for those four carve-out tools, and never when `explicitOnly`; Esc = deny. `permission_timeout`/`permission_resolved` close the dialog; no auto-approval. `ask_request` gets its own question/options modal with Skip.
- **File review**: changed-files list (`session_files` + live `file_written`); click a file for a session baseline unified diff (captured for direct write/edit/rm, including non-git folders), else `git diff`, else bounded current-file preview (`file_preview`; images as data URLs, binary/missing states). Baseline is in-memory only (lost on engine restart) — after restart git diff/preview remain, otherwise the UI says no baseline. No file restore/undo.
- **Sessions**: list from `session_list`, new session, switch sessions (`continue <id>` + pinned `ORBLOOP_SESSION_ID` so the same id and transcript are reused; a switch is refused while a query is running). **Fork** (`分叉`, `/api/session/fork`): copies the current conversation history into a new session id, keeps the original untouched, and switches to the fork. **Delete** (row `删除`, `/api/session/delete`): confirmation modal; permanently removes `sessions/<id>/` (transcript, session-state, meta, checkpoints, sidechains; no undo). It never touches workspace files, Git history or global memory. Active sessions and sessions still held by another live instance are refused (engine active-session guard + `instances_list` live-owner check); delete is also refused while a query is running. One active session per window.
- **Status bar**: model provider/name, cumulative/last tokens, context occupancy bar (`ctxUsage/ctxWin`), daily cost/limit, permission mode, busy/queued state. Refreshed by `status` + live `usage/context/state` events.
- **Away notifications**: Electron main sends an OS notification on completion/error/permission-needed/ask-needed when the window is unfocused/minimized; click focuses the window. Browser mode uses the Web Notifications API when the page is hidden and permission is granted. Notifications never auto-approve a permission.
- **Freeze scope**: no settings platform, KB/skills/workflows/groups editors, mobile/cloud/multi-user, auto-update/signing, remote access, new tools or channels. See `docs/desktop-mvp-plan.md` for the scope and gaps.

## Safety notes

- Local only: HTTP server binds `127.0.0.1`; random token; page/API/SSE authenticated; CSP restricts scripts to self and images to self/data; Electron uses `contextIsolation`, no `nodeIntegration`, blocks navigation/window-open, and disallows remote content.
- Permission dialogs show a **redacted, bounded summary** (`security/permission-summary.ts`) — raw args are kept out of the display; `explicitOnly` (caution-confirm) never offers "always allow all". All decisions still pass through the engine's central permission/JIT gates.
- Background runs still obey `ask` mode: if a permission is needed while you are away, the app notifies you, waits up to the engine timeout (120s default), then **denies** and the run continues with the blocked result. Do not use `bypass` to make unattended runs "just work".
- The engine child is owned by the desktop process. If the app is fully quit (tray Quit / killed), runs stop; use the CLI/daemon if you need true detached background jobs.

## Files

- `bridge.mjs` — `EngineBridge`: spawn/resume/switch engine children (child cwd = selected workspace), event ring, request helpers, session/files/status/file-op methods, `switchWorkspace`.
- `server.mjs` — tokenized local HTTP + SSE server and CLI entry.
- `renderer/` — `index.html`, `styles.css`, `app.js` (plain DOM, no build).
- `electron-main.cjs`, `preload.cjs`, `launch-electron.mjs`, `assets/icon.png` — native shell, tray and OS notifications, and the workspace-switch IPC/dialog.
- `tests/desktop.test.mjs` — 10 tests: 8 against real engine children (auth/snapshot/chat/status/preview/new-switch; permission/file_diff; session fork/delete with active + live-owner guards; launched-cwd and selected-workspace; workspace-switch busy/root/home/system refusals + restart; config `workspaceRoot` override; query-during-switch lock) plus 2 static checks (spawn spec; renderer workspace label). Sessions are workspace-scoped and `session_id` traversal is rejected.
