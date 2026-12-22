# Ouroboros — The Agent OS

CLI-native AI agent with full terminal integration. Built with TypeScript, runs on Node.js 22+.

Current release: **v1.23.0** — see [CHANGELOG.md](CHANGELOG.md) for the P0–P6, A2–B4, P0/P1 adversarial, post-1.0.0 security hardening, Phases 1–8 runtime refactors, security audits, v1.9.0 P0 hotfix, v1.10.0 lock/cost/config, v1.11.0 durable rewind, v1.12.0–v1.14.0 empty-catch/observability, v1.15.0 WeChat shared runtime, v1.16.0 shared secret redaction, v1.17.0 verification/closure, v1.18.0 path-aware command actions + fast snapshots v1.19.0 hybrid async snapshots/JIT secret persistence/Linux CI and v1.20.0 structural refactors (autonomy / engine API / session persistence) v1.20.1 unused-import/dead-export cleanup and v1.21.0 engine/persist tests + JIT cross-process/Windows ACL hardening v1.22.0 engine API context injection and v1.23.0 MCP/inbox sanitization, global daily USD, rm-delete diffs, engine.ts coverage + repl ratchet + docs refresh, including breaking/upgrade notes.

```
    ____  _    _ _____   ____  ____   ____  _____   ____   _____
   / __ \| |  | |  __ \ / __ \|  _ \ / __ \|  __ \ / __ \ / ____|
  | |  | | |  | | |__) | |  | | |_) | |  | | |__) | |  | | (___
  | |  | | |  | |  _  /| |  | |  _ <| |  | |  _  /| |  | |\___ \
  | |__| | |__| | | \ \| |__| | |_) | |__| | | \ \| |__| |____) |
   \____/ \____/|_|  \_\\____/|____/ \____/|_|  \_\\____/|_____/
  ═══════════════════════════════════════════════════════════════
  Ouroboros v1.0 — The Agent OS
```

---

## Quick Start

```bash
# 1. 克隆仓库
git clone https://github.com/zhi-zhi-z/ouroboros-agent.git
cd ouroboros-agent

# 2. 一键安装
install.bat

# 3. 配置 API Key
cp .env.example .env
# 编辑 .env，填入你的 API Key（支持 DeepSeek / OpenAI / 硅基流动 等）

# 4. 启动
npx tsx src/repl.ts

# 5. (可选) 全局安装
npm link
ourob
```

**前置条件：** Node.js >= 22.0.0

---

## Slash Commands

| Command | Description |
|---|---|
| `/help` | Show all commands |
| `/memory` | Memory stats (working + long-term) |
| `/memory migrate [--apply]` | Split legacy shared working facts into per-session files (dry-run by default) |
| `/memory migrate --rollback [backup]` | Restore the pre-migration legacy file, remove migrated session facts, clear tombstones |
| `/sessions` | List recent sessions (💾 = resumable) |
| `/resume <id>` | Resume a paused workflow `<id>` [`[feedback]`] |
| `/skills` | List installed Claude Code skills |
| `/install <name>` | Install a skill from GitHub |
| `/checkpoint` | Save a session checkpoint |
| `/switch` | Open model config UI on `127.0.0.1` with a per-launch tokenized URL (local only) |
| `/tasks` | Show task tree |
| `/history` | Show command history |
| `/sandbox` | Show sandbox status |
| `/recipe` | Manage recipes: `list` · `run <trigger>` · `save <name>` · `forget <trigger>` · `new` |
| `/fork` | Fork current session |
| `/rewind` | Show checkpoints |
| `/diff` | Show git working tree diff |
| `/metrics` | Show live telemetry (tokens, cache hit, tools, latency, compression) |
| `/debug` | Show debug server status |
| `/instances` | List other running Ouroboros instances (multi-open) |
| `/send <id> <msg>` | Send a message to another instance's inbox |
| `/clear` | Clear screen |
| `/exit` | Save and exit (or `/quit`) |

> 注：`/resume <id>` 在 REPL 内恢复的是**暂停的 workflow**。进程内 `/session <id>` 切换已禁用（会混用当前会话状态）；**继续同一会话**请退出后运行 `ourob continue <id>`，**把旧历史打开到新会话**请运行 `ourob resume <id>`。`/session`（不带参数）仍可列出会话。

---

## CLI Commands

```bash
# Start interactive REPL
ourob

# Continue the SAME session (same id/transcript/memory/goal; refuses if live elsewhere)
ourob continue <session-id>

# Open a saved session's history in a NEW session (fork; new session-id)
ourob resume <session-id>

# List sessions (no REPL startup)
ourob sessions

# List running instances + their blackboard state (no REPL startup)
ourob instances

# Send a message to another running instance (no REPL startup)
ourob send <session-id> <message>
```

> 多开：可以在多个终端各开一个 `ourob`，共享同一工作目录互不干扰（端口自动回退，内存/历史写入加锁合并，git 自动提交带锁重试）。实例间通过黑板（`~/.ouroboros/instances/<session-id>.json`）互通状态：每个实例在开始任务时上报 `state: reasoning + currentTask`，任务结束后把**最近完成的任务与结果摘要**（`lastTask`/`lastResult`）持久化到黑板，所以其他实例即使空闲也能回答"对方刚才在做什么"；系统提示词会注入其他实例的完整会话 ID。通过 inbox（`~/.ouroboros/instances/<id>/inbox/`）互发消息；已读消息保留 7 天后自动清理（未读永不清理；启动时与每小时各扫一次）。**Agent 自主对话**：提问方用 `ouroboros:ask <会话ID> <问题>` 阻塞等待回复（至多 120s，超时可重试或转问别的实例）；每个空闲实例的后台应答器会自动回答收到的 `ask`（只读工具、有界轮次、永不递归问别人），`send_message` 仍是单向留言（收件方下次提问时浮现）。可用 `config.yaml` 的 `coordination.autoReply: false` 关闭自动应答。实例名：环境变量 `OUROBOROS_INSTANCE_NAME` → `config.yaml` 的 `coordination.name` → 会话 ID 前 8 位；设备名：`OUROBOROS_DEVICE`（默认主机名）。

---

## Built-in Tools

### File Operations
| Tool | Description |
|---|---|
| `ouroboros:read` | Read a text file with offset/limit |
| `ouroboros:write` | Write content to a file atomically |
| `ouroboros:edit` | Surgical string replacement in a file |
| `ouroboros:ls` | List directory contents |
| `ouroboros:mkdir` | Create directory recursively |
| `ouroboros:rm` | Delete file/directory (with safety guards) |
| `ouroboros:find` | Find files by name pattern |
| `ouroboros:view` | Browse directory tree |

> **File-tool limits**: `ouroboros:read`, `ouroboros:edit` and `ouroboros:write` cap text content at **8MB** (`OUROBOROS_MAX_TEXT_FILE_BYTES`, min 512); oversized reads/edits/appends are rejected before loading or writing. Use `grep`/`bash` (`head`/`tail`/`rg`) for huge logs. `read` truncates the returned text and redacts common secret shapes (quoted/unquoted API keys, `sk-…`, `ghp_…`, Bearer tokens) on the bounded output only.

### Search
| Tool | Description |
|---|---|
| `ouroboros:search` | Search code with regex (rg > grep > Node.js fallback) |
| `ouroboros:grep` | Line-level text search |

### Network
| Tool | Description |
|---|---|
| `ouroboros:curl` | HTTP request (GET/POST/headers/body) via Node.js fetch |
| `ouroboros:webfetch` | Fetch web page + strip HTML to readable text |
| `ouroboros:websearch` | Search the web (DuckDuckGo → Bing fallback, no API key) |
| `ouroboros:github` | GitHub API (read PRs, issues) |

### Execution
| Tool | Description |
|---|---|
| `ouroboros:bash` | Execute shell commands (spawn, streaming, timeout, exit code) |

### Memory & Planning
| Tool | Description |
|---|---|
| `ouroboros:memory` | Search/recall working + long-term memory |
| `ouroboros:save_memory` | Persist important facts |
| `ouroboros:correct_memory` | Correct wrong memories |
| `ouroboros:plan_tasks` | Create structured task plan |
| `ouroboros:update_todo` | Update task status (pending → in_progress → completed) |
| `ouroboros:finish_task` | Explicitly end the turn; `status: "blocked"` records `TASK_BLOCKED` and surfaces the reason |

### Skills & Ecosystem
| Tool | Description |
|---|---|
| `ouroboros:load_skill` | Load Claude Code skill instructions |
| `ouroboros:notify` | Send desktop notification |
| `ouroboros:git` | Git read-only queries (status, diff, log, show) |
| `ouroboros:docker` | Docker operations (ps, logs, build) |
| `ouroboros:db` | Database query (read-only SELECT) |

### 多实例协同 (Multi-instance)
| Tool | Description |
|---|---|
| `ouroboros:ask` | Ask another running instance a question and block for its reply (≤120s); exact duplicate within 2 min is suppressed, and each turn is capped at 4 asks / 2 per target |
| `ouroboros:send_message` | Send a one-way note; `kind`: task/result/question wake, status/chat do not |
| `ouroboros:instances` | List other running instances + their state/current task |
| `ouroboros:group_report` | Lead-only final report for a group round (end marker; emits `group_report`) |

**Group protocol (core-only):** expected behaviour matrix and residuals are documented in [docs/group-protocol-contract.md](docs/group-protocol-contract.md).

- `send_message` accepts `kind`: `task` (default), `result`, `question` wake the recipient; `status` and `chat` do not wake. `chat` is marked read and dropped from prompts; `status` stays visible as labeled background.
- A woken lead auto-replies `status`; a woken member auto-replies `result`; a member woken by another member also CCs the lead (only when it actually auto-replies).
- **Loop guard**: a member (or ungrouped agent) woken only by a peer's `result` does **not** auto-ACK it, breaking the member↔member result ping-pong. `task`/`question` wakes keep auto-receipt; the lead still replies with a non-waking `status`.
- Lead `task` dispatch sets a finalize guard: when members go idle and the lead has not called `group_report`, one `[FINALIZE]` nudge asks for the report.
- `group.yaml` `autonomy` caps: `onMessageCooldownSec` (default 10), `maxTurnsPerHour` (30), `maxTokensPerHour` (200000); `group_set_autonomy` accepts all of them. The turn/token budget is shared across members via `groups/<id>/autonomy-spend.jsonl`; records older than the rolling hour are compacted hourly and when the ledger exceeds 32KB.

---

## Architecture

### ReAct Engine
```
User Input → Reason (LLM streaming) → Act (Tool execution) → Review → Repeat
```

- **No hard step limit** — agent runs until task complete
- **Intelligent termination** — detects completion, empty turns, repetitive patterns
- **Streaming output** — real-time text and tool call display
- **Spinner** — visual feedback during tool execution

### Error Recovery
- **Root cause analysis** — auto-classifies 400/context/timeout errors
- **Auto strategy switch** — injects recovery prompts on repeated failure
- **Auto-verify stop** — after edits, `tsc`/lint runs; two consecutive failures on the same plan step cancel that step and log `AUTO_VERIFY_BLOCKED` instead of looping forever
- **Checkpoint rollback** — restores clean state on corruption
- **Failure memory** — remembers failed strategies to avoid repetition
- **Ctrl+C interrupt** — once to cancel the in-flight LLM stream (the AbortSignal reaches the SDK) or running tools, twice to save and exit

### Multi-Channel (CLI + WeChat)
- **CLI REPL** — full terminal agent with slash commands
- **WeChat Work Bot** — same engine via 企业微信回调
- **Shared state** — conversation history, memory, tools shared across channels
- **Auto tunnel** — Cloudflare Tunnel auto-launch for WeChat callbacks

---

## Configuration

### Step 1: Get an API Key

Ouroboros 使用 OpenAI 兼容 API，支持几乎所有大模型供应商。选一个：

| 供应商 | 获取 API Key | 价格 | 推荐模型 |
|---|---|---|---|
| **DeepSeek** | [platform.deepseek.com](https://platform.deepseek.com/api_keys) | 极低 | `https://api.deepseek.com` |
| **OpenAI** | [platform.openai.com](https://platform.openai.com/api-keys) | 高 | `https://api.openai.com/v1` |
| **硅基流动** | [siliconflow.cn](https://siliconflow.cn) | 低 | `https://api.siliconflow.cn/v1` |
| **阿里百炼** | [bailian.console.aliyun.com](https://bailian.console.aliyun.com) | 中 | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| **智谱 GLM** | [open.bigmodel.cn](https://open.bigmodel.cn) | 中 | `https://open.bigmodel.cn/api/paas/v4` |
| **Moonshot Kimi** | [platform.moonshot.cn](https://platform.moonshot.cn) | 低 | `https://api.moonshot.cn/v1` |

> 只要是 OpenAI 兼容的 API（`/v1/chat/completions` 端点）都能用。

### Step 2: 创建 .env 文件

```bash
cp .env.example .env
```

编辑 `.env`，填入你的 API Key：

```bash
# 必填：至少配一个 LLM 供应商
DEEPSEEK_API_KEY=sk-xxxxxxxxxxxxxxxx

# 如果用 OpenAI
# OPENAI_API_KEY=sk-xxxxxxxxxxxxxxxx
```

### Step 3: 配置模型供应商

编辑 `.ouroboros/config.yaml` 的 `providers` 部分。

**用 DeepSeek（默认）：**
```yaml
providers:
  - name: deepseek
    type: openai
    apiKey: ${DEEPSEEK_API_KEY}
    baseUrl: https://api.deepseek.com
    models:
      - deepseek-v4-pro       # 复杂推理
      - deepseek-v4-flash     # 快速执行
```

**用 OpenAI：**
```yaml
providers:
  - name: openai
    type: openai
    apiKey: ${OPENAI_API_KEY}
    baseUrl: https://api.openai.com/v1
    models:
      - gpt-4o
      - gpt-4o-mini

modelOverrides:
  "builtin:coordinator":
    provider: openai
    model: gpt-4o
  "Worker":
    provider: openai
    model: gpt-4o-mini
```

**用硅基流动（国内便宜）：**
```yaml
providers:
  - name: siliconflow
    type: openai
    apiKey: ${SILICONFLOW_API_KEY}
    baseUrl: https://api.siliconflow.cn/v1
    models:
      - deepseek-ai/DeepSeek-V4-Pro
      - Qwen/Qwen3.5-Plus
```

**多供应商混用：**
```yaml
providers:
  - name: deepseek
    type: openai
    apiKey: ${DEEPSEEK_API_KEY}
    baseUrl: https://api.deepseek.com
    models:
      - deepseek-v4-pro
  - name: openai
    type: openai
    apiKey: ${OPENAI_API_KEY}
    baseUrl: https://api.openai.com/v1
    models:
      - gpt-4o

# Coordinator 用最强的，Worker 用最快的
modelOverrides:
  "builtin:coordinator":
    provider: openai
    model: gpt-4o
  "Worker":
    provider: deepseek
    model: deepseek-v4-flash
```

### Thinking / reasoning control

`modelOverrides` entries (and the legacy `model.thinking`) accept `thinking`:

| Value | Behavior |
|---|---|
| `auto` (default) | Legacy behavior: when tools are present, request `thinking: {type: "disabled"}`; for tool-less chat leave the provider default alone. |
| `disabled` | Explicitly request `thinking: {type: "disabled"}` even when no tools are present (important for cache/A-B probes and tool-less reasoning-heavy models). |
| `enabled` | Explicitly request thinking/reasoning. |

```yaml
modelOverrides:
  "builtin:coordinator":
    provider: deepseek
    model: deepseek-v4-pro
    thinking: auto
  "Worker":
    provider: deepseek
    model: deepseek-v4-flash
    thinking: disabled
```

Precedence: `modelOverrides[agent].thinking` → `model.thinking` → `auto`. The flag maps to the OpenAI-compatible `thinking` request field (`thinkingField()`); providers may ignore it — DeepSeek/SiliconFlow honor it, while some models (e.g. GLM-5.3-Flash) cannot truly disable thinking and should be excluded from controlled cache comparisons.

### 模型角色说明

| 角色 | 用途 | 推荐模型 |
|---|---|---|
| **Coordinator** | 主推理引擎，复杂规划 | 最强模型 (gpt-4o / deepseek-v4-pro) |
| **Worker** | 工具执行 | 快速模型 (gpt-4o-mini / deepseek-v4-flash) |
| **Specialist** | 专业技能 | 中等模型 |

### Permission modes & local config UI

`permissions.defaultMode` (or env `OUROBOROS_PERMISSION_MODE`) controls the dangerous-tool permission prompt:

| Mode | Behavior |
|---|---|
| `ask` (default) | Prompt for every dangerous tool; non-TTY / no prompt delegate denies. |
| `accept-edits` | Auto-allow file edit tools (`write`, `edit`, `mkdir`); outside-workspace writes, `bash` and other dangerous tools still prompt. |
| `bypass` | Auto-allow all permission prompts. Hard guards still apply: system-path write blocking, dangerous-command classification, group/autonomy gates. |

`defaultMode` is read at startup; restart Ouroboros after changing `config.yaml` or `OUROBOROS_PERMISSION_MODE`. `/switch` saves config but does not hot-reload permission mode or providers.

`/switch` starts a **loopback-only** (`127.0.0.1`) config server with a per-launch random token in the URL; root/API require Bearer/cookie/query token, Host/Origin allowlists block DNS rebinding/CSRF, request bodies are capped at 64KB, `/api/env` returns only key presence (never secret values), and config writes are atomic (0600). The server auto-closes after **30 min idle** (`OUROBOROS_SWITCH_TTL_MS`, min 1000ms). `/api/config` does **not** modify `.env`: edit `.env` manually and restart to change API keys.

---

## Session Persistence

Every session is auto-saved to `~/.ouroboros/sessions/<session-id>/`:

- `meta.json` — session metadata (timestamp, model, config)
- `session-state.json` — conversation history, memories, agent state
- `transcript.jsonl` — full event log

**继续同一会话**：`ourob continue <session-id>` —— 复用原 sessionId，保留 transcript、per-session memory、goal/plan、group 身份和累计用量；如果该 session 正被另一个实例打开，会拒绝启动。
**打开旧历史到新会话**：`ourob resume <session-id>` —— 读取旧 transcript/session-state，但分配新的 sessionId；旧会话保持原样（fork 语义）。
`transcript.jsonl` 是完整事件日志，即使没有 `session-state.json` 也可通过 CLI 回放恢复。进程内 `/session <id>` 切换已禁用。

### Transcript bounds & session GC

- **Bounded replay**: `TranscriptReader.readAll()` / `readBounded()` replay a huge transcript from a line-aligned **tail window** (default 4MB, override with `OUROBOROS_TRANSCRIPT_TAIL_BYTES`) instead of loading the whole file. A window starting exactly after a newline keeps the full first line; mid-line cuts skip the partial line (UTF-8/CRLF safe). `resume` surfaces a warning, prepends a `[Transcript truncated: …]` system marker, and returns self-consistent history (orphan tool results / unresolved tool_calls are stripped); task-tree rebuilds flag `transcriptTruncated`. `readTranscriptSummary()` keeps its display-only strategy (files >2MB: head 128KB + tail 128KB); all thresholds live in `src/session/transcript-io.ts`. Contract: [docs/transcript-gc-contract.md](docs/transcript-gc-contract.md).
- **Checkpoint retention**: inactive or oversized sessions keep the newest `garbageCollection.pruneCheckpointsKeep` checkpoints (default 10); active sessions under cap keep all their checkpoints.
- **Session GC**: run at startup and every `garbageCollection.sweepIntervalMinutes` (default 60). Live/current/recently-exited sessions and the newest `keepRecentSessions` (20) are never trashed; older inactive sessions beyond that floor move to `sessions/.trash` when older than `sessionRetentionDays` (30) or when sessions exceed `maxTotalSessionBytes` (2GB, oldest first). Trash is deleted `trashRetentionHours` (24) after the **move time**; trash names never overwrite existing entries; foreign dirs and symlink/junction targets are not followed; a corrupt instance heartbeat protects its session conservatively.
- **`storage.maxSessionSizeBytes`** (100MB): a safety threshold, not a delete/truncate trigger. It causes checkpoint pruning plus a visible `GC: session … above maxSessionSizeBytes` warning (`SESSION_GC` audit event); the active transcript is never cut. Full transcript segment rotation is intentionally deferred until real long sessions need it — `continue`/`resume` semantics stay intact.
- Immediate deletion remains explicit: desktop `session_delete`; `clear_history` still archives transcript/state to dated `.bak` files.

```yaml
storage:
  maxSessionSizeBytes: 104857600   # 100MB safety threshold (warn + prune checkpoints)
garbageCollection:
  sweepIntervalMinutes: 60
  sessionRetentionDays: 30
  keepRecentSessions: 20
  maxTotalSessionBytes: 2147483648
  pruneCheckpointsKeep: 10
  trashRetentionHours: 24
```

---

## Memory System

Three-tier JSONL-backed memory:
- **Working memory** — in-progress facts, auto-cleaned
- **Long-term memory** — persisted important facts
- **Failure patterns** — auto-saved to avoid repeating bad strategies

Memory supports Chinese via bigram tokenization and confidence-weighted scoring.

Legacy shared memory can be split per session: `/memory migrate` is a dry-run; `--apply` backs up `working.jsonl`, writes per-session files and tombstones migrated ids; `--rollback [backup]` restores the legacy file, removes migrated ids from session files and clears tombstones. Concurrent `--apply` runs are serialized and merge tombstones.

---

## Skills

Claude Code-compatible skill ecosystem. Install skills from GitHub:

```
/install <skill-name>
```

Skills are loaded via `ouroboros:load_skill` tool. SKILL.md frontmatter is parsed for tools, instructions, and capabilities.

- Short skills return in full; long SKILL.md is returned in 20k-char chunks with a `next offset` the model can pass back via `load_skill(offset=...)` / `limit=...`. The `load_skill` tool output cap is 30k (other tools stay at 8k), so the old 12k/8k double truncation no longer cuts the middle.
- A failed install never writes a stub; an empty leftover directory is cleaned and retried.
- `/skills` lists valid skills and explicitly reports invalid installed directories.
- Registry conflicts: project > user > import > builtin; same-priority versions compare numerically (`v10 > v2`); equal versions alias (`name-2`).

---

## Recipes — 自动化工作流（自动学习）

Recipes 是可复用的多步骤工作流。三个自动学习阶段：

| 阶段 | 触发时机 | 行为 |
|---|---|---|
| **P1 手动保存** | `/recipe save <name>` | 从本次执行轨迹生成 YAML，存入 `.ouroboros/skills/workflows/` |
| **P2 回合自动学习** | 每轮结束后 | 检测到重复的多工具模式，自动保存为 recipe（用户无需手动 `/recipe save`） |
| **P3 会话级学习** | `/exit` 退出时 | LLM 总结整个会话，提取可复用工作流，去重后保存/更新 |

- 自动学习的 recipe 带 `# auto-learned by ouroboros` 标记
- **手动维护的 recipe 永远不会被自动覆盖**
- 新版本更简单会更新旧的（复杂度 = 步骤数 + 工具数）；更复杂则跳过
- 名称高度相似（jaccard ≥ 0.6 且 ≥ 4 个 token）会按重复跳过

管理：`/recipe list` · `/recipe run <trigger>` · `/recipe forget <trigger>` · `/recipe new`

---

## WeChat Work Integration

1. Configure `.env` with WeChat credentials
2. Start `ourob` — WeChat server auto-launches on port 9878
3. Cloudflare Tunnel auto-creates public URL
4. Configure callback URL in 企业微信后台 → 应用管理 → 自建应用

Messages from WeChat go through the same ReAct engine as CLI input.

---

## Testing, CI & Observability

```bash
npm test                 # tests/ + tests2/ (deterministic, no network)
npm run typecheck        # tsc --noEmit
npm run test:soak        # loop + group soak (default 120 turns / 20 cycles)
npm run test:coverage    # tests2 under c8; coverage/ + text/json summary
npm run test:mutation    # security-gate mutation checks (mutates source, restores in finally)
OUROBOROS_SOAK_TURNS=500 npm run test:soak
OUROBOROS_SOAK_GROUP_CYCLES=50 npm run test:soak:groups
OUROBOROS_SOAK_REPORT=soak-report.json OUROBOROS_SOAK_GROUP_REPORT=soak-groups-report.json npm run test:soak
```

- **CI** (`.github/workflows/test.yml`): **Windows + Linux** jobs on every push/PR. Windows: typecheck, `audit:imports`, dead:check, empty-catch ratchet, legacy tests, **`test:coverage` with per-module gates**, 60-turn loop soak + 20 3-member group cycles; soak artifacts uploaded. Linux: typecheck, imports, dead, ratchet, legacy, tests2, 60-turn/20-cycle soak (no coverage). Nightly (`soak.yml`): 500-turn soak + coverage + mutation. Coverage gates therefore run on PRs, not only nightly.
- **Nightly soak** (`.github/workflows/soak.yml`): 500 scripted turns + 50 3-member group cycles (150 turns) at 03:00 UTC, plus manual `workflow_dispatch` with a custom turn count; also runs `npm run test:coverage` (with per-module gates), `npm run test:mutation`, and uploads the coverage report artifact.
- **Coverage baseline** (2026-12-22, `tests2` 522 tests on v1.23.0; 0 skipped): **82.34% lines / 75.20% branches / 82.65% functions** overall; key modules: `config-server.ts` 98.32% lines, `session-gc.ts` 96.34%, `message-sanitize.ts` 95.65%, `resume.ts` 97.32%, `openai-provider.ts` 91.05%, `permission-mode.ts` 100%, `runtime/prompt.ts` 99.15%, `runtime/post-turn.ts` 99.16%, `runtime/model-call.ts` 98.63%, `runtime/model-recovery.ts` 100%, `runtime/cost.ts` 100%, `runtime/daily-cost.ts` 95.52%, `runtime/tool-batch.ts` 97.31%, `runtime/state.ts` 100%, `runtime/turn-limits.ts` 100%, `session/rewind.ts` 100%, `session/transcript.ts` 91.89%, `tools/executor.ts` 100%, `util/error-report.ts` 100%, `security/command-actions.ts` 90.61%, `security/jit-permissions.ts` 91.55%, `util/private-files.ts` 87.5%, `coordination/inbox.ts` 98.45%, `runtime/autonomy.ts` 88.79%, `runtime/coord-window.ts` 100%, `runtime/bash-sandbox-factory.ts` 92.3%, `session/persist.ts` 100%, `engine/api.ts` 99.08%, `engine.ts` 77.88%, `security/redact.ts` 100%, `wechat/shared-runtime.ts` 100%, `wechat/headless-policy.ts` 100%, `security/headless-policy.ts` 100%, `memory/storage.ts` 86.02%, `coordination/file-lock.ts` 84.44%, `security/paths.ts` 94.93%, `security/egress.ts` 88.32%, `security/caution-policy.ts` 100%, `security/secrets.ts` 100%, `mcp/policy.ts` 100%, `cli/skill-installer.ts` 78.61%, `cli/slash/index.ts` 100%, `repl.ts` 66.30% lines (**ratchet gate floor 60**, branches 65, functions 70; all top-level `let`s + slash handlers + recovery moved out), `engine.ts` gate 70/35/60 (subprocess coverage collected via `NODE_V8_COVERAGE` pinned absolute + graceful `exit`). `scripts/check-coverage.mjs` enforces **per-module minimums** for **49** security/protocol/extracted modules in `test:coverage`; global numbers are informational, not a threshold. `npm run typecheck` checks `src` + tests via `tsconfig.tests.json`; `npm run dead:check` is a clean, **blocking** knip check in CI; `npm run audit:catches` is a blocking empty-catch ratchet (baseline 66); `npm run audit:imports` is a blocking unused-import check (TypeScript AST, src + tests; 0 findings).
- **Runtime telemetry**: `/metrics` prints LLM calls/tokens/cache hit, tool success/latency, compression triggers, errors, heap and audit ring stats.
- **Cross-instance metrics**: each instance publishes a small snapshot to `instances/<sessionId>/metrics.json` (every 10s, at turn end, and on exit; atomic rename, counters + bounded latency samples, never audit payloads/prompts). `/api/metrics` is now an **aggregate view**: self in-memory metrics + live instances (liveness from `instances/<id>.json` heartbeat), with stale/exited instances listed separately and excluded from the aggregate unless `?includeStale=1`. Percentiles are recomputed from merged samples; rates/cache hit from summed numerators/denominators. `?scope=self` keeps the old flat single-instance shape. Dead snapshots older than 24h are pruned; inbox files are untouched.
- **Dynamic context budget**: the post-history dynamic block has a hard cap (default 6000 chars; `OUROBOROS_DYNAMIC_PROMPT_BUDGET`) using `packSections` priorities (group/inbox → resume → subtasks → memory → skills → failures → recent). Cuts carry a visible truncation mark; inbox shows the newest 20 messages and explicitly reports omitted older ones.
- **Debug server**: `/debug` starts a local HTTP server bound to `127.0.0.1`; the startup line prints a tokenized dashboard URL (`/?token=...`). All routes are authenticated — APIs use `Authorization: Bearer <token>` or the query token — there is no wildcard CORS, and dashboard data is HTML-escaped. `/api/metrics` (aggregate; `?scope=self`, `?includeStale=1`), `/api/audit`, `/api/agents`, `/api/tasks`, `/api/hooks` expose live data.
- **Soak scope**: the loop soak drives the real ReAct loop with a scripted provider and real `TranscriptWriter`/`resumeSession`, asserting history/audit/heap bounds, compression firing, tool success, token/cache accounting, zero errors, and transcript→resume fidelity. The 3-member group soak runs lead + member A + member B cycles through real inbox files: lead task + B task → A result → B woken on A's result (does NOT auto-ACK) → lead status; asserting exactly 3 turns/cycle, no drain turns, no result ping-pong, ledger accounting, and prune keeps only unread. Both measure the framework, not model quality; real-provider probes stay behind `OUROBOROS_ALLOW_REAL=1`.

---

## Requirements

- Node.js 22+
- TypeScript 5.7+
- DeepSeek API key

---

## License

MIT
