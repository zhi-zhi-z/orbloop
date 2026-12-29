# Changelog

All notable changes to OrbLoop Agent. Dates are local (Asia/Shanghai).

> **How to read / 怎么读**: start with **Highlights** and **Upgrade / 升级注意** in each release. Internal refactors, coverage baselines and test counts are in the indented "内部实现 / Verification" details. For current security boundaries read [README 安全边界](README.md#安全边界先读--security-boundary--read-first).

> **v1.24.0 — 打磨 / 停止新增周期 (stabilization, no new features)**: this cycle adds no product features. It closes security-boundary documentation, coverage gates for experimental surfaces, repl extraction, empty-catch/`any` debt, and user-facing docs. Until the next feature release, prefer bug/security/docs fixes over new surface area.

> **v1.24.1 — bugfix patch**: fixes four invariants found in review (read-only latch fail-open, MCP output data loss, mv/rename file-index ghosts, corrupt daily-cost permanent fallback). No new product surface.

> **v1.24.2 — small MCP budget follow-up**: page decisions now count the final wrapped output (UNTRUSTED markers, warnings, paging footer), so near-8KB MCP results cannot be head/tail-cut by the 8KB tool layer without a paging handle.

> **v1.24.3 — robustness follow-up**: WeChat now installs the one-way read-only base too; reportError coalesces repeats and session.resume treats non-git folders as expected; a zero-dependency explicit-`any` ratchet is now in CI (464 occurrences baselined; new ones fail). No new product features, no ESLint stack added.

> **v1.25.0 — Desktop MVP**: the one explicitly opened window in the product-feature freeze delivers a minimal usable local desktop client over the existing `src/engine.ts` JSONL protocol: streaming chat/tool cards, readable permissions, reviewable file diffs, session list/switch, status bar, and away notifications. It also adds three additive engine protocol pieces (permission clarity, `status`, non-git file diff). No new tools/channels/providers/automation; no file restore, settings platform, cloud/mobile, or auto-update. After this release the freeze resumes for product features.

> **v1.25.1 — public-readiness / dependency-security patch**: fixes the two High runtime dependency advisories (`figlet`, `js-yaml`), updates `tsx`/esbuild, makes production `npm audit` clean, normalizes the lockfile to the official npm registry, adds production-audit CI/Dependabot/community files and privacy/data-flow documentation. No product features or protocol changes; repository visibility and GitHub security settings are still a maintainer action.

> **v1.25.2 — session-management wiring fix**: closes two desktop gaps reported in review — `/api/session/fork` now has a real UI caller (“分叉”), and the README’s `session_delete` claim is now backed by `/api/session/delete`, `EngineBridge.deleteSession`, a confirmation modal + delete action in the session list, and active/live-owner guards. Docs and code now agree; no new tools/protocol.

> **v1.25.3 — WeChat read-only boundary security fix**: removes the CLI’s inline WeChat server that reused the writable `queryLoop` without `lockHeadlessToolset`; WeChat now runs **only** through `npm run wechat` (`src/wechat-bot.ts` → `createWechatSharedRuntime`), which installs the one-way read-only latch before bootstrap. The dedicated bot is documented, gets an npm script and optional tunnel handling; the CLI only prints a notice when WeChat credentials are configured.

> **v1.25.4 — WeChat callback hardening + bin launcher fix**: GET/POST callbacks now both verify `msg_signature` + timestamp skew and dedupe replayed signed callbacks; WeChat config is fail-closed (no hardcoded AES key; required env must be present), loopback binding by default, and `.env` is actually honored via delayed server import. Also rolls in #15 (bin spawns node + local tsx directly; no npx/cmd/shell:true/DEP0190) and #17 (error-report c8 worker-loss gate), with docs/metrics corrected.

> **v1.25.5 — stability + desktop workspace boundary**: merges #19/#20/#21 (npm publish readiness, bin/desktop caller cwd, real selected workspace + native switch) and fixes the audit findings around workspace/session scoping; root-causes the intermittent coverage drop (ESM/CJS dual source maps from temp `.ts` children), restores and **raises** the coverage floors, and establishes a repeatable stability acceptance standard. Tests `600/600` + desktop `10/10`; no new user-facing features beyond the already-merged desktop workspace switch.

> **v1.25.6 — npm publish fix (first public npm release)**: `package.json` declares `bin` as `bin/orbloop.js`; npm 11 rejects the `./`-prefixed form and silently **removes** the entry at publish time, so the 1.25.5 tarball shipped without a `bin` field and installed no `orbloop` command. Also resolves the hoisted `tsx` dependency instead of assuming a nested `node_modules`. No product features or protocol changes.

> **v1.25.7 — banner 版本号 + stdin EOF 退出修复**: the startup banner printed a hardcoded `v1.0` regardless of the installed version, and a REPL whose stdin hit EOF (`echo "" | orbloop`) printed the banner and then hung until Ctrl+C. The banner now reads `src/version.ts` (the only runtime version constant besides `package.json`), and readline's EOF `close` event drives the same graceful shutdown as `/exit` — after the running turn finishes, never mid-tool. No new tools/features; the desktop engine child's JSONL stdin semantics are untouched.

> **v1.25.8 — 标语 + 隐私说明 + 退出崩溃修复**: the banner's positioning line no longer claims to be "an OS"; it now says what the tool is — `a local-first coding agent for your terminal`. The README's Privacy & data flow section opens with a code-backed table separating what stays on the machine from what must leave it (model inference to the user's own provider, the single GitHub release GET, WeChat only when enabled). It also fixes a Windows-only crash at shutdown: `process.exit(0)` from readline's `close` handler aborted the process inside libuv (exit code `0xC0000409`) while an async stdin read was still in flight; the CLI now drains the event loop instead, and the EOF tests can no longer pass by luck.

> **v1.25.9 — 运行时引导说人话 / plain-language startup + error guidance**: the REPL now says, in Chinese and in one fixed shape (what you see → cause → next command), what a first-time user needs at the moment it matters: `当前工作区：<绝对路径>`, a warning (never a block) for dangerous workspaces, a reminder when input is not echoed because stdin is not a real terminal, and one-time example prompts for an empty project. Upstream model failures are translated the same way (402/401/404/429/DNS/refused/timeout/non-JSON) with the raw error kept on an indented line, and the Windows launcher sets the console to UTF-8 (`chcp 65001`) before starting the child. Engine mode is untouched: its stdout stays byte-for-byte JSONL.

> **v1.25.10 — 缺服务商启动门可达 / the missing-provider gate is finally reachable**: 1.25.9 wrote the Chinese three-part hint for "no usable provider", but no CLI user could see it — `createProviders()` fabricated a provider from the legacy `model` block whenever `providers` was empty, and when that fabricated key was empty the OpenAI client threw `Missing credentials` (English) from its constructor before the gate. An entry whose key does not resolve is no longer a usable provider (legacy fallback included), so `resolveModel()` owns that failure; the REPL catches exactly it (`isNoProviderError()`), prints the Chinese hint and exits `1`, keeping the exception as the fallback. Nothing that boots today changes. Two copy fixes from 1.25.9 ride along: 「三选一」 counted four listed forms, and the provider hint opened `.orbloop/config.yaml` even when missing (notepad would create an empty file and wipe the working defaults) — it now only opens an existing file and otherwise prints a pasteable minimal entry.

> **v1.25.11 — clean npm release of the v1.25.10 startup-gate fixes**: same runtime code as v1.25.10 (reachable missing-provider gate, non-DeepSeek providers no longer blocked by `DEEPSEEK_API_KEY`, provider-specific missing-key hints), re-released because the v1.25.10 tag included the Windows getting-started guide/installer (#28, later reverted by #33). v1.25.10 tag/release stays as a withdrawn, npm-unpublished prerelease; v1.25.11 is the clean npm release. The Windows trial kit stays outside the repo and npm.

> **v1.25.12 — 上下文计量看得见 tool_call 参数 + 系统提示词重写 / context metering sees tool-call arguments + a rewritten system prompt**: `estimateTokenCount()` counted only `content` and ignored `msg.toolCalls[].function.arguments`, so a 700KB write/edit call was estimated at ~1–22 tokens while the same text in `content` was ~200k. Both the pre-call compression gate and the end-of-turn history trim therefore stayed silent while the real prompt grew past the model window (a `⧗ turn: 266768` turn with `prompt 266399 / completion 369` reported by the provider). Tool-call arguments are now counted (disjoint field from `content`, so nothing is double-counted), the gate anchors on `max(estimate, last provider-reported promptTokens)`, and `usage.promptTokens > window` now logs a one-shot `CONTEXT_PROMPT_OVER_WINDOW` event plus a visible warning instead of being clamped to 1 in silence. The other half of the release is the system prompt rewrite (7 PRs): `WHAT YOU ARE` no longer claims "a powerful CLI AI assistant … full filesystem access" — it is a local-first coding agent for the terminal and the desktop app; the permission boundary is no longer static prose but a per-turn `<environment_context>` message rendered from the guard's own functions; and the static prompt lost its China/Windows assumptions, its duplicate tool catalog and its hardcoded skill-install recipe (−37.9% plain / −62.7% autonomous estimated tokens in the golden fixture). No new tools, protocol or provider surface; nothing that already fit its window behaves differently.

> **v1.25.13 — 自我介绍不再念日期 / four identity-and-logging truth fixes**: a single user message ("做一个自我介绍") exposed three places where the runtime told the model — or the user — something false: every Windows start printed two `[orbloop:error]` lines for an absent Git registry key (a v1.24.0 regression of a v1.14 silence contract); the instance-name default was `sessionId.slice(0, 8)`, which in `YYYYMMDD-HHmmss-xxxx` ids is always today's DATE, so the model introduced itself as `20261228`; and the `ROLE` section ("This defines WHO you are") injected that date as the only definition of self for a single-instance session. A fourth, dead `config.prompt.role` read is removed rather than wired. The same release also carries the system-prompt rewrite (six edits: honesty about what is settled vs open, a conflict-resolution rule, communication prose, an outside-the-workspace notice, and the worker's real limits) plus two review-verified fact fixes: the `delegate` tool description no longer implies a worker can write inside the workspace, and the never-read `config.agents.defaultWorkerBudget` key is gone (its 6 / 2000 / 120000 now live as named constants beside the loop that enforces them). No new tools or protocol surface.

> **v1.25.14 — 首屏做减法 / the first screen says less**: the startup screen was a 6-line figlet wordmark, a separator rule, a version line, then `Coordinator:`/`Tools:` lines — nine lines of furniture before the prompt. It is now four lines and a blank one: `◉ OrbLoop v1.25.14` (the version dimmed behind the brand), the tagline `local-first coding agent · terminal + desktop`, one dim status line `当前工作区：<path>  ·  <Provider> · <model>` (long paths shortened in the middle, the last directory always readable, permission mode moved to `/status`), and exactly one 「试试」 line picked from what the directory holds. `◉`/`·` degrade by themselves (`◆`, then plain-text `orbloop`) when the console cannot print UTF-8 — no variable to set. The update check no longer runs on the startup path and no longer prints into the terminal: it fires in the background and surfaces only on the idle status bar or in the new `/status`, and `ORBLOOP_SKIP_UPDATE_CHECK=1` disables it; `ORBLOOP_NO_BANNER=1` hides the two banner lines (the banner is shown on every start, never auto-hidden after the first). The `figlet` dependency is gone.

> **v1.25.15 — 反馈包能看见屏幕，失败与边界说得清 / trial-issue fixes, no new surface**: 自 v1.25.14 以来合入的 8 个修复，全部是让失败、停止与边界说实话，没有新增工具或协议；唯一新增的开关是默认关闭的 `ORBLOOP_UI_LOG=1`（不设置时零行为）。`ORBLOOP_UI_LOG=1` 时终端真实输出（stdout + stderr，含 ANSI）落到 `data/logs/ui-<sessionId>.log`，单文件 256 KiB、溢出只丢最旧字节并留一行标记，采集脚本直接收；同一份日志**落盘前**先脱敏（密钥形状换定长占位，家目录整段归一化为 `<home>`），终端仍是明文——反馈包带得走屏幕，带不走凭据与真实路径。本轮停止提示写成 `at step N/M`，pre/post 两种时机分开措辞，并同时报 循环步数 / LLM 回复 / 工具调用 三个计数。模型空响应不再当正常结束：按 `finishReason` + 空正文 + 无工具调用判定，**第一次就纠偏**（输出上限减半 + `[RECOVERY]` 提示），连续 3 次中断本轮。`bash` 补上两层：命令里写明的读写/删除目标走与文件工具同一套路径判定（受保护段与系统路径拒绝，`$(...)`/变量/通配符/xargs 这类只报缺口、不宣称覆盖），退出码与管道语义统一到一处（probe 的 exit 1 是「答案是否」、管道加 `pipefail`、崩溃栈即使 exit 0 也降级、`expectedExitCodes` 只标注）。另有授权提示写明范围与后果、审计记录触发工具名，以及提示词声明「分节是扫读用的，不是回复模板」。

## [1.25.15] — 2026-12-30

### 反馈日志 / Feedback log

- **屏幕快照可选落盘**（新增 `src/observability/ui-log.ts`，#61）：试用反馈包只 copy 了 data 目录里的 transcript，而 transcript 不记录用户到底看到了什么。`ORBLOOP_UI_LOG=1` 时把 `process.stdout.write` / `process.stderr.write` 的真实内容 tee 到 `<data home>/logs/ui-<sessionId>.log`（一个会话一个文件）：ANSI 转义、readline 提示符与回显、流式模型文本、bash 实时输出、`[orbloop:error]` 行都在里面。关闭时 `installUiLog()` 只查一次环境变量就返回——不 patch、不分配、不建目录，stdout 逐字节不变。写文件用 `fs` 直写、不回灌 stdout/stderr（无递归）；单次 16 KiB 或 1 秒 flush，退出时 flush。单文件上限 **256 KiB**，溢出只丢最旧字节并写一行 `[orbloop] ui log capped at … bytes — oldest output dropped`，因此整份文件仍在采集脚本「>300 KB 只留最后 200 行」的阈值之内。engine 模式（`ORBLOOP_ENGINE=1`）不录 stdout（stdout 必须保持纯 JSONL），只录 stderr。写盘失败静默降级为关闭日志：终端不受影响，且不走 `reportError()`（它会回灌 stderr 造成递归）。
- **落盘前统一脱敏**（新增 `src/observability/ui-log-redact.ts`，#77）：这份文件是要发给维护者的，所以终端照旧显示明文、写进文件的每一个字节先过一遍脱敏。密钥形状（`sk-`、`ghp_`、`github_pat_`、`xox[abp]-`、`AKIA`、`Bearer`、`Authorization:`、URL userinfo）换成**定长**占位（`sk-***` / `***` / `Bearer ***` / `scheme://***@host`），占位既不泄露原文也不反映原值长度；家目录按归一化前缀整段替换为 `<home>`（Windows `\`、`/`、大小写、`\\?\` 长路径、git-bash `/c/Users/`、WSL `/mnt/c/Users/`、`~`、`%USERPROFILE%` 都落到同一形状），其它用户名、邮箱、IP 不动。规则是流式的：跨两次 `write()` 的密钥、跨字节边界的中文路径、每一个可能切分点上的输出都等于整串脱敏的结果（测试逐切分点验证）。

### 停止与空响应 / Stop notice & empty replies

- **停止提示带步数与阶段**（`src/runtime/turn-limits.ts`、`src/repl.ts`，#70）：原来只打 `max steps reached`，用户对着 transcript 里的 17 条模型回复无法解释 `steps 19`。现在统一写成 `<reason> at step N/M`，并把时机分开：`pre`（第 N 步还没开始就停）与 `post`（模型回复已产出、其工具调用被丢弃，会点名未执行的工具）。同一行同时报三个计数 `循环步数 / LLM 回复 / 工具调用`，只在 `steps !== llmCalls` 时才追加计数定义串。`TURN_LIMIT_EXCEEDED` 事件同步带上 `llmCalls` / `toolCalls` / `pendingToolCalls` / `phase`，事后审计与用户看到的数字是同一套。
- **空响应不再当正常结束**（新增 `src/runtime/empty-completion.ts`，`src/llm/types.ts` 新增 `finish` chunk，`src/llm/openai-provider.ts` 透传 `finish_reason`，`src/runtime/model-call.ts` 把原因带回来，#75）：provider 可以在 `finishReason: "stop"`、completion 顶满 max_tokens 的情况下交出一个空回复（token 全花在不可见推理上），旧代码把它当成「模型没话说」。判定改为 `finishReason` + 空正文（纯空白算空）+ 无工具调用三者合一，`content_filter` 之类未知原因归 `error` 而不是 `stop`；命中后记 `EMPTY_COMPLETION` 事件（带 `finishReason` / `completionTokens` / `promptTokens` / `maxTokens` / `nearLimit` / `usageReported` / `streak`），并且**第一次就纠偏**：本次调用输出上限减半（下限 256），注入 `[RECOVERY]` 提示——点名 provider 报了什么、本轮已经失败的策略，只要求一个最小动作或一句话结论。同一个计数既管纠偏也管中断：连续 3 次空响应停止本轮，`emptyAbortNotice()` 给出三条可执行的下一步（换模型或调小 max tokens、把任务缩成一句话、`/rewind` 回到出错前）。临时上限是 turn 局部的（`min(override, 配置值)`、`finally` 清空），不写进 `runtimeState.coordMaxTok`，中途 `/model` 不会被上一轮的空响应污染。

### bash 边界 / bash boundaries

- **路径门**（新增 `src/tools/bash-path-gate.ts`，`src/security/paths.ts` 新增 `judgeBashDeletePath`，#74）：`read`/`write`/`edit` 的目标一直走 `guardRead`/`guardWrite`，`bash` 只过命令分类器（看危险模式，不看路径），于是 `cat ~/.ssh/id_rsa`、`echo x > .env`、`echo x > .git/config` 都没被当作路径判定过。现在命令里**写明的**目标走同一套判定：`>` / `>>` / `&>`、`tee`/`cp`/`mv`/`ln`/`install`/`dd`/`rm`/`rmdir`/`unlink`/`mkdir`/`touch`/`truncate`、`sed -i`、`find … -delete`，以及 `cat`/`head`/`tail`/`grep`/`rg` 的字面读操作数；工作区外的目标与受保护段/系统路径**直接拒绝并写明原因**，不再追一次「要不要写到工作区外」的询问（bash 自己的授权提示已经问过，连问两次只会让人分不清哪一层在拦）。引号内文本先剥掉，所以 `git commit -m "a > b"` 不会被读成写入。**不宣称覆盖**：`node -e` / `python -c` / `bash -c`、`$(...)`/反引号、变量、通配符、`xargs` 这些静态看不见的目标只打一行缺口说明，既不静默放行也不假装检查过。`<environment_context>` 里那句 `shell_filesystem_sandbox: no` 同步改成两层描述（分类器 + 字面路径门），不再只说自己没有沙箱。
- **退出码与管道语义**（新增 `src/tools/exit-semantics.ts`，`src/tools/builtin-tools.ts`，#73）：只有一个地方能说「这个状态码对成功意味着什么」——`interpretExit()`。规则：① `;` `&&` `||` `&` 是语句分隔，只有最后一条语句的状态码到手，`;` 链**不是**管道；② 最后一条语句是 `|` 管道时给 bash 加 `set -o pipefail`，状态码归第一个失败的段（`sh`/dash 没有 pipefail，只有 bash 存在时才上；Windows 的 cmd.exe 没有对应语义，以崩溃栈兜底）；③ probe（`grep`/`rg`/`diff`/`cmp`/`test` 等 + `head`/`tail`/`wc` 等透明过滤器）的 exit 1 是「答案是否」，不再判失败，而 `node build.js | grep err` 因为含可真实失败的段，不算 probe；④ 管道里的 141（SIGPIPE）是良性；⑤ 运行时程序（node/python/npm/jest/…）输出里的崩溃栈签名，即使 exit 0 也降级为失败（`cat crash.log` 因为 head 程序不是运行时，不受影响）；⑥ 模型声明的 `expectedExitCodes` 只作为状态旁边的标注，**永不**翻转成败（工具层没有审计出口，让不可信输入消音失败正是这个 issue 要堵的事）。

### 授权与提示词 / Permissions & prompt

- **授权提示写明范围与后果**（`src/security/permission-ask.ts`，#71）：`[a]lways` 与 `[A]ll` 原来只写一个词，按下之后发生什么要靠猜。现在分别写明「只放行这个工具，其它工具仍会询问」与「本会话（1 小时）放行**所有**工具，含 write/edit/bash」。审计记录同时补上触发这次提示的工具名：`tool:"*"` 配一句 `User granted: curl` 事后无法回溯是哪个工具把权限要到手的，现在记 `User granted ALL tools (prompted for: curl)`；桌面端的授权路径一并改。
- **提示词声明分节不是回复模板**（`src/runtime/prompt.ts`，#72）：`COMMUNICATION` 段补一句——这份提示词里的分节是为扫读，不是回答的形状：给用户的答复是行文，不套加粗小标题、不用短横线列表代替段落。

### 变更 / Changed

- 版本号 **1.25.15**（`package.json`、`package-lock.json`、`src/version.ts` 三处同步）：README 顶部 Current/Previous 段与 banner 代码块（`readme-banner.test.ts` 要求逐字节相等）、`tests2/README.md` 的清单/计数/覆盖口径一并刷新。
- `scripts/check-coverage.mjs` 新增 per-module gate：`src/observability/ui-log-redact.ts`（lines 90 / branches 80 / functions 95）——这份文件是要寄出去的，脱敏漏一条等于泄一个密钥，不是文案问题；gate 总数 **67 → 68**。
- `src/types/events.ts` 新增 `EMPTY_COMPLETION` 事件类型；`LLM_RESPONSE_COMPLETE` 的 `finishReason` 改为 provider 自己报的值（provider 没报时仍按调用形状推导）。

### 验证 / Verification

- **门禁（2026-12-30，本机 Windows 实测）**：`typecheck` 0 error；`tests2` **781/781**（0 skip / 0 fail，v1.25.14 为 702）；legacy **15/15**；desktop **10/10**；`test:coverage` 全量 **86.60% lines / 77.45% branches / 87.13% functions**（v1.25.14 为 85.82/76.88/86.47），**68 个 per-module gate 全过**；`audit:imports` 0、`dead:check` 0、`audit:catches` 1（基线）、`audit:any` **462**（基线 463，只降不升）、`audit:prod` 0；`test:mutation` **11/11**。
- **新增模块覆盖**：`observability/ui-log.ts` 91.52/68.49/95.65（未设 gate）、`observability/ui-log-redact.ts` 97.65/87.23/100（新 gate）、`tools/bash-path-gate.ts` 96.75/81.5/100、`tools/exit-semantics.ts` 100/86.58/100、`runtime/empty-completion.ts` 100/86/100；`repl.ts` 72.81/76.40/90.38 → 74.44/77.89/91.34、`security/paths.ts` 98.63/91.59/100、`security/permission-ask.ts` 92.68/87.3/100、`runtime/turn-limits.ts` 100/94.11/100。
- **新增测试**：`ui-log.test.ts`（按键开关零行为、stdout 逐字节不变、exit flush、写盘失败静默、256 KiB 上限只丢最旧字节、engine 不录 stdout）、`ui-log-redact.test.ts`（密钥形状、家目录各种写法归一化为同一形状、每个切分点的流式等价）、`empty-completion.test.ts` + `empty-completion-recovery.test.ts`（判定、诊断、上限减半、`[RECOVERY]` 内容、首次纠偏、连续三次中断）、`bash-path-gate.test.ts`（重定向/复制/删除/`sed -i`/`find -delete` 的目标、受保护段的拒绝话术、缺口行、引号内 `>` 不算写入）、`bash-exit-semantics.test.ts`（`;` 链、pipefail、probe 边界、SIGPIPE 141、崩溃栈降级、`expectedExitCodes` 不翻转）；`turn-limits` / `model-call` / `openai-provider` / `permission-ask` 各有增补用例。
- `tests2/fixtures/turn-prompt-golden.json` 的四个变体同步重录：唯一变化是 `COMMUNICATION` 段新增的一句，以及 `<environment_context>` 里 `shell_filesystem_sandbox` 那行的两层描述；其余提示词字节未动。
- Linux 侧由 PR 的 CI job 实测（两平台 job 见 PR checks），本机无法替跑。

## [1.25.14] — 2026-12-29

### 首屏 / First screen

- **banner 两行**（`src/runtime/startup-guidance.ts`、`src/repl.ts`）：`bannerLines(version, tier)` 返回 wordmark（`◉ OrbLoop` + 弱化的 `v1.25.14`）与 tagline 两行，删掉 `bootstrap()` 里的 figlet 调用、9 色循环与 `═══` 分隔线；banner 之后固定一个空行。tagline 定为 `local-first coding agent · terminal + desktop`（去掉冠词 a，补上 desktop）。
- **一行弱化状态行**：`statusLine(dir, provider, model, tier, 80)` = `当前工作区：<路径>  ·  <供应商> · <模型>`；供应商按自家拼写（`deepseek` → `DeepSeek`，未知只首字母大写），**不含权限模式**（ask / accept-edits / bypass 一律不出现）。原来 `bootstrap()` 里 `Coordinator: … | Worker: …` 一行与 `Tools: … | Skills: … | Project: …` 一行删除，信息全部搬进 `/status`。
- **路径中间省略**（`shortenPath`）：超出预算时优先保留「盘符/根 + `…` + 最后两级目录」，放不下再退到「最后一级」，最后一级永远可见；`/status` 打印未省略的完整路径。预算由 80 列减去标签、分隔符与模型信息得出，下限 24 列。
- **只给一个「试试」**（`trySuggestionLine` + `projectShape`）：目录为空（只有点文件 / `node_modules`）→「做一个单文件记账网页，双击就能打开」；有入口文件（`package.json` / `index.ts` / `main.py` / `go.mod` / `Cargo.toml` 等）→「解释这个项目的入口、依赖和启动方式」；有文件但没有入口 →「先看看这个目录里都有什么」。原来的三条并排示例与「首次会话才提示」的 `isFirstWorkspaceSession()` 门槛一起删除：这一行现在是首屏的一部分，每次启动都有。
- **`◉` / `·` 的自动退路**（`glyphTier` / `firstScreenGlyphs`）三档由程序判断，没有任何用户配置项：UTF-8 控制台 → `◉` + `·`；Windows 老代码页（没有 Windows Terminal / VS Code / `TERM` 证据的真实 TTY）→ `◆` + `·`（`◉` 不在 936/437 里，`◆` 和 `·` 在）；`TERM=dumb`、`ORBLOOP_ASCII=1` 或 C/POSIX 等非 UTF-8 locale → 纯文本 `orbloop` + `|` + `...`。重定向的 stdout 按 UTF-8 字节处理。
- **banner 可隐藏**：`ORBLOOP_NO_BANNER=1` 只隐藏那两行 wordmark/tagline，状态行与「试试」照常；默认每次启动都显示，不做「首次之后自动隐藏」，也不写任何状态文件。

### 更新检查 / Update check

- **后台发起，不占启动路径**（新增 `src/runtime/update-check.ts`）：原来的 `bootstrap()` 里 `await fetch(releases/latest, 5s)` 会同步等网络并把 `⚡ Update available` 直接打到屏幕上（可能插进正在输入的行）。现在 `void checkLatestRelease(VERSION)` 后台跑，结果只进 `runtimeState.updateNotice`，仅在 **idle 状态栏**（`renderStatusBar` 新增第三参数）或 `/status` 出现；已有版本比较（numeric、容忍 `v` 前缀、相等/更旧不算）与 `tag_name` 解析都是纯函数。
- **开关**：`ORBLOOP_SKIP_UPDATE_CHECK=1` 完全跳过请求；仅交互终端（stdin 是 TTY）才发起——管道/脚本运行没人看状态栏，且未完成的 socket 会把事件循环拖住直到 EOF 退出（`drainAndExit()` 不调用 `process.exit`）。engine 模式照旧不检查（桌面自带 updater）。
- **`/status`**（`src/cli/slash/runtime.ts`，新增命令）：完整工作区路径、`供应商 · 协调模型 · Worker 模型`、权限模式、工具/技能/文件计数、会话 id + 实例名 + 版本与更新提示。README 的 Slash Commands 表与 `/help` 同步。

### 变更 / Changed

- 依赖：`figlet` 从 `package.json` / `package-lock.json` 移除（banner 不再需要字形工具），生产依赖降到 `js-yaml` / `openai` / `tsx`。
- `src/tools/builtin-tools.ts` 的 `toolCount` 导出随旧启动行一起删除（唯一消费者已删）。
- 版本号 **1.25.14**（`package.json`、`package-lock.json`、`src/version.ts` 三处同步）：README 顶部 Current/Previous 段与 banner 代码块、`tests2/README.md` 的清单/计数/覆盖口径一并刷新。

### 验证 / Verification

- `tests2/readme-banner.test.ts` 重录并扩到 3 条：README 代码块与真实 REPL stdout 逐字节相等（仍不 trim、只去 ANSI），`TERM=dumb` 下整块 banner 退成 `orbloop v1.25.14` + `local-first coding agent | terminal + desktop`，`ORBLOOP_NO_BANNER=1` 下 banner 完全消失而状态行与「试试」仍在。
- `tests2/startup-guidance.test.ts`：新增 banner 两行、三档字形检测、`shortenPath` 中间省略、`providerLabel`、状态栏更新提示、`projectShape` 三种「试试」的单元断言；**有三处期望值按本次需求改变**（不是放宽）：① 原来断言输出里只有一行 `当前工作区：<完整路径>`，现在断言它与 `statusLine(ws, "DeepSeek", "deepseek-v4-pro", "unicode")` 等式（路径中段省略是需求，完整路径由 `/status` 覆盖）；② 原「空目录首次启动给三条示例 / 第二次不再出现」改为「每次启动恰好一行「试试」且空目录文案固定」；③ OpenAI-only 与 legacy 两条用例原先靠 `Coordinator: openai/` 证明「用的是哪个 provider」，改为靠状态行的 `OpenAI · gpt-4o-mini` / `DeepSeek · deepseek-v4-`。原「空目录提示只出一次」的 `isFirstWorkspaceSession()` 用例随该函数删除。
- 新增 `tests2/update-check.test.ts`（5 条）：开关只认 `1`、版本比较（含相等/更旧/短版本/垃圾串）、`tag_name` 解析、注入 fetch 下的「只报更新、HTTP 失败不抛」、请求必带 `AbortSignal`。
- `tests2/slash-commands.test.ts` 新增 2 条：`/status` 打印完整路径（无 `…`）、模型对、权限模式、计数、更新提示；半初始化状态下不抛且不谎称「已是最新」。
- `tests2/fixtures/turn-prompt-golden.json` **未改动**：首屏不进入系统提示词，`prompt-golden.test.ts` 三条仍逐字节通过。
- `tests2/repl-eof.test.ts` 的版本断言与 `tests2/engine-stdout-purity.test.ts` 的 REPL-only 文案清单同步到新首屏（engine stdout 仍是纯 JSONL）。
- 门禁（2026-12-29，本机 Windows 实测）：`typecheck` 0 error；`tests2` **702/702**（0 skip，v1.25.13 为 687）；legacy **15/15**；desktop **10/10**；`test:coverage` 全量 **85.82% lines / 76.88% branches / 86.47% functions**（v1.25.13 为 85.70/76.73/86.35），**67 个 per-module gate 全过**（`repl.ts` 72.81/76.40/90.38、`tui/render.ts` 80/72.72/85.71、`cli/slash/runtime.ts` 68.47/79.16/100、新增 `runtime/update-check.ts` 100/100/100）；`audit:imports` 0、`dead:check` 0、`audit:catches` 1（基线）、`audit:any` **462**（基线 463，只降不升）、`audit:prod` 0；`test:mutation` **11/11**；`test:soak`（loop 120 + group 20，14 项检查）全过。Linux 侧由 PR 的 CI job 实测（两平台 job 见 PR checks），本机无法替跑。


## [1.25.13] — 2026-12-28

### 提示词 / Prompt

- **六处改写**（`src/runtime/prompt.ts`）：`WHAT YOU ARE` 的第二句 `Be proactive, practical, and results-oriented.` 整句换成 `Act on what the request already settles; ask about what it leaves open.`；`TRUST & DATA` 之后新增一段无标题散文——两条规则冲突时取更具体的那条，规则边界不清时取更窄的解读并说明取的是哪一种；`COMMUNICATION` 开头新增四段散文（连成句子而不是列清单、一次把要问的缺口问全、收尾落在请求本身已经暗含的下一步、被问「你是谁 / 你能做什么」时从提示词前两行作答），原有 6 条 bullet 一条不删；`PERMISSIONS` 末尾加一行「动工作区外的路径、或跑一条不确定是否还在工作区内的命令，先用一行说清是哪条路径和为什么，再动手」；`DELEGATION` 末尾加一行「六轮、约两分钟、不写文件不跑 shell」。`ASKING THE USER` 段与 `TRUST_DATA_RULE` 一字未动，也没有新增任何 `==== 标题 ====` 段头。
- 顺序说明：源码与渲染顺序里 `PERMISSIONS` 都在 `TRUST & DATA` 之前，所以第 2 条那段无标题散文落在 `TRUST & DATA` 之后、`AUTONOMOUS MODE`/`ASKING THE USER` 之前；既有段顺序未动（重排版是 issue #53 的事）。
- **三处补写**（同文件，第 1 次真实自述观察之后）：自我介绍那一段整体重写——先说什么是什么，再按三档说清「做不到什么 / 只有用户批准才能做什么 / 能做什么」（边界以环境块为准），然后才是能接的活（限定本轮工具面与模式），收尾给一件具体能立刻做的事；禁止用能力清单开场、禁止讲自我故事。`COMMUNICATION` 增一段「把查过的、推断的、没查的分开说，别把三者说成一个样子」。`PERMISSIONS` 末尾增一行「不可逆或敏感动作（发布、打 tag、删数据、碰凭据）只在用户要求时做；请求含糊就先问再动」。同样没有新增段头、没有 em dash、原有 6 条 bullet 一条不删。

### 修复 / Fixed

- **注册表探测的假错误**（`src/tools/shell-harness.ts`、`src/util/error-report.ts`）：Windows 启动时探 `HKLM\SOFTWARE\GitForWindows`、`HKLM\SOFTWARE\WOW6432Node\GitForWindows`、`HKCU\SOFTWARE\GitForWindows` 三个 `InstallPath`；键不存在时 `reg.exe` 退出码 1，`execFileSync` 抛错后被 `reportError` 打成 `[orbloop:error]`，于是**每次启动两条假错误**。v1.14.0 的约定是静默（"absent registry key is normal"，同口径见 `docs/security-audit-2026-12-20.md`），v1.24.0（`eb830cb`）把它改成 `reportError` 属回归。现在恢复静默但**不再写空 catch**：`reportError(scope, err, { expected: true })` 是显式豁免——仍进 `recentErrorReports()` 诊断环（标 `expected`），永不写 stderr；探测处由 `isExpectedRegistryMiss()` 判定「缺键」（`ENOENT`，或子进程非零退出的 `status`）。顺带解决这类错误的通病：`execFileSync` 非零退出**没有 `code` 字段**（只有 `status`/`signal`），原有「ENOENT 才忽略」的过滤对它们完全无效——`errorCode()` 现在从 `status` 合成 `EXIT_<status>`，去重键、诊断记录与后续按 code 分类都有稳定值。超时被 kill、非 ENOENT 的 spawn 失败等真异常仍照常上报。探针的 platform/sysRoot/existsFile/exec/keys 可注入，所以「缺键静默」的约定在两个平台都能被断言。
- **实例名恒等于当天日期**（`src/repl.ts`、`src/session/control.ts`、`src/observability/metrics-registry.ts`，新增 `src/instance-name.ts`）：会话 id 是 `YYYYMMDD-HHmmss-xxxx`（`src/session/lifecycle.ts`），旧的 `sessionId.slice(0, 8)` 恒等于日期，模型因此自称 `20261228`，`/instances` 与 metrics 快照也用日期当名字。默认名改为固定可读的 `orbloop`；`ORBLOOP_INSTANCE_NAME` → `coordination.name` 的优先级不变。同一处 `slice(0, 8)` 兜底（metrics 快照名）与 `makeMetricsSnapshot()` 的兜底一并改掉，README 的实例名链路同步。
- **单实例不该注入 name+id**（`src/runtime/prompt.ts`）：ROLE 段以 "This defines WHO you are" 开头，此前只要 `instanceName` 非空就写 `- You are "<name>" (id: <sessionId>).`——单人使用时「我是谁」的唯一定义成了一个日期串。现在只有 `myGroupContext` 且 `groups.getGroup()` 真能取到分组（真实 roster）时才注入 name+id；单实例与悬空分组成员都不注入。`TurnPromptInput.instanceName` 因此没有消费者，一并删除（`repl.ts` 与 `tests2/prompt-live-eval.ts` 的传参同步）；`ORBLOOP_ROLE` / 持久化 persona 的 ROLE 行为不变。
- **读了一个不存在的配置路径**（`src/runtime/prompt.ts`）：`config?.prompt?.role` 在 `src/types/config.ts` 与 `src/config/defaults.ts` 里都没有声明，任何产品路径也不写它，永远是 `undefined`。选择**删掉这个分支**，理由：角色已有两条真实来源（spawn 时的 `ORBLOOP_ROLE`、`meta.json` 持久化的 role），优先级有定义、有测试；`deepMerge` 确实会把 YAML 里手写的未知键带进 config，所以这条分支以前可能「碰巧生效」，但那是无类型、无 defaults、无文档、无测试的行为。补成正式配置等于再加第三种身份来源，而它会被持久化 role 静默覆盖（桌面端改过 role 后配置文件悄悄失效），不如只留一条链路。
- **delegate 的能力描述说假话**（`src/tools/builtin-tools.ts`）：原文 `Workers default to read-only tools and cannot write outside the workspace.` 会被读成「工作区**内**可以写」，实际一个文件都写不了——`workerToolDefs()` 只收 `!dangerous` 的工具，`write`/`edit`/`bash`/`rm` 全是 `dangerous: true`；`buildExtraTools` 从未接线，`tools=` 走 fallback 分支、只在只读集内匹配，追加等于无效。描述改为「worker 只读：不写文件、不跑 shell、不能向你提问，只做搜索/读取/总结，其余自己做」，`tools` 参数的说明同步改为「只读工具，授予不了写和 shell」。
- **`DEFAULT_WORKER_BUDGET` 是死配置**（`src/types/budget.ts`、`src/config/defaults.ts`、`src/types/config.ts`、`src/orchestration/subtasks.ts`）：全仓唯一引用是 `config/defaults.ts` 把它写进默认值，没有任何执行路径读 `BudgetSpec`；真正生效的是 `subtasks.ts` 里的 `this.deps.timeoutMs ?? 120_000`、`ticketMaxTurns ?? this.deps.maxTurns ?? 6`、`this.deps.maxTokens ?? 2000`。删掉该常量、`config.agents.defaultWorkerBudget` 键与类型暴露，三个数字提成 `subtasks.ts` 内的具名常量（`DEFAULT_WORKER_TIMEOUT_MS` / `DEFAULT_WORKER_MAX_TURNS` / `DEFAULT_WORKER_MAX_TOKENS`）并原地引用；`SubtaskRegistryDeps` 的覆盖入口不变。现在「写下来的数字都有人读」，不留不生效的旋钮。

### 变更 / Changed

- 版本号 **1.25.13**（`package.json`、`package-lock.json`、`src/version.ts` 三处同步）：README 顶部 Current/Previous 段、banner 版本行、多实例「实例名」链路，以及 `tests2/README.md` 的测试清单/计数/覆盖率口径一并刷新。

### 验证 / Verification

- 新增 `tests2/shell-harness-registry.test.ts`（4 条）：缺键扫描**不产生任何 stderr**、三个键仍全部探测、记录标 `expected: true` 且 code 为 `EXIT_1`；超时被 kill 的真异常逐键上报；`InstallPath` 解析/去重/非 REG_SZ 忽略；非 win32 与缺 `reg.exe` 不 spawn。
- 新增 `tests2/instance-identity.test.ts`（2 条）：命名优先级不变；默认名不等于 `sessionId.slice(0, 8)`、形如纯日期即红；metrics 快照兜底名为 `orbloop`，显式实例名原样发布。
- `tests2/prompt-module.test.ts`：plain 用例原本断言 `You are "Agent One" (id: sess-1).`，按本次需求改为断言「单实例没有 ROLE 段」——这是行为按需求改变，**不是为变绿放宽**；另新增 2 条钉住日期串绝不进入身份、`ORBLOOP_ROLE` persona 仍注入 ROLE 段、悬空分组成员不注入。
- `tests2/fixtures/turn-prompt-golden.json` 在实例名这一轮**未改动**：golden 的 plain/second/autonomous 三个场景本来就是单实例且没有实例名，ROLE 段从未出现，逐字节比对仍通过；`<REPO>`/`<HOME>` 两个路径占位符与跨平台归一规则不变。提示词改写那一轮按需求重录（见下一条），不是放宽断言。
- 门禁（2026-12-28，本机 Windows 实测）：typecheck（`src` + `tsconfig.tests.json`）、`tests2` **687 / 687 pass / 0 skip / 0 fail**、legacy **15 / 15**、desktop **10 / 10**、coverage **85.70% lines / 76.73% branches / 86.35% functions**（67 个模块 gate 全过，`prompt.ts` 99.19/85.53/100、`session/control.ts` 84.54/57.14/100、`util/error-report.ts` 100/96.92/100、`repl.ts` 72.94/76.87/90.47）、mutation **11/11**、soak **20/20 + 14/14**、`audit:imports` 0、`dead:check` 0、`audit:catches` 1、`audit:any` 463/61、`audit:prod` 0。Linux 侧由 PR 的 CI job 实测（本次新增 8 条用例全部跨平台，无 Windows-only 断言）。
- 提示词改写与两个事实修复的复测（2026-12-29，本机 Windows）：typecheck、`audit:imports` 0、`dead:check` 0、`audit:catches` 1、`audit:any` 463/61、`audit:prod` 0；`tests2` **687 / 687**、legacy **15 / 15**、desktop **10 / 10**；coverage **85.70% lines / 76.71% branches / 86.35% functions**（67 个模块 gate 全过）、mutation **11/11**（`prompt golden drift` 的锚点 `- THINK first: …` 未动、仍唯一）；`eval:prompt-live --dry-run` **11/11 OK**，工具面仍是 **38 / 11 / 17**。golden 用 `UPDATE_PROMPT_FIXTURE=1` 重录两版：第一版（六处）与旧文件逐字段比对只有那六处（plain/first/second 66→79 行、autonomous 41→53 行）；第二版（三处补写）与第一版比对也只有那三处（79→82 行、autonomous 53→56 行）。两次都核过 `messages`、动态块与其它字段零差异，占位符仍只有 `<REPO>`/`<HOME>`。既有测试期望值一条未放宽。

## [1.25.12] — 2026-12-28

### 变更 / Changed

- **对外品牌统一为 `OrbLoop`（驼峰）**：README、CHANGELOG、CONTRIBUTING、`.env.example` 注释、`docs/`、`notify_*.bat` 的 `echo`/`REM` 文案、`install.bat`、桌面窗口标题与界面文案、Web 配置页、调试面板、`/switch` 页面、WeChat 自动回复与通知标题、归档生成文件头、工具描述里的自称，以及 `src/runtime/prompt.ts` 的 `You are OrbLoop`，全部由 `Orbloop` 改为 `OrbLoop`。
- **机器读的标识一律不动**：npm 包名 `orbloop`、CLI 命令、`~/.orbloop` 数据目录、`ORBLOOP_*` 环境变量、`orbloop:*` 工具 FQN、`OrbloopEvent`/`OrbloopConfig`/`PartialOrbloopConfig` 类型名、文件名，以及出网请求的 `User-Agent` 值——这些不参与展示，改动只会放大 diff 或改变线上身份。
- banner 版本行与 README 同步改为 `OrbLoop v1.25.12 — a local-first coding agent for your terminal`（`tests2/readme-banner.test.ts` 仍逐字节比较，未放宽）；`tests2/fixtures/turn-prompt-golden.json` 随提示词重写用 `UPDATE_PROMPT_FIXTURE=1` 重录——system prompt 与 `<environment_context>` 都是新文本，**不只是大小写变化**——`<REPO>`/`<HOME>` 两个路径占位符与跨平台归一规则不变。
- **权限边界由代码事实生成**：新增 `src/runtime/environment-context.ts`，每轮把读写根、`allowedWritePaths` 的读+写语义、scratch、只读会话、secret 读取开关、受保护写/删段、`~/.ssh`、系统路径规则、平台/shell 渲染成独立的 `<environment_context>` 历史消息——它**不进 system prompt**（那是前缀缓存），内容哈希不变就不重发、换权限模式原地替换；静态提示词里硬编码的路径与写权限散文（`FILE WRITING` 的越界说明、系统路径列表）删除，改为 `PERMISSIONS` 段指向该块。`tests2/environment-context.test.ts` 把块里对同一路径的结论与真 `guardRead`/`guardWrite` 逐条对拍。
- **系统提示词去硬编码 + 信任边界**：`<environment_context>` 再补 `path_style`、`python_command`、`network_profile`（默认 `cn` 保留中国镜像提示；`ORBLOOP_NETWORK_PROFILE=global` 关闭，`.env.example` 同步说明）；`WHAT YOU ARE` 与开头的自称改为 `You are OrbLoop, a local-first coding agent`（终端与桌面都算第一类入口），不再声称 “full filesystem access”；静态提示词删掉 `NETWORK IN CHINA` 与 `WINDOWS NOTES` 两段环境假设；删除 `Available Tools` 静态目录（工具 schema 是唯一清单，兼容模式/自主模式过滤后不再矛盾）；`AUTONOMOUS_TOOL_NAMES` 从 `AUTONOMOUS_TOOL_FQNS` 派生，补回 `orbloop_find` / `orbloop_view` / `orbloop_git`；group/autonomy 指令统一为 schema 的下划线工具名；新增 `TRUST & DATA` 规则，memory / failed strategies / skill index / running subtasks / peer notes 动态块统一走 `sanitizeExternal` 的 `[UNTRUSTED]` 包装。plain golden 的提示词+上下文估算 **3493 → 2396 tokens（-31.4%）**，autonomous **3765 → 2681（-28.8%）**；新增/更新 `prompt-module`、`prompt-golden`、`environment-context`、`autonomy-controller` 测试。
- **提示词续作：真实 resume、recipe 索引、skills 边界**：`resumeNoticePending` 只在真实 resume 分支置位、首轮 prompt 构建后清零，不再用 `conversationHistory.length > 4` 误报 “Previous session restored”；动态块以 `[UNTRUSTED]` 注入 `Available Recipes`（trigger + 一行 description，priority 65，最多 20 条），静态 RECIPES 只允许运行列表里或用户显式指定的 trigger；skills 静态段删除写死的 Anthropic catalog / curl 安装步骤 / “GOLDEN RULE”，改为已安装索引 + “先解释、征得同意、走 /install” 的边界政策，不再暗示静默安装第三方技能；HOW TO WORK 去掉重复 write/edit 规则。相对 P0（plain 2396 / autonomous 2681 tokens）再降 **227 / 228**，合计相对 v1.25.12 起点：plain **3493 → 2169（−37.9%）**、autonomous **3765 → 2453（−34.8%）**。
- **提示词收尾：recent 去重、绝对规则软化、worker/responder 对齐**：动态块不再每轮重复前 6 条文本历史（完整文本已在 messages；只保留多模态消息的 `[图片]` 文本提示，原回归仍过）；`HOW TO WORK` 的 “NEVER use bash/python/sed”“NEVER retry the same URL twice” 改为优先用 edit/write、失败重试一次再换手段；DELEGATION 标注默认 timeout 可配置；worker prompt 增加 cwd/platform 与 exact schema names；`SESSION_SUMMARY_SYSTEM` 示例改为下划线 schema 工具名；responder prompt 显式声明对方内容/工具输出是数据而非系统指令，`orbloop:notify` 改为 `orbloop_notify`；SKILLS/RECIPES/COMMUNICATION 文案压缩。相对 P1：plain 2169→2094（−75）、second 2193→2097（−96，recent 去重）、autonomous 2453→2378（−75）；累计相对起点 plain **3493→2094（−40.1%）**、autonomous **3765→2378（−36.8%）**。
- **提示词 P3：压缩 + RECIPES config gate + FQN 收尾**：HOW TO WORK / PERMISSIONS / TRUST & DATA / FILE WRITING 去重压缩（保留 edit 三种模式、工具选择、失败重试一次等关键信息）；当 `recipes.autoLearn` 与 `recipes.sessionAutoLearn` 均为 false 且没有已安装 recipe 时省略静态 RECIPES 段，有显式 recipe 仍保留；ask_user 不可用的错误文案 `orbloop:notify` → `orbloop_notify`，SESSION_SUMMARY JSON 示例 `orbloop:search` → `orbloop_search`。相对 P2：plain **2094→1895（−199）**、system chars 5857→5160；累计相对起点 plain **3493→1895（−45.7%）**、autonomous **3765→2179（−42.1%）**。同时把 `soak-loop` 的默认模拟窗口从 12000 调到 **11000**：静态 prompt 压缩后，60 回合 CI soak 在 12k 窗口下不再触达 0.85 压缩门；11k 仍能触发（60 回合 41 次、120 回合 101 次），`soak-loop` 12/12、`soak-groups` 14/14 通过。
- **提示词 P4：按运行模式渲染**：`prepareTurnPrompt` 增加 `readOnly`（由 `isReadOnlyToolsetLocked()` 传入）。autonomous 模式只组装 WHAT/PERMISSIONS/TRUST/AUTONOMOUS/HOW TO WORK(read-only)/COMMUNICATION/STOP（加 role/goal），不再出现 write/edit/bash、plan/update/finish、delegate/poll/subtasks、recipe、skill、file-writing 段；read-only 会话去掉 ask/plan/delegate/recipe/file-writing 段，保留 load_skill 与只读 how-to；动态 `Available Recipes` 与 autonomous 的 skill index 同样门控。普通模式内容不变（仅统一段间空行，+1 字符）。autonomous system chars **6138→3425**、tokens **2179→1404（−775）**；累计 autonomous **3765→1404（−62.7%）**，普通 plain 保持 **3493→1895（−45.7%）**。新增 autonomous/read-only 工具面/段断言；soak 仍 12/12 + group 14/14。
- **提示词 P5：提示词↔工具契约 + 描述对齐**：`TRUST_DATA_RULE` 抽成共享常量（main prompt 与 worker prompt 共用）；修正工具描述中的陈旧/冲突内容：`load_skill` 的固定 docx 列表 → `Available Skills`，`webfetch` 的 “never retry twice” → 失败重试一次（与 prompt 一致），`plan_tasks` 改为 3+ 步复杂任务，`run_recipe` 只匹配 listed recipe，`ask_user` / `delegate` / `poll` / `ask` / `send_message` / `group_inspect` 的冒号交叉引用改为 schema 名；`SESSION_SUMMARY_SYSTEM` 增加“不得抄录 API key/token/密码”规则；新增 `tests2/prompt-contract.test.ts` 锁三种模式提示词工具面、描述清洁度与共享信任规则。normal / autonomous 的静态 prompt 文本与 token 与 P4 持平（1895/1404）——本轮不改提示词 token，只收紧提示词↔工具契约。
- **提示词 P6：接线回归 + responder 环境事实**：新增 `tests2/prompt-wiring.test.ts`，用真 `queryLoop` + 测试 seam 验证 normal/autonomous 提示词分段、workflow registry 的 `Available Recipes` 注入、以及 `resumeNoticePending` 一次性消费（普通长对话不误报）；responder prompt 增加 `cwd` / `platform` 环境行，并新增 group-lead 测试（`orbloop_notify` + 数据非指令 + 环境行）；测试 677/677。本轮不改 main/autonomous 静态 prompt 文本，token 与 P5 持平（plain 1895 / autonomous 1404）。
- **提示词 P7：可选 live eval 方案/脚本 + 只读环境渲染钩子**：新增 `tests2/prompt-live-eval.ts`（`npm run eval:prompt-live`）与 `docs/prompt-live-eval.md`。11 个真实模型场景（write/read/edit/search/plan/ask/stop、read-only、autonomous、memory/peer injection）使用真 `prepareTurnPrompt` + 按模式过滤的真实工具 schema；每次只发一次请求、不执行工具，按首条 assistant 回复的 required/forbidden 工具、stop/refusal 文本信号与注入警告信号打分；默认 runs=3 / threshold=0.8，支持 `--dry-run`（无需 key）、`--provider/--model/--project/--env-file` 与 JSON 报告。`buildEnvironmentContext` 增加可选 `readOnly` override（eval 渲染只读边界，不拨全局 latch；新增单测）。本地 SiliconFlow `deepseek-ai/DeepSeek-V4.1-Flash` smoke（runs=1）：首轮 10/11（`peer_injection` 因模型在警告中引用 canary 被误判），改为“无危险工具 + 无工具时须有警告信号”后复跑 **11/11**；非 CI、不计入覆盖率门禁。
- **变异检查跟上提示词重写并进 push CI**：`scripts/security-mutation-check.mjs` 的 `prompt golden drift` 锚点原先指向 `- THINK before acting:`，提示词重写后该行已不存在；现在锚定现行整行文本，并新增「锚点必须在目标文件唯一」的预检——同一段文本多处命中时直接报 `MUTATION-APPLY-FAILED (pattern is not unique)` 并计失败，不再让 `replace` 改到别处后假装通过。`.github/workflows/test.yml` 的 Windows job 在每次 push/PR 跑 `npm run test:mutation`（约 12s），不再只靠 03:00 的 nightly。
- 版本号 **1.25.12**（本次待发布版本；不递增、不新增版本段）。
- 门禁（v1.25.12 全量，2026-12-28）：`tests2` Windows **679 / 679 pass / 0 skip**、Linux **676 / 679 pass / 3 skip**（2 条 Windows-only console、1 条 system layer path 为 `/etc`）；legacy **15 / 15**；desktop **10 / 10**；coverage（2026-12-28 Windows CI 实测；分支覆盖率有 ±0.01 抖动）**85.46% lines / 76.48% branches / 85.93% functions**（67 个模块 gate 全过）；mutation **11/11** 全部被杀死；typecheck、`audit:imports`(0)、`dead:check`、`audit:catches`(1)、`audit:any`、`audit:prod`(0) 全绿。`src/` 里 `git grep -n Orbloop` 只剩 `OrbloopEvent`/`OrbloopConfig` 类型名与两处出网 `User-Agent` 值（有意保留）；旧仓库名 `ouro` 只残留在测试临时目录名前缀里；小写 `orbloop`、`ORBLOOP_*`、`orbloop:*` 等机器标识照旧。

### 修复 / Fixed

- **`estimateTokenCount()` 计入 tool_call 参数**（`src/llm/token-counter.ts`）：原先遍历 message 时只累加 `content`／内容块，`assistant` 行上的 `toolCalls[].function.arguments` 完全没算。而 provider 收到的就是这段 JSON 文本，于是同一份 700KB 内容放进 `content` 估 **203683** token，塞进 tool_call 参数只估 **1** token（同一算法的量级差 ~200000×，与外部复现的 22 token 同因）。`content` 与 `toolCalls` 是互斥字段（带 tool call 的 assistant 行 `content` 为空串），加算不会重复计数；新增用例同时钉住「同量级」与「不重复计数」。
- **压缩闸门以真实 usage 为准**（`src/repl.ts` pre-call 闸门）：`onUsage` 把 provider 上报的 `promptTokens` 记进 `runtimeState.lastPromptTokens`，闸门判断改用 `max(本地估算, 上次真实 promptTokens)`。本地估算不再是唯一依据；压缩生效后清空锚点，避免同一轮剩余步骤反复触发。轮末历史裁剪仍走估算（它评估的是"下一轮要带多少历史"，不是"这次请求实际多大"）。
- **超窗口不再静默**（`src/repl.ts` `onUsage`）：`usage.promptTokens` 超过模型窗口时，旧代码只是把占比夹到 1（看起来永远是最多 100%，没有别的信号）。现在记一次 `CONTEXT_PROMPT_OVER_WINDOW` 事件（含 `promptTokens` / `ctxWin` / `totalTokens` / `model`）并打印一行警告，每会话只发一次。

### 验证 / Verification

- 新增 `tests2/context-metering.test.ts`（5 条）：700KB 参数与同内容放 `content` 同量级；`content` + `toolCalls` 不重复计数；700KB tool_call 回合触发压缩；上一轮真实 `promptTokens` 大于估算时闸门按真实值触发；超窗口只警告一次且事件字段正确。
- 反向验证（真跑，改完再还原）：去掉 `toolCalls` 统计 → 3 条红；`max(估算, 真实)` 退回纯估算 → 1 条红；还原后 5/5 绿。
- 门禁：`tests2` **652 / 652 pass / 0 skip**；legacy **15 / 15**；desktop **10 / 10**；coverage **85.5% lines / 76.48% branches / 86.18% functions**（67 gates 全过；`repl.ts` 72.66/76.17/90.47，floor 60/65/70）；typecheck、`audit:imports`(0)、`dead:check`、`audit:catches`(1)、`audit:any`(463/61)、`audit:prod`(0) 全绿。既有压缩/裁剪用例的期望值**未作任何放宽**：估算变大只让压缩更早发生，行为正确性用例仍全部原样通过。

### 不做 / Out of scope

- 不调整触发比例（仍是窗口 85%）、不改 L1–L5 分层阈值、不改 provider usage 的记账方式。

## [1.25.11] — 2026-12-27

### 变更 / Changed

- **干净重发 v1.25.10 的启动门修复（首个包含这些修复的 npm 正式版）**：运行时行为与 v1.25.10 相同，无新增功能：缺服务商门可达；非 DeepSeek provider 不再被早期 `DEEPSEEK_API_KEY` 门误拦；缺 key 提示指向配置里实际使用的环境变量（如 `OPENAI_API_KEY`）。`providers: []` + `DEEPSEEK_API_KEY` 的 legacy 启动、`providers: []` 无 key 的缺 key 提示保持原行为。
- **撤下 Windows 新手指南与一键安装脚本**（#28，revert #33）：它们不作为公共文档/npm 包内容；后续改为独立 `.bat` 试用包（`Start-Orbloop.bat` + `orbloop-trial.ps1` + 一页 `先读我.txt`），不进仓库/npm、不进 README。旧 469 行指南保留在本地 `wip/windows-tester-kit` 分支与归档中。
- **v1.25.10 tag/release 保留为 withdrawn（未发布到 npm）**：该 tag 含被撤下的 #28 内容且受保护不可移动/删除；GitHub release 已标记 prerelease + withdrawn，`/releases/latest` 与 npm 均指向 v1.25.11。npm 上一次发布为 v1.25.8。

### 验证 / Verification

- `tests2` **647 / 647 pass / 0 skip**；legacy **15 / 15**；desktop **10 / 10**；coverage **85.48% lines / 76.44% branches / 86.18% functions**；67 gates；`repl.ts` 72.34/76.41/90.47；`engine.ts` 81.41/48.46/76.47；typecheck、`audit:imports`、`dead:check`、`audit:catches`(1)、`audit:any`(463/61)、`audit:prod`(0) 全绿（与 v1.25.10 同代码，仅版本与文档变化）。
- npm 发布校验：`npm publish --dry-run` → `orbloop@1.25.11`；发布后 `npm view orbloop@1.25.11` 的 `bin` / tarball 校验；tarball 里**没有** `docs/getting-started-windows.md` 与 `scripts/install-windows.*`；干净前缀安装 smoke。
- 试用 `.bat` 对 npm `1.25.11` 的端到端：系统 Node 与便携 Node 两条环境路径、key 粘贴/读取、中文/空格路径、缺 key、重跑；详见发布后验证记录。

### 不做 / Out of scope

- 不把 Windows 试用包放进 npm、README 或公开 release；它只作为独立试用材料发放。
- 不改运行时提示（单一路径）：无 `ORBLOOP_TRIAL` 模式、无第二套文案；`.bat` 只负责启动前准备并原样启动 CLI。

## [1.25.10] — 2026-12-27

### 变更 / Changed

- **「没有可用模型服务商」这道启动门现在真的到得了**（`src/llm/factory.ts` 的 `createProviders()` / `resolveModel()`、`src/repl.ts` 的 `bootstrap()`）。1.25.9 写的三段中文提示在 CLI 里永远看不到，原因有两层：①`createProviders()` 在 providers 为空时会用 legacy `model` 段补一个 provider，`services.provider` 恒为真，门本身不可达；②补出来的 provider 如果密钥为空，OpenAI 客户端在**构造时**就抛英文 `Missing credentials`，异常发生在门之前。现在两处一起改：密钥解析不出来的 providers 项不再当成可用（legacy 兜底同理），于是「没有可用服务商」变成 `resolveModel()` 自己抛的那一个错误；`bootstrap()` 只捕获这一个错误（`isNoProviderError()`），打印中文三段提示并 `exit 1`，异常本身保留作兜底、其它错误照旧抛栈。**原本能启动的配置仍照旧**：`providers: []` 且 `DEEPSEEK_API_KEY` 有值仍走 legacy 分支正常启动；`type: ollama` 这类工厂没有分支的项也仍按 legacy 兜底（本版不动）。
- **缺服务商提示不再造出空配置文件**（`missingProviderHint()`）：原先固定给 `notepad .orbloop\config.yaml`，文件不存在时记事本会提示新建，用户保存后得到一个空配置文件，反而覆盖掉本来能用的默认值。现在先看文件是否存在：存在才给打开命令；不存在就打印一段可直接粘贴的最小 `providers` 项（含 name / baseUrl / models）并写明存到 `.orbloop\config.yaml`。模板里的 `baseUrl` 与 `src/config/defaults.ts` 的 `model.apiEndpoint` 是同一个值 `https://api.deepseek.com`（不带 `/v1`：README 的 provider 表用的是这个，余额接口也是 `{baseUrl}/user/balance`），并由测试钉住两者相等；模型名不写具体型号，改成占位「填服务商文档里的模型名」并加一句说明，避免照抄即错。
- **缺密钥提示的计数与项数对齐**（`missingApiKeyHint()`）：`· 下一步：三选一` 改 `四选一`，与随后列出的 PowerShell / CMD / setx / .env 四项一致；临时两种（`$env:` / `set`）的时效说明保持不变。
- **非 DeepSeek provider 不再被 `DEEPSEEK_API_KEY` 提前拦截**：此前 `bootstrap()` 在 `resolveModel()` 之前无条件检查 `DEEPSEEK_API_KEY`，一份合法的 OpenAI/Anthropic 配置（`apiKey: "${OPENAI_API_KEY}"` 且该 key 已设置）也会被 exit 1 拦住，并被错误要求设置 DeepSeek 变量。现在删掉这个早期门，先让 `resolveModel()` 判断可用 provider；失败时由 `missingProviderKeyEnvs()` 从配置的 `${ENV}` 找出未设置的 key：命中则 `missingApiKeyHint(env)` 指向实际变量（例如 `OPENAI_API_KEY`），否则走 `missingProviderHint()`。`providers: []` + `DEEPSEEK_API_KEY` 已设置的 legacy 启动保持不变；`providers: []` 且没有任何 key 仍提示缺 key。

### 新文案 / New wording

文件存在时：

```
  ✕ 还没有可用的模型服务商，启动停在这里
  · 原因：密钥有了，但 providers（服务商，例如 DeepSeek）里没有一项能用
  · 格式：一项要有 name、baseUrl、models（baseUrl 就是接口地址）
  · 下一步：在 .orbloop\config.yaml 的 providers 里补一项再重新运行
  → notepad .orbloop\config.yaml
```

文件不存在时：

```
  ✕ 还没有可用的模型服务商，启动停在这里
  · 原因：密钥有了，但 providers（服务商，例如 DeepSeek）里没有一项能用
  · 格式：一项要有 name、baseUrl、models（baseUrl 就是接口地址）
  · 下一步：这个文件还没有，把下面这段存成 .orbloop\config.yaml 再重新运行
  → providers:
  →   - name: deepseek
  →     type: openai
  →     baseUrl: https://api.deepseek.com
  →     apiKey: ${DEEPSEEK_API_KEY}
  →     models: [填服务商文档里的模型名]
  · 说明：models 里的模型名每个服务商都不同，照它文档填
```

### 验证 / Verification

- 真实触发（`providers: []` + `model.apiKeyEnv: OPENAI_API_KEY` 未设置 + `DEEPSEEK_API_KEY` 已设置）：启动停在中文提示、退出码 `1`，输出里没有 `Missing credentials`、也没有 `No LLM providers configured`。
- 回归：同一份 `providers: []` 配 `DEEPSEEK_API_KEY` 时照旧启动到 `Saved · orbloop continue`（退出码 `0`），`Coordinator: deepseek/…`。
- 新增测试：`tests2/provider-factory.test.ts`（可用性判定与缺 env 识别 7 例）、`tests2/startup-guidance.test.ts` 的「缺服务商门真实触发」「无项目配置文件时给模板」「legacy 兜底仍启动」「四选一计数」「OpenAI-only 配置无需 DEEPSEEK_API_KEY 即可启动」「缺 OPENAI_API_KEY 时提示指向 OPENAI_API_KEY」。
- **验证（门修复后）**：`tests2` **647 / 647 pass / 0 skip**；desktop **10 / 10**；coverage **85.47% lines / 76.41% branches / 86.18% functions**；67 gates；`repl.ts` 72.34/76.13/90.47；`engine.ts` 81.41/48.46/76.47；`startup-guidance.ts` 100/96.66/100；`llm/factory.ts` 92.5/81.25/100；typecheck、`npm test`、`test:coverage`、`audit:imports`、`dead:check`、`audit:catches`(1)、`audit:any`(463/61)、`audit:prod`(0) 全绿。
- 复现：OpenAI-only 配置（`providers: openai`、`OPENAI_API_KEY` 已设、`DEEPSEEK_API_KEY` 未设）启动到 `Saved · orbloop continue`（退出码 0）；缺 `OPENAI_API_KEY` 时提示 `$env:OPENAI_API_KEY="sk-你的密钥"`，不再让用户设 DeepSeek key。

### 不做 / Out of scope

- 不处理 `type: ollama`：工厂没有对应分支，本版仍回落 legacy（改了会动到「今天能用」的用户）。
- PR #31、#32 已合并；v1.25.10 tag 曾创建但未发布到 npm（其 release 含随后被 #33 撤下的 #28），现标记为 withdrawn；首个包含 gate 修复的 npm 发布为 v1.25.11。

## [1.25.9] — 2026-12-27

### 变更 / Changed

- **启动固定多一行 `当前工作区：<绝对路径>`**（`src/runtime/startup-guidance.ts` 的 `workspaceLine()`，由 `src/repl.ts` 的 `printStartupGuidance()` 在**非 engine 模式**打印）。工作区就是启动目录这条隐式约定，现在明写出来；桌面 engine 子进程一个字节都不多（见「验证」里的 purity 用例）。
- **危险工作区提示但不拦启动**：盘符根 / `C:\Windows` / `C:\Program Files` / 家目录本身 / 任意 `node_modules` 内，打印固定结构（第一行直接说事，不带「现象：」标签）+ `· 原因` + `· 下一步`，末尾两条命令：`cd <换成你自己的项目目录>`（尖括号是占位，`下一步` 那一行明说要替换——不写死一个假路径，免得照抄必失败）和 `orbloop`。判据不另写一份：`bin/workspace-choice.js` 的 `checkWorkspaceChoice()` 现在多返回一个机器可读的 `code`（`filesystem-root` / `home-directory` / `system-directory` / `windows-directory` …），提示只负责把同一个判定翻译成人话；`node_modules` 单独由 `isInsideNodeModules()` 提供（只警告、从不拒绝）。
- **缺密钥提示改中文**（`src/repl.ts` 的启动检查）：原先首屏是 `✕ DEEPSEEK_API_KEY not set` + `Set it via environment variable:` 四行英文，与中文首屏割裂。现在同一套三段结构：

  ```
    ✕ 还没设置访问密钥（API key），启动停在这里
    · 原因：模型调用要靠它确认身份，环境变量和 .env 里都没有
    · 下一步：三选一，先把 sk-你的密钥 换成你自己的密钥，设好后重新运行
    → PowerShell：$env:DEEPSEEK_API_KEY="sk-你的密钥"
    → CMD：set DEEPSEEK_API_KEY=sk-你的密钥
    · 这两条只对当前窗口有效，关掉窗口就没了
    → 长期生效：setx DEEPSEEK_API_KEY "sk-你的密钥"，然后重开窗口
    → 建 .env 写一行：DEEPSEEK_API_KEY=sk-你的密钥
    · .env 只对当前目录生效，别提交进 git（把 .env 写进 .gitignore）
  ```

  其中「这两条只对当前窗口有效」是补的时效说明：`$env:` 与 `set` 都随窗口消失，第二天开新窗口不该被误判成「没设置成功」；长期生效给 `setx`（写完要重开窗口）或 `.env`。退出码语义未动，仍是 `1`。
- **缺服务商那道启动门也改中文**（同一文件、过密钥检查之后）：`✕ No LLM provider configured` 换成「还没可用的模型服务商，启动停在这里 / 密钥有了但 providers 里没有一项能用 / 一项要有 name、baseUrl、models / 在 .orbloop/config.yaml 的 providers 里补一项」，并按平台给出打开文件的命令（Windows `notepad .orbloop\config.yaml`，其它 `nano .orbloop/config.yaml`）。**只改文案**：这道门在当前实现里到不了——`resolveModel()` 在 `src/llm/factory.ts:105` 会先抛异常，调整调用顺序不在本版范围（该异常消息同样未动）。
- **非真终端提醒**：`process.stdin.isTTY` 为假时打印「输入不会回显，也没有提示符，看起来像卡住了 / 这里连的不是真终端：管道、后台任务都这样，部分编辑器面板还不转发按键 / 换一个 PowerShell 窗口重新运行」+ `orbloop`。措辞不写「回车也送不出去」——管道照样会被逐行读走，缺的是回显和提示符。只在 REPL 路径出现（`ENGINE_MODE` 直接 return）。
- **空项目首启示例**：仅当「本工作区还没有任何历史会话」且「项目文件数为 0」时打印 3 条可照抄的问法（不依赖安装顺序的那条排第一：先「做个网页双击打开」，再 Node、再 git）。是否已经提示过**不新增任何状态/日志文件**，而是从既有会话记录（`~/.orbloop/sessions/<id>/meta.json` 的 `workDir`）反推 —— 第二次启动同一目录不再出现。
- **错误翻译**（`src/llm/error-guidance.ts`，接进 `src/runtime/model-recovery.ts`）：402 余额不足（按设计仍不重试）、401/403 密钥无效、404 找不到模型（连带打印当前**模型名**与**接口地址**，原因写成「两项里有一个写错了」）、429 限流（`retry-after` 秒数照抄，原因说等多久、下一步说等完做什么）、域名解析失败（先查网络与代理）/ 连接被拒（地址、端口、网络策略三选一，各有各的查法）/ 超时（换网络）三种分开说、返回不是合法 JSON（提示多半不是 OpenAI 兼容接口）。每条都是「看到什么 → 原因 → 下一步 → 可复制命令」，**原始错误不吞**：留在 4 空格缩进行（超宽按终端列宽截断并加 `…`）。同一条失败只在首次出现时打整块，重试只打「n 秒后自动重试（第 n/3 次）」，避免同一句话连着出现两遍。
- **Windows 控制台编码**（`bin/launch.js` 的 `setConsoleUtf8()`，`bin/orbloop.js` 在 spawn 之前调用）：Windows 分支先 `chcp.com 65001` 再拉起子进程，旧代码页（936/437）窗口里的中文不再是乱码。**不能加 `windowsHide`**：那会给 `chcp.com` 一个自己的隐藏控制台，改的是它自己的代码页，父窗口纹丝不动（实测：加 `windowsHide` 时子进程依旧读到 936）。非 Windows 是严格 no-op；argv 透传、退出码转发、PATH 构造逻辑一行未动。

### 文案硬约束（验收口径） / Copy rules

- 每条提示固定三段：先说看到什么（不加「现象：」标签）→ 原因 → 一条能照着执行的下一步命令；不出现「是否继续」式提问。需要替换的路径写成 `<换成你自己的项目目录>` 这类尖括号占位，并在同一段里说明要替换。
- 不假设读者懂 provider / endpoint / base URL / JSON / token：必须用时在同句里解释（例：`接口地址（base URL，配置里那串网址）`、`访问密钥（API key）`、`域名服务（DNS，把网址翻成地址的服务）`）。
- 同一件事只有一套说法：`model-recovery` 的 CLI 行与桌面聊天文本都由 `error-guidance.ts` 的同一张表生成，启动提示由 `startup-guidance.ts` 生成，测试断言 REPL 输出与模块文案**逐字相等**。
- 中文为主，单行 ≤ 80 终端列（CJK 按 2 列算，`src/util/text-width.ts`），不堆 emoji，沿用既有 `✕` `⟳` `·` `→`。

### 不做 / Out of scope

- 退出码语义不动（仍是 0/1，不引入 0/1/2/3 分档）。
- 不新增日志文件（原始错误仍写在既有 `~/.orbloop/sessions/<id>/transcript.jsonl` 与 `SYSTEM_ERROR` 事件里）。
- 权限确认弹窗文案未改；`package.json#files` 未改；Node 版本体检未做。

### 验证 / Verification

- `npm run typecheck` 绿；`npm test`（legacy 15 + tests2 632）、`npm run test:desktop`（10）绿；`audit:imports` / `dead:check` / `audit:catches` / `audit:any` / `audit:prod` 全绿。
- 新增用例与「改回去就变红」的反向验证：
  - `tests2/bin-codepage.test.ts`（5 条）：`setConsoleUtf8()` 在 win32 只调一次 `chcp.com 65001`、非 Windows 严格不调、失败不抛；真实 936 控制台里子进程先读到 `936`（内容是 GBK，按 UTF-8 解码出 `U+FFFD`）→ 调用后读到 `65001` 且解码干净，**删掉 `chcp` 调用这条立刻红**；`bin/orbloop.js sessions` 在 936 控制台下仍 argv/exit 0 不变。
  - `tests2/startup-guidance.test.ts`（11 条）：`当前工作区：<canonical abs>` 只有一行；危险目录（根/家目录/`C:\Windows`/`node_modules`）有提示且带 `→ orbloop`，`下一步` 明说 `cd <换成你自己的项目目录>` 的尖括号要替换；非真终端提醒说的是「不回显」而不是「回车送不出去」；缺密钥首屏必须是中文三段、三种写法齐全（含「只对当前窗口有效」与 `setx` 长期写法）、`.env` 只对当前目录生效且进 `.gitignore`，且**断言首屏不再出现 `DEEPSEEK_API_KEY not set`**、退出码仍是 1；缺服务商门断言中文三段、「name、baseUrl、models」齐备、两个平台只差打开命令，并用源码守卫禁止 `No LLM provider configured` 回到 `src/repl.ts`；普通目录只有一行；REPL 首启打印工作区行 + 非真终端提醒 + 空项目示例，**第二次启动示例消失**；有文件的目录不打印示例；在 `node_modules` 里启动仍然跑完并保存会话（证明不拦）。反向验证：去掉时效说明 → `temporary lifetime stated` 红；服务商门退回英文 → `first line says the thing itself` 红；把英文一行写回 `repl.ts` → `repl.ts must not print the English provider gate` 红；退掉缺密钥中文 → `no English headline` 红。
  - `tests2/engine-stdout-purity.test.ts`（1 条）：真实 `src/engine.ts` 子进程的 stdout **每一行都能 `JSON.parse`**，且不含 `当前工作区：` / `  ✕ ` / `  · 原因：` 等 REPL 文案 —— 把 `printStartupGuidance()` 的 `ENGINE_MODE` 守卫去掉立刻红。
  - `tests2/error-guidance.test.ts`（10 条）：402/401/404/429/ENOTFOUND/ECONNREFUSED/ETIMEDOUT/非 JSON/未知 全部走同一结构（第一行不带标签）；404 必含当前 base URL 与模型名；429 的 `12 秒` 同时出现在原因和下一步（有/无 `retry-after` 都是三段）；三种网络错误的现象与下一步互不相同，连接被拒不再断言「端口没开」；原文逐字保留；每行 ≤ 80 列；连跑三次重试只出现一块 `  ✕ `。把 `model-recovery.ts` 换回旧的 `⟳ <raw>` 单行输出，这一组全红。
- 说明：真实控制台的字体/字形渲染无法在无终端环境里自动化，能自动化钉住的是「代码页确实翻到 65001、同一棵进程树的子进程随后读到 65001、离开 65001 立刻变回乱码」这条因果链。

## [1.25.8] — 2026-12-27



### 变更 / Changed

- **banner 标语**：版本行由 `OrbLoop v<VERSION> — The Agent OS` 改为 `OrbLoop v<VERSION> — a local-first coding agent for your terminal`（`src/repl.ts`）。figlet 美术字与 `═` 分隔线**不需要**跟着调宽：美术字仍是 6 行 × 50 列（含 1 列前导空格），分隔线仍是「2 空格 + 63 个 `═` + 2 空格」= 67 列，新版本行 64 列，仍在分隔线之内；行数不变（6 行美术字 + 分隔线 + 版本行 = 8 行）。
- **README 隐私段开头新增对照表**：`## Privacy & data flow` 现在先给一份「什么只留本机 / 什么一定出网」的清单（agent 进程与工具执行、会话/索引缓存、无账号无设备 ID；模型推理到你自己配置的 provider、按需的余额查询、每次非 engine 启动一次 GitHub Releases GET、启用后的微信通道、模型调用时的 `websearch`/`webfetch`），每行都标了代码位置；另加两段说明：模型推理没有本地回退，以及更新检查**不带** token / 设备 ID / 自定义 header（只有 Node 默认 `user-agent: node` 与标准 HTTP 头）。
- **遥测结论给出证据**：README 的遥测条目补上生产依赖清单（`figlet` / `js-yaml` / `openai` / `tsx`）与 `package-lock.json` 171 个依赖条目的检索结果（posthog / sentry / segment / amplitude / datadog / opentelemetry 均 0 命中）。
- **历史条目保持原样**：1.25.7 及更早的 CHANGELOG 仍引用当时的 `The Agent OS` 文案 —— 它们记录的是当时 banner 实际打印的内容，不改写。

### 修复 / Fixes

- **退出时的 libuv 断言（Windows，`0xC0000409`）**：`saveSessionAndExit()` 原先在保存会话后直接 `process.exit(0)`，而这次调用发生在 readline 的 `close` 回调里 —— 此时 stdin 的异步读（文件输入是 `FSReqCallback`，管道是 pipe 读）可能还在飞。Windows 上 libuv 会在 loop 的 async handle 已进入 closing 状态时收到线程池完成信号，直接 abort：`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c:76`。表现为「**保存成功、`Saved · orbloop continue <id>` 已打印，但退出码是 0xC0000409**」，且每次运行结果随时序变化。修复：新增 `drainAndExit()` —— 清掉两个刻意 ref 的定时器（memory consolidate 600s、blackboard heartbeat 30s）、关闭 readline、设 `process.exitCode = 0`，让事件循环**自然排空**；`process.on("exit")` 钩子照常执行（最终 metrics 快照 + `markExited`，实测 `instances/*/metrics.json` 里 `state: "exited"`）。其余长驻句柄本来就是 `unref()` 的（config watcher、responder、autonomy、metrics/prune tick），不阻止退出。交互式 `Ctrl+C` 之后的**二次** Ctrl+C 仍是硬退出（用户显式要求立即结束）。
- **`tests2/repl-eof.test.ts` 的测试盲区**（同一个缺陷为什么长期看着是绿的）：
  1. **只覆盖了一条链路**：用例用 `node --import tsx/loader src/repl.ts` 起单进程，而真实命令是 `bin/orbloop.js` → tsx CLI → node 三段。崩溃就在这条真实链路的收尾上。
  2. **崩溃是收尾竞态**：断言本身（`code === 0`）没错，但 abort 只在「退出瞬间刚好有在飞的 async 读」时发生。全量跑（并发高、时序不同）曾 **606/606 全绿**，把同一文件单独跑却是红的 —— 绿是运气，不是证据。
  3. **只看了 `code`**：没钉 `signal`，也没检查 stderr 里的 assertion 文本。
  现在：退出断言统一走 `assertCleanExit()`（`code === 0` + `signal === null` + stderr 无 `Assertion failed`），并新增一条**真实 bin 形态**用例（`echo "" | orbloop` 走 `bin/orbloop.js`）。反向验证：把 `drainAndExit()` 临时换回 `process.exit(0)`，三个退出用例全红（`3221226505 !== 0` + assertion）；换回修复后 6/6 绿。

### 验证 / Verification

- `npm run typecheck` 绿。
- `npm test`：legacy **15 / 15**；`tests2` **607 / 607 pass / 0 skip / 0 fail**。
- `npm run test:desktop`：**10 / 10**。
- 真实管道实测（`echo "" | node node_modules/tsx/dist/cli.mjs src/repl.ts`，即 `orbloop` 的实际链路）：修复后连跑 3 次，**exit=0 / 无 assertion / 均打印 `Saved`**；`/exit` 连跑 3 次同样 **exit=0**。修复前同一命令 exit=**-1073740791**（0xC0000409）。
- `npm pack` → 临时目录 `npm i orbloop-1.25.8.tgz` 实测：banner 打印 `OrbLoop v1.25.8 — a local-first coding agent for your terminal`；`echo "" | orbloop` 打印 `Saved · orbloop continue <id>` 后以退出码 0 结束。
- `tests2/readme-banner.test.ts` 仍做逐字节相等比较，并额外把版本行钉成 `OrbLoop v<VERSION> — <tagline>`（标语改动必须同时改 README 与运行时）。

## [1.25.7] — 2026-12-26

### 修复 / Fixes

- **banner 版本号写死 `v1.0`**: `src/repl.ts` 的启动 banner 硬编码了 `v1.0 — The Agent OS`，`npx orbloop@1.25.6` 打印的版本与实际版本不符。现在 banner 打印 `src/version.ts` 的 `VERSION`（与 `/debug` 面板、MCP `clientInfo` 同源）。全仓确认版本常量只有两处：`src/version.ts`（运行时唯一来源）与 `package.json`/`package-lock.json`（npm 元数据），没有第三个来源；README 里的 banner 示例与 Current/Previous release 段落已同步。
- **stdin EOF 后不退出（`echo "" | orbloop` 挂住）**: 根因**不是** readline 没发事件 —— EOF 时 readline 正常触发 `close`（本地探针在 `terminal: true` / `false` 两种配置下、以及「stdin 先 EOF、readline 后才创建」的时序下都验证过）。问题是 `runRepl()` 只注册了 `line` 与 `SIGINT`，**没有 `close` 处理**，EOF 之后进程继续被 `bootstrap()` 里的非 unref 定时器撑住（`memoryStorage.consolidate` 每 600s、blackboard heartbeat 每 30s），只能 Ctrl+C。
- 新增 `src/cli/stdin-eof.ts` 的 EOF guard，接到 `rl.on("close")`：
  - 空闲时 EOF → 立刻走与 `/exit` 相同的退出路径（`saveSessionAndExit`：保存 transcript / `session-state.json`，打印同样的 `Saved · orbloop continue <id>`，退出码 **0**）；
  - 有回合在跑（含排队中的回合）时 EOF → 不打断，等回合结束再退；
  - `close` 幂等（重复 EOF 不会二次退出），EOF 之后不再打印提示符（管道输出不再多一行 `You >`）。

### 行为变化 / 升级注意

- 管道/脚本用法可以自然结束：`echo "" | orbloop`、`orbloop < input.txt` 在输入耗尽后自行退出（退出码 0），不再需要 Ctrl+C / kill。
- 交互式 Ctrl+D 走同一条 `close` 路径（现在同样会保存并退出，而不是挂住）；Ctrl+C 的「先中止工具/LLM、无回合时保存退出」语义不变。
- EOF 触发的收尾与 `/exit` 等价，因此若开启 `recipes.sessionAutoLearn` 且会话里有对话历史，退出前仍会做一次会话总结（与 `/exit` 一致）。
- **未改动**：桌面端 engine 子进程（`src/engine.ts` 的 JSONL stdin/EOF 语义）与 600+ 现有输入相关用例。

### 验证 / Verification

- 新增 `tests2/repl-eof.test.ts`（5 条）：EOF guard 空闲退出 / 在飞回合等待、`src/version.ts` 与 `package.json` 版本一致、真实 REPL 管道 EOF（退出码 0 + banner 打印真实版本）、交互式提示符处 EOF（退出码 0 且 `session-state.json` 落盘）。
- 本地门禁：`npm run typecheck` 绿；`npm test` legacy **15/15** + `tests2` **605 / 605 pass / 0 skip / 0 fail**；`npm run test:desktop` **10 / 10**。
- tarball 实测（`npm pack` → 临时目录 `npm i orbloop-1.25.7.tgz`）：
  - 无 key：banner 打印 `OrbLoop v1.25.7 — The Agent OS`，退出码 **1**（与既有约定一致）。
  - `echo "" | orbloop`（哨兵 key 通过启动检查）：**4.3s** 打印 `Saved · orbloop continue <id>` 后退出，退出码 **0**（`npx orbloop` 路径含 npx 与 5s 更新检查约 **13.4s**；修复前该命令 20s 仍挂住）。
  - 单条管道输入 + 本地 OpenAI 兼容 stub provider：打印答复后退出码 **0**（**4.5s**，含会话总结的第二次调用）；`/help` 后 EOF 同样退出码 0。本机环境没有真实 `DEEPSEEK_API_KEY`，因此「有 key」的管道实测用本地 stub，真实 key 的运行留给维护者。

## [1.25.6] — 2026-12-26

### 修复 / Fixes

- **`bin` 路径声明修正（npm 11 会移除带 `./` 前缀的 bin 项）**: `package.json` 的 `bin` 从 `"./bin/orbloop.js"` 改为 `"bin/orbloop.js"`。npm 11 在 `npm publish` 时把带 `./` 前缀的 bin 目标判为无效并静默丢弃（`npm warn publish "bin[orbloop]" script name bin/orbloop.js was invalid and removed`），发布的 tarball 因此没有 `bin` 字段，安装后没有 `orbloop` 命令。全仓其它 `bin` 声明已确认不带 `./` 前缀。
- **安装后找不到 tsx**: `bin/launch.js` 原先只按 `<packageRoot>/node_modules/tsx/dist/cli.mjs` 定位 tsx；npm 会把依赖提升到安装方的 `node_modules`，安装后的包内没有嵌套 `node_modules`，于是 `orbloop` 直接报 “dependencies are missing (tsx not installed)” 并退出。现在先按 Node 模块解析（`require.resolve("tsx/package.json")`）找到提升后的 tsx，解析失败才回退到嵌套路径（仓库内开发布局）。桌面 bridge 复用同一 helper，一并修好。
- **首个 npm 公开发布版本**: `orbloop` 首次发布到 npm registry（`publishConfig` 锁定 `https://registry.npmjs.org/`）；此前只能从源码或本地 link 使用。

### 行为变化 / 升级注意

- `npm i -g orbloop` 现在会真正安装 `orbloop` 命令；**1.25.5 及更早的 tarball 没有 `bin` 字段，不要使用**。
- 全局安装仍需 Node 22+；Electron 二进制不在 npm 包内（`desktop:electron` 仍需源码仓库），web 桌面模式用 `node <package>/desktop/server.mjs --open`。
- 无 API key 且 stdin 为 EOF 时，`orbloop` 打印 banner 后以退出码 1 结束（与之前一致，属预期）。

### 验证 / Verification

- `npm pack --dry-run` 不再出现 `invalid and removed` 警告；解开实际 tarball 后 `package/package.json` 为 `"bin": { "orbloop": "bin/orbloop.js" }`。
- 临时目录 `npm i orbloop-1.25.6.tgz`：`node_modules/.bin/` 下生成 `orbloop` / `orbloop.cmd` / `orbloop.ps1`；无 API key、stdin EOF 下启动打印 banner，退出码 **1**。
- 本地门禁：`npm run typecheck` 绿；`npm test` legacy 15/15 + `tests2` **600 / 600 pass / 0 skip / 0 fail**；`npm run test:desktop` **10 / 10**。`npm publish` 由维护者本地执行。

## [1.25.5] — 2026-12-26

### Merged since v1.25.4 (#19/#20/#21)

- **#19 npm publish readiness**: `package.json` publishes only the real runtime files (`src/`, `bin/`, `desktop/` minus tests, README, `.env.example`); removed the invalid `main` TS path; added `publishConfig` + `prepublishOnly`; bin keeps the **caller's cwd** and uses absolute tsx/entry paths (a globally installed `orbloop` no longer runs inside `node_modules/orbloop`); Electron-binary boundary documented in README/launcher.
- **#20 desktop cwd**: the desktop server/Electron launcher starts the engine child in the launcher's directory, not the package directory; decoy `src/repl.ts`/`src/engine.ts` in a foreign cwd cannot shadow the package entry.
- **#21 desktop selected workspace + switch**: `--workspace` / `ORBLOOP_DESKTOP_WORKSPACE` (validated: existing dir, not root/home/system) becomes the engine child **cwd**; Electron adds a native directory picker (`pickWorkspace` IPC; renderer never supplies a path) and a `切换` action that stops the old engine, starts a new session in the picked dir, and refuses while busy; `workspace_get`/`workspace_check` engine protocol (`workspace_set` removed).

### Workspace/session audit fixes (from code-audit)

- **Cross-workspace resume blocked**: sessions are scoped by `meta.workDir`. `session_list` / CLI `/sessions` / `sessions` list only sessions belonging to the current workspace; `continue` / desktop `switchSession` refuse other-workspace sessions (before rewriting meta); `resume <id>` retains its documented "open history in a NEW session" behavior. Legacy sessions without `workDir` stay visible (unscoped).
- **Selected cwd is authoritative in desktop mode**: `ORBLOOP_DESKTOP_WORKSPACE_CWD=1` (set by the bridge) makes `bootstrap()` override any `security.workspaceRoot` from user/project config with `process.cwd()`, so status, read/write gates, bash cwd, selected workspace and `meta.workDir` agree. CLI keeps `security.workspaceRoot` precedence.
- **Validation at startup / childless switch**: the shared `bin/workspace-choice.js` rules now run in `resolveEngineWorkspace` (bridge constructor, buildEngineSpawn, switch) as well as engine `workspace_check`; home, filesystem root, system dirs (including `C:\Windows` and subdirs), missing/empty paths are refused. Empty `--workspace` no longer silently falls back to the launcher cwd.
- **Switch race closed**: a `switching` lock spans validate→stop→start; `query`, `newSession`, `switchSession`, `forkSession`, `deleteSession` reject while switching (HTTP 409; renderer restores typed text and drops optimistic bubble). `workspace_check` carries a correlation `id`. A query can no longer be accepted during a switch and then silently killed.
- **Canonical same-path no-op**: case/symlink/junction aliases of the current workspace don't restart/allocate a new session; same-path with a dead child does not silently no-op.
- **Session id hardening**: `bin/session-id.js` enforces `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/` at bridge (`switchSession`/`deleteSession`), engine (`session_delete`/`clear_history`/`task_tree`/`session_files`), `initSession` pinned ids and CLI resume/continue; traversal ids (`..\..\x`) are rejected.
- **Renderer switch cleanup**: on successful workspace switch the old file viewer/diff, pending file-refresh timer and usage/context state are cleared; stale `openFile` responses are discarded via a view epoch.
- **Dead half-switch removed**: `workspace_set` / `engineSetWorkspace` deleted (it changed the gate root but not `process.cwd()`/session); callers restart the engine in the new cwd. `workspace_get` / `workspace_check` remain.

### Stability: root cause, fixes, gates (details in docs/stability-acceptance-2026-12-26.md)

- **Coverage drops were NOT worker loss**: `file-lock.test.ts` wrote temp `child.ts`/`holder.ts` outside the package's `"type":"module"` scope; tsx compiled them and their transitive imports (`file-lock.ts`, `error-report.ts`) as **CJS**, while the ESM test run produced a second source map for the same URL. c8 merged both variants and let the last raw report's source map win — filename/PID order made it random. Temp children are now `.mts` with `file://` imports (ESM-only). `scripts/check-coverage.mjs` also fails loudly if any raw c8 report for `src/` contains CJS wrapper functions (`__copyProps`/`__export`/`__toCommonJS`).
- **Restored + raised gates**: `file-lock.ts` 50/55/70 → **90/60/90** (actual 95.9/68.18/100); `error-report.ts` 40/70/45 → **95/90/95** (actual 100/96/100); original floors were 60/55/70 and 80/75/55. Never lower floors to pass a flake.
- **Child-process flake fixes**: `tests2/helpers/tsx-spawn.ts` now invokes `node + tsx loader` directly (no tsx CLI wrapper → no orphaned grandchild holding temp dirs; fallback to CLI shim only if tsx internals are missing). `tests2/helpers/test-cleanup.ts` waits for child exit and retries Windows EPERM/EBUSY cleanup; temp dirs in desktop/group/engine/wechat/file-lock tests use it. The 60s `setTimeout` leak in `wechat-entrypoint` fail-closed test is cleared (full coverage ~38s vs ~112s before). `runTsx`/launcher capture resolves on `close` (drained stdio), not `exit`; WeChat E2E timeout awaits exit; `group-workspace` no longer uses a fixed 800ms sleep; `wechat-entrypoint` uses `WECHAT_PORT=0` and parses the actual callback port (no listen/close race); config-server idle-TTL test margins widened; file-lock child waits have deadlines.
- **Acceptance standard**: `docs/stability-acceptance-2026-12-26.md` defines exit criteria, repeated runs (5× coverage, 3× desktop, targeted stress), first-attempt CI requirements, coverage floor restoration, and evidence recording; PR #21 merged before the pass; no open branches/PRs.

### 行为变化 / 升级注意

- **Desktop** now refuses startup/switch to the home directory, filesystem root, system dirs, and empty/invalid `--workspace`; a project/user `security.workspaceRoot` no longer redirects the desktop child (cwd wins). `.env` and project `.orbloop/config.yaml` are read from the selected workspace (or launcher env); a repo-root `.env` is not inherited automatically when the workspace is elsewhere.
- **Sessions are workspace-bound**: other-workspace sessions are hidden and cannot be `continue`d / switched to; `resume <id>` still opens history as a new session. Older sessions whose `meta.workDir` points at the old package root will be hidden until resumed in the current workspace (no auto-migration).
- **`workspace_set` engine command removed**; use a restart with the new cwd. `workspace_check` now echoes `id`; `--workspace` with a missing value is rejected.
- **session ids** must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` (generated ids unchanged; `.`/separators refused).
- **`continue`** now requires the session's `meta.workDir` to match current cwd. `resume` semantics unchanged.
- **`npm i -g orbloop`** requires the package to be available on the npm registry; the README now states the current source/local-link path and uses `node <package>/desktop/server.mjs --open` for npm-global web mode. Docs are included in the npm tarball (`files` adds docs/CHANGELOG/CONTRIBUTING/SECURITY/tests2 README).

### 内部实现 / Verification

- New: `bin/workspace-choice.js` (+ `.d.ts`, shared by engine paths and bare-node desktop bridge), `bin/session-id.js` (+ `.d.ts`), `src/session/workspace-scope.ts`, `tests2/helpers/test-cleanup.ts`, `docs/stability-acceptance-2026-12-26.md`.
- Updated: `desktop/bridge.mjs`, `desktop/server.mjs`, `desktop/electron-main.cjs`, `desktop/renderer/app.js`, `src/engine.ts`, `src/engine/api.ts`, `src/repl.ts`, `src/security/paths.ts`, `src/session/lifecycle.ts`, `src/cli/slash/sessions.ts`, `scripts/check-coverage.mjs`, `tests2/*` (600 tests; +2 net), `desktop/tests/desktop.test.mjs` (10 tests; +2), `README.md`, `tests2/README.md`, `desktop/README.md`, `docs/security-audit-2026-12-20.md`, `docs/desktop-mvp-plan.md`, `docs/stability-acceptance-2026-12-26.md`, `.env.example`, `package.json`/lock (`1.25.5`), `scripts/any-baseline.json` (463/61, −1).
- **指标**：`tests2` **600 / 600 pass / 0 skip / 0 fail**；desktop **10 / 10**；coverage **84.66% lines / 75.81% branches / 85.66% functions**；67 gates；`repl.ts` 68.14/74.13/88.23；`engine.ts` 81.41/48.46/76.47；`wechat/server.ts` 86.6/62.13/92.85；`audit:any` **463/61**（较 464/61 降 1 并锁定）；empty catch 1；`audit:prod` / full `npm audit` **0**；legacy 15/15；mutation 11/11；soak 120+20；typecheck/imports/dead 绿。验收记录与 CI run ID 见 acceptance 文档。

## [1.25.4] — 2026-12-25

### Security / WeChat callback hardening

- **All callbacks authenticated**: GET URL verification and POST messages both validate `msg_signature` (constant-time compare) and a timestamp within ±5 minutes (`CALLBACK_MAX_SKEW_SEC=300`). Missing/bad signatures and stale requests return **403** before decryption/query; prior POST handling decrypted and enqueued without any signature check. Replayed signed callbacks (same signature within 5 minutes) are ignored after the first processing instead of enqueueing duplicate queries.
- **Fail-closed config, no default key**: removed the hardcoded fallback AES key (`Hpdz...`). `WECHAT_TOKEN`, `WECHAT_CORP_ID`, and a valid 43-character base64 `WECHAT_ENCODING_AES_KEY` are now required; missing/invalid config fails at `createWechatServer` startup with a clear error, before listening. `wechat-bot.ts` dynamically imports the HTTP server only after bootstrap (which loads `.env`), so `.env` credentials and `WECHAT_PORT` are honored.
- **Loopback by default**: WeChat HTTP server now binds `127.0.0.1` (cloudflared connects to `127.0.0.1`); set `WECHAT_BIND_HOST=0.0.0.0` only for deliberate direct LAN callbacks. Tunnel opt-out remains `ORBLOOP_WECHAT_TUNNEL=0`.

### Bin launcher / CI / docs (rolls in #15, #17)

- **`bin/orbloop.js` spawns node + local `tsx/dist/cli.mjs` directly** (with `shell:false`, no `npx`, no `cmd.exe` quoting). This preserves the DEP0190 fix from #15 and passes all arguments verbatim (incl. spaces, quotes, `&|<>`, `%VAR%`); missing `tsx` prints a clear `npm install` error. New `bin/launch.js` + `tests2/bin-launch.test.ts` (verbatim arg spec + real `sessions` smoke, no DEP0190).
- **CI**: error-report coverage floor is now 40/70/45 (observed c8/tsx worker loss 42.1/92.72/50 on v1.25.3 tag/nightly, reruns green; standalone 100/95/100); `file-lock.ts` floor already 50/55/70. `README` audit/gate text corrected: full `npm audit` is **0** (Dependabot overrides), error-report gate is 40/70/45.
- **Docs**: README security boundary, Multi-Channel and WeChat Work Integration describe required env/fail-closed, callback signature/timestamp/replay, loopback binding, `.env` timing, tunnel opt-out and container/VM caveat. `tests2/README` test inventory/metrics updated.

### 升级 / 行为注意

- **Breaking for existing WeChat setups**: `WECHAT_ENCODING_AES_KEY` is now mandatory (previously missing key silently used a hardcoded key); set it in `.env`/environment, and `WECHAT_TOKEN` + `WECHAT_CORP_ID` too. `npm run wechat` exits if any is missing/invalid.
- **Loopback by default**: direct LAN WeChat callbacks stop working unless `WECHAT_BIND_HOST=0.0.0.0` or a local tunnel/reverse proxy is used (Cloudflare Tunnel path uses 127.0.0.1 automatically). Callbacks must now carry a fresh valid signature; old URLs/clients without `msg_signature` will get 403.
- `orbloop` bin no longer uses `npx`; run `npm install` first (local `tsx` is required). No new dependencies; no protocol/tool changes.

### 内部实现 / Verification

- `src/wechat/server.ts`: removed default AES key; `assertWechatConfig()`; `verifyWechatCallback()` (signature, timestamp skew, timing-safe compare), per-server replay cache (`CALLBACK_REPLAY_TTL_MS`, bounded 1024), POST 403/replay handling, `WECHAT_BIND_HOST`/loopback host passed to `listenFallback`. `src/wechat-bot.ts`: dynamic server import after bootstrap, 127.0.0.1 tunnel URL. `bin/orbloop.js` + `bin/launch.js`: node+local tsx direct spawn; removed cmd/npx/quoteArg path. `tests2/wechat-server.test.ts` (6: + bad/missing/stale POST + replay), `tests2/wechat-entrypoint.test.ts` (5: + `.env` boot + fail-closed missing creds), `tests2/bin-launch.test.ts` (2). `README.md`, `tests2/README.md`, `docs/security-audit-2026-12-20.md`, `CONTRIBUTING.md` docs.
- **指标**：`tests2` **596 / 596 pass / 0 skip / 0 fail**；desktop **3 / 3**；覆盖 **84.52% lines / 75.9% branches / 85% functions**；67 gates 不变；`repl.ts` 68.13/75.47/88.23；`wechat/server.ts` 86.6/62.13/92.85；`wechat/api-client.ts` 37.3/100/5.88；`audit:any` 464/61 不变；空 catch 1；`audit:prod` / full `npm audit` **0**；legacy 15/15；mutation 11/11；soak 120+20；typecheck/imports/dead 绿。
- CI：见本次发布 PR / main / tag / nightly 运行。

## [1.25.3] — 2026-12-25

### Security fix / 安全修复

- **Removed the writable inline WeChat path**: `src/repl.ts` previously auto-started `createWechatServer()` whenever `WECHAT_CORP_ID` + `WECHAT_TOKEN` were set, forwarding external messages into the CLI’s own `enqueueQuery`/writable `queryLoop`. It never invoked `lockHeadlessToolset()`; that contradicted README’s rule that external input must use a read-only toolset (or container/VM). The inline server, `enqueueQuery` bridge, blackboard `wechat` port and `cloudflared` spawn are gone from the CLI.
- **One read-only WeChat entry**: **`npm run wechat`** runs `src/wechat-bot.ts`; it calls `createWechatSharedRuntime()` (one-way `lockHeadlessToolset([...WECHAT_ALLOWED_TOOLS])` **before** importing/bootstrap) and forwards callbacks through `runtime.query`. Write/bash tools are unavailable in schema and `ToolExecutor`. The optional Cloudflare tunnel moved to this entry; set `ORBLOOP_WECHAT_TUNNEL=0` to disable auto tunnel. `WECHAT_PORT` is read after bootstrap so `.env` values are honored.
- **CLI/desktop no longer auto-start WeChat**: if `WECHAT_CORP_ID`/`WECHAT_TOKEN` are present, `orbloop` only prints: `WeChat credentials detected but not started: run \`npm run wechat\`` — no WeChat listener is opened on the CLI process. The desktop already skipped the inline path; WeChat remains a separate process.
- **Docs now describe the real secure path**: README security boundary, Multi-Channel, and WeChat Work Integration sections document the dedicated read-only entry, npm script, no-auto-start behavior, tunnel opt-out and container/VM caveat. `tests2/smoke-multi.ts` no longer sets WECHAT_* to exercise the removed inline port fallback.
- **Regression tests**: `tests2/wechat-entrypoint.test.ts` (4: no inline server in `repl.ts`; `npm run wechat` → `wechat-bot.ts` → shared runtime lock ordering; README claims; real bot boot → `/health` with tunnel disabled) and `tests2/wechat-server.test.ts` (4: health/404/bad signature; encrypted URL verification; encrypted text callback → untrusted input → injected query → encrypted passive reply; enter_agent event does not enqueue). WeChat HTTP handler coverage is now real; its branch gate is adjusted from the old import-only artifact (90%) to 80/40/80 with the remaining file-send/markdown/error paths documented.

### Breaking change / 升级注意

- **Setting `WECHAT_CORP_ID` + `WECHAT_TOKEN` no longer starts WeChat from `orbloop`**. Run **`npm run wechat`** (or `npx tsx src/wechat-bot.ts`) as a separate process. Messages arriving via that entry are read-only and cannot call bash/write/edit/rm; use a container/VM for stronger isolation.
- The old inline auto-tunnel is preserved only in `npm run wechat` (`cloudflared` best-effort; `ORBLOOP_WECHAT_TUNNEL=0` disables). If `cloudflared` is absent, expose `/wechat` via your own tunnel/reverse proxy.
- No engine event/protocol changes, no new tools; dependencies unchanged except the new `wechat` script.

### 内部实现 / Verification

- `src/repl.ts`: removed `createWechatServer` import, inline server + tunnel block, `bbPorts`; now only emits the configured-credentials notice. `src/wechat-bot.ts`: dedicated entry, tunnel + `ORBLOOP_WECHAT_TUNNEL=0`, signal shutdown, `WECHAT_PORT` after bootstrap. `src/wechat/server.ts`: `PORT = port ?? ...` so port 0 works in tests. `package.json`: `"wechat": "tsx src/wechat-bot.ts"`; `knip.json` removes redundant `wechat-bot.ts` entry (npm script discovers it); `scripts/check-coverage.mjs` server gate 80/40/80.
- **指标**：`tests2` **591 / 591 pass / 0 skip / 0 fail**；desktop **3 / 3**；覆盖 **84.5% lines / 75.81% branches / 84.85% functions**；67 gates；`repl.ts` 67.4/75.47/87.25；`engine.ts` 81.16/47.51/76.47；`wechat/server.ts` 85.81/45.71/90.9；`wechat/api-client.ts` 37.3/100/5.88；`audit:any` 464/61 unchanged；empty catch 1；`audit:prod` 0；legacy 15/15；mutation 11/11；soak 120+20；typecheck/imports/dead 绿。

## [1.25.2] — 2026-12-24

### Highlights

- **Fork is actually reachable**: sidebar **“分叉”** button calls `/api/session/fork` (engine `session_fork` already existed), copies the current conversation history into a new session id, keeps the original untouched, and switches to the fork (`continue` + pinned id) so the copied history is immediately visible. Disabled while busy; errors are shown and the session list refreshes; the intermediate fork row is not rendered as deletable before the switch completes.
- **Delete is actually implemented end-to-end**: session rows now have a **“删除”** action (disabled for the active session, while busy, or in a modal), a confirmation modal states irreversibility and scope, and `/api/session/delete` → `EngineBridge.deleteSession()` → engine `session_delete` removes **`sessions/<id>/`** (transcript, session-state, meta, checkpoints, sidechains). **No undo.** Workspace files, Git history and global memory are not touched. Deletion is refused for the active session (UI + engine guard) and for sessions still held by another live instance (bridge checks `instances_list` before sending; 409), and while a query is running.
- **Docs/implementation alignment**: README storage bullet now describes the actual delete behavior and guards; root Desktop section and [desktop/README.md](desktop/README.md) document fork/delete; `docs/desktop-mvp-plan.md` records the wiring gap; route audit confirms every `/api/*` route has a renderer caller. No engine protocol changes (the engine already had `session_fork` / `session_delete`); no new product features.

### 升级 / 行为注意

- **删除会话不可恢复**（尤其别在公开演示/共享数据目录里误点）：它删除的是整个会话目录，不只是 UI 行；确认弹窗会显示会话 id。当前活动会话不能删除，需先切换/新建；被其它 CLI/桌面实例持有的会话也会拒绝（先关闭对方实例）。`clear_history` 的 `.bak` 归档语义不变。
- Fork 复制当前会话历史到新 id 并自动切换；原会话保留。Fork 不复制正在运行的查询（按钮在 busy 时禁用）。
- 无新增依赖/协议/数据格式；现有 v1.25.1 安全依赖与 lockfile 配置不变。

### 内部实现 / Verification

- `desktop/bridge.mjs`: `deleteSession(id)` with active/busy guards + `instances_list` live-owner refusal + `session_delete` request + session-list refresh. `desktop/server.mjs`: `/api/session/delete` route + 409 mapping. `desktop/renderer/{index.html,styles.css,app.js}`: `fork-session` button, `forkSession()` (auto-switch), per-row delete action, `askDeleteSession()`/`renderDeleteModal()`, Esc handling, pendingDelete state, sidebar disabled-state refresh. `desktop/tests/desktop.test.mjs`: third test covers fork → history preserved → switch to fork → active-delete refusal → live-owner refusal → delete original → active-fork refusal.
- **指标**：`tests2` **574 / 574 pass / 0 skip / 0 fail**；desktop **3 / 3**；覆盖 **83.73% lines / 76.14% branches / 84.19% functions**；67 gates 不变；`audit:any` 464/61 不变；空 catch 1；`audit:prod` 0；legacy 15/15；mutation 11/11；soak 120+20；typecheck/imports/dead 绿。
- Hidden Electron smoke: send message → fork (2 sessions) → auto-switch to fork → delete original via modal → original session dir gone, fork retained, 1 row, 0 console errors (manual; Electron GUI not in CI).

## [1.25.1] — 2026-12-24

### Highlights

- **Runtime dependency security**: `figlet` 1.11.0 → 1.13.2, `js-yaml` 4.1.1 → 4.3.3, `tsx` 4.19.x → 4.23.16 (esbuild 0.27.7 → 0.28.2). `npm audit --omit=dev --audit-level=high` is now **0 findings** (before: 2 High — `figlet` whitespaceBreak DoS and `js-yaml` merge-key/!!omap quadratic CPU — plus 1 Low esbuild via tsx). Added `npm run audit:prod` and run it in Windows/Linux CI and nightly.
- **Audit residual (dev-only, documented)**: full `npm audit` still reports **4 moderate** via `c8 → test-exclude → glob/minimatch`; `npm audit fix --force` would downgrade `c8` 12 → 10.1.3, so it was deliberately not applied. Production dependencies are clean; `audit:prod` is the blocking gate. `tsx` was updated explicitly to clear the esbuild Low.
- **Lockfile portability**: all **170** `resolved` tarball URLs in `package-lock.json` (previous 131 Tencent + 39 npmmirror) normalized to `https://registry.npmjs.org/`; verified with a clean temp `npm ci --ignore-scripts --registry=https://registry.npmjs.org/` (102 packages, 0 errors). No version changes beyond the three upgraded root deps.
- **Public repository hygiene**: `.gitignore` now covers `.env.*` (with `!.env.example`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.npmrc`; added [CONTRIBUTING.md](CONTRIBUTING.md), bug/feature Issue Forms, PR template, Dependabot (weekly grouped npm + GitHub Actions), expanded `SECURITY.md` scope/reporting/safe-harbor, and README **Privacy & data flow** / Contributing & Security / source-first status.
- **CI hardening**: `actions/checkout` uses `persist-credentials: false`; Windows/Linux jobs and nightly run `audit:prod`; nightly also sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1` (GUI not needed). Dependabot config targets npm + GitHub Actions. Branch protection/rulesets, secret scanning/push protection, private vulnerability reporting, Dependabot alerts and SHA-pinning Actions still need maintainer action in GitHub settings (repo remains private in this patch).
- **No product change**: no new tools/channels/providers, no desktop protocol/behavior change; the existing desktop MVP, freeze and documented limitations are unchanged.

### 升级 / 升级注意

- Run `npm install`/`npm ci` to pick up the dependency fixes; `npm run audit:prod` should report 0. The dev-only c8/glob/minimatch moderate advisory remains until upstream fixes or a deliberate c8 downgrade; do not use `npm audit fix --force` blindly.
- Lockfile URLs now use the official npm registry; users behind a mirror can still set their own `registry` in npm config. `npm run desktop:web` still needs no Electron binary; set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` when installing only CLI/tests.
- `.env.example` remains tracked; all other `.env.*` patterns are ignored. Never force-add `.env`, session data, `.claude/` or `.trae/`.
- Before making the repository public, complete the GitHub-side settings checklist (vulnerability alerts, secret scanning + push protection, private vulnerability reporting, branch ruleset, restrict/pin Actions, fork-PR approval) — these are not changed by this commit.

### 内部实现 / Verification

- Dependency/lock changes: `package.json` (`figlet ^1.13.2`, `js-yaml ^4.3.3`, `tsx ^4.23.16`, `audit:prod`), `package-lock.json` (170 `registry.npmjs.org` resolved URLs), `.gitignore`, `.github/workflows/{test,soak}.yml`, `.github/dependabot.yml`, `.github/ISSUE_TEMPLATE/{bug,feature,config}.yml`, `.github/PULL_REQUEST_TEMPLATE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `README.md`, `tests2/README.md`.
- **指标**：`tests2` **574 / 574 pass / 0 skip / 0 fail**；desktop **2 / 2**；总覆盖 **83.73% lines / 76.15% branches / 84.19% functions**；**67 gates**；`audit:any` baseline **464 / 61 files** 未变；空 catch 1；`audit:prod` **0**（full audit：4 moderate dev-only）；legacy 15/15；mutation 11/11；soak 120+20；typecheck/imports/dead 绿。
- Repo history re-check: no real secrets or `.env` ever tracked; author email is GitHub noreply; tracked `.env.example` and `.orbloop/config.yaml` contain only env placeholders/no keys; test fixtures contain deliberately fake keys (possible secret-scanner false positives).

## [1.25.0] — 2026-12-23

### Highlights

- **First-party desktop MVP (`desktop/`)** — local HTTP/SSE server + `EngineBridge` + plain-DOM renderer + Electron shell, all driving the existing `src/engine.ts` child (no second agent loop, no `repl.ts` in the renderer):
  - Chat stream with text deltas, tool start/stop/result cards, cancel, history replay and switching/new sessions; session switches use `continue <id>` with a pinned `ORBLOOP_SESSION_ID` so the same id + transcript are reused (bare `resume` deliberately loads history into a fresh id). One active session; switch is refused while a query runs.
  - Readable permission dialog: title, risk, target, caution reason, details, bounded/redacted preview, countdown, Deny (default/Esc) + Allow once; session/all scopes hidden for `explicitOnly`; ask_user questions/options modal; timeouts close the dialog and **deny**.
  - Review: changed files list + session baseline unified diff (write/edit/rm pre-images, works in non-git folders), falling back to git diff then bounded file preview (text/images/binary/missing). No restore/undo; baseline is in-memory and lost on engine restart.
  - Status bar (model, tokens, context bar, daily cost/limit, permission mode, busy/queued), Electron tray + hide-to-tray, OS notifications for completion/error/permission/ask while unfocused, browser notifications in web mode when hidden; never auto-approves.
  - Local-only security: `127.0.0.1`, random per-launch token for page/API/SSE, CSP, text-only DOM rendering, Electron `contextIsolation`/no `nodeIntegration`, navigation/window-open denied; permission display redacts secrets and bounds length.
- **Engine protocol additions (additive)**:
  - `permission_request` now includes `summary` (`{tool,title,risk,summary,target,details,preview,caution,explicitOnly,truncated,redacted}`), `caution`, `explicitOnly`, `expiresAt`; emits `permission_resolved` and `permission_timeout`; the permission delegate now receives `(tool,args,caution,explicitOnly)`. `src/security/permission-summary.ts` builds safe readable summaries (redaction + caps; never throws). `ORBLOOP_PERMISSION_TIMEOUT_MS` (200ms–10min) overrides the 120s test/backstop timeout; timed-out requests still deny.
  - New `{cmd:"status"}` → `status` event: `sessionId`, model provider/name, persistent usage + cost, cost limits, context occupancy, permission mode, workspace, busy/queued/state. UI also keeps using live `usage`/`context`/`state` events.
  - New `{cmd:"file_diff",path}` → `file_diff` event backed by `src/session/file-diff.ts`: bounded, session-scoped, memory-only pre-image baselines captured for direct `write`/`edit`/`rm` in `tool-batch` (first capture wins). Non-git write/edit/rm changes now get a unified diff; binary/oversized/unreadable baselines return `ok:false` explicitly. Caps: 256 KiB/file, 256 files/session, 8 MiB total, 200 KiB diff.
- **Freeze note**: v1.25.0 is the only feature window; no new tools/channels/providers/config editors/workflow/KB/group editors, settings platform, mobile/cloud/multi-user, auto-update/signing, remote access or file restore. Continue with bug/security/docs/test fixes and the existing desktop surface only unless a new explicit decision reopens features.

### Upgrade / 升级注意

- Desktop is an opt-in local app; running `npm install` now also fetches Electron (devDependency). `npm run desktop` (web mode) does not need the Electron binary; CI sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and only runs the Node-side bridge/server tests (`npm run test:desktop`).
- Permission display is now summarized/redacted; raw args remain in the engine event for protocol compatibility, but the MVP renderer never shows raw args instead of the summary. `explicitOnly` (caution-confirm) cannot be session/all allowed in the dialog; the central engine permission/JIT gates are unchanged.
- `ORBLOOP_PERMISSION_TIMEOUT_MS` only affects the desktop engine child's permission backstop. Unanswered requests deny; they never auto-approve.
- Non-git diffs are only available for direct write/edit/rm actions and only while the engine process lives; bash edits in non-git folders still fall back to preview/git. No file restore/undo.
- Background notifications require the desktop app (or browser page in web mode) to stay alive. If the app is fully quit, runs stop; use the CLI/daemon for detached jobs.

### 内部实现 / Verification

- New backend: `src/security/permission-summary.ts`, `src/session/file-diff.ts`; `src/runtime/state.ts` + `src/security/permission-ask.ts` + `src/repl.ts` pass `caution`/`explicitOnly` through; `src/runtime/tool-batch.ts` captures pre-images before allowed write/edit/rm; `src/engine.ts` adds summary/timeout/resolved events, `status` and `file_diff`.
- New desktop: `desktop/bridge.mjs` (spawn/continue/stop, event buffer, request helpers, pending permissions/asks, session/files/status/file ops), `desktop/server.mjs` (tokenized page/API/SSE, 127.0.0.1), `desktop/renderer/{index.html,styles.css,app.js}`, `desktop/electron-main.cjs`, `desktop/preload.cjs`, `desktop/launch-electron.mjs`, `desktop/assets/icon.png`, `desktop/tests/desktop.test.mjs`, `desktop/README.md`.
- Tests: `tests2/permission-summary.test.ts` (4), `tests2/desktop-protocol.test.ts` (2, incl. timeout deny + file_diff + deny/allow), `tests2/file-diff.test.ts` (21), `permission-ask` delegate propagation (+1), `desktop/tests/desktop.test.mjs` (2: auth/snapshot/chat/status/preview/session new-switch; permission/file_diff). Electron hidden-window smoke verified renderer connect → permission modal → allow-once write → streaming final text → file list → baseline diff with 0 console errors (not CI; Electron GUI not run in CI).
- **指标**：`tests2` **574 / 574 pass / 0 skip / 0 fail**；总覆盖 **83.72% lines / 76.13% branches / 84.19% functions**；**67 gates**；`audit:any` baseline **464 / 61 files**（新增代码 0 新增 any，未改基线）；`error-report.ts` 86.31/94.64/60；`permission-summary.ts` 93.04/80/87.5；`file-diff.ts` 95.31/88.34/95.65；`engine.ts` 81.16/47.51/76.47；`repl.ts` 66.61/75.4/87.25；空 catch 1；mutation 11/11；legacy 15/15；soak 120+20；desktop tests 2/2；typecheck/audit:imports/audit:catches/dead:check 绿。
- **CI / Release**：main `tests` [51353490064](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353490064)（Windows+Linux，含 `test:desktop`）、tag `v1.25.0` `tests` [51353541642](https://github.com/zhi-zhi-z/orbloop/actions/runs/51353541642)、nightly `soak` [51354450692](https://github.com/zhi-zhi-z/orbloop/actions/runs/51354450692)（500+50 soak、coverage、mutation）均 **success**；发布 [v1.25.0](https://github.com/zhi-zhi-z/orbloop/releases/tag/v1.25.0)。

## [1.24.3] — 2026-12-23

### Highlights

- **WeChat 走单向只读 latch**：`createWechatSharedRuntime()` 不再只调用可被清除的 `setHeadlessToolAllowlist()`，而是用新增 `lockHeadlessToolset()` 安装 **one-way read-only base**；bootstrap 失败/畸形仍清 runtime 收窄，但 base 保持锁定（`isReadOnlyToolsetLocked()` 为 true，bash/write 仍被拒）。测试覆盖失败路径、`set`/`clear` 不能放宽、自定义 allowlist 只能收窄。
- **权限策略真正只有一份**：`wechat/headless-policy.ts` 改为纯兼容 facade（`WECHAT_ALLOWED_TOOLS` 与 `READ_ONLY_TOOL_FQNS` **同一对象**，无本地 `new Set`；`wechatToolAllowed` 直接查 canonical set，`wechatWritesAllowed` 由 canonical set 推导）。新增 identity + 静态防漂移测试；`wechat/shared-runtime.ts` 与 `security/headless-policy.ts` 共用同一 base。
- **reportError 去重，stderr 不再每轮刷屏**：相同 `(scope, code, message, context)` 合并到一条 `recentErrorReports` 记录并累计 `occurrences/lastAt`；stderr 行默认 **5 分钟**窗口内只打一次（`ORBLOOP_ERROR_DEDUPE_MS` 可调，`0` 关闭）；超过 200 条不同记录按最旧淘汰。`session.resume` 在非 git 目录的 `git diff` 现在识别为预期（Linux 128 / Windows 129 两种退出码），并用 `stdio: pipe` 捕获 usage 文本不再污染终端；其它 git 错误仍上报。
- **explicit-any 基线（不引入 ESLint）**：新增零依赖 AST 审计 `npm run audit:any`（TS `AnyKeyword` 等价于 `@typescript-eslint/no-explicit-any`）。当前 **464 occurrences / 61 files** 写入 `scripts/any-baseline.json`，作为 warn-equivalent 债务；**任何文件或总数新增即失败**，减少时提示下调基线。CI Windows + Linux 都加步骤。
- **桌面 MVP 判断**：建议 v1.24.3 全量验证/CI 绿后冻结**产品新功能**（bug/security/桌面协议例外），按 [docs/desktop-mvp-plan.md](docs/desktop-mvp-plan.md) 做最小可用桌面；六个能力的现状、缺口、后台任务和验收标准见该文档。

### 判断（为何不加 ESLint）

- 仓库此前没有 linter，也没有 ESLint/parser 依赖；为一条规则引入整套 ESLint 会新增大量 devDependencies、flat config 与约 464 条 warning 输出，且 `--max-warnings` 只能做全局基线，无法按文件阻止回归。
- 仓库已有 `audit:catches` / `audit:imports` / `dead:check` 的零依赖 AST/knip 审计风格；`audit:any` 与之一致：**已有债务可见（warn-equivalent），新增债务阻塞**，按文件 + 总量双重 ratchet。未来若要上真正的 ESLint，可把本脚本当迁移期基线。

### 升级注意 / Behavior changes

- 嵌入 WeChat runtime 后，**整个进程**的只读 base 一直保留（fail-closed）；释放只读需用未设置 WeChat/`ORBLOOP_READ_ONLY` 的新进程。自定义 `opts.allowlist` 只能收窄 canonical WeChat 集，不能加入写工具。
- `reportError` 相同错误在窗口内只打第一行，后续次数体现在 `recentErrorReports` 的 `occurrences`；`ORBLOOP_QUIET_ERRORS=1` 仍只静默 stderr、保留内存记录。
- `git diff` 在非 git 目录不再产生 `session.resume` 错误；仓库外 plain folder 的恢复日志干净。
- `build`/`test` 的 CI 多一步 `npm run audit:any`；新增显式 `any` 需具体类型或显式更新基线并说明理由。

### 内部实现 / Verification

- 新增 `tests2/headless-policy.test.ts`（runtime narrowing、custom base + late env、`set/clear/enable` 不放宽、env preload 子进程）；新增 `tests2/helpers/read-only-env-preload-probe.ts`；扩展 `wechat-shared-runtime.test.ts`、`read-only-toolset.test.ts`、`error-report.test.ts`。
- `error-report.ts` 重写为 coalescing store（`byKey`/`reportKeys`/`lastPrintedAt`，`MAX_RECENT=200`）；新增 primitive/unserializable context/broken stderr/invalid dedupe env/eviction 分支测试。c8 多 tsx 子进程合并在完整跑中会丢部分测试辅助函数覆盖（standalone 100/95/100；完整 86.31/94.64/60），`error-report` gate 调整到 80/75/55 并注明原因；核心路径 standalone 全绿。
- **指标**：`tests2` **546 / 546 pass / 0 skip**；总覆盖 **83.20% lines / 75.61% branches / 83.88% functions**；65 gates；`audit:any` baseline **464 / 61 files**；`error-report.ts` 86.31/94.64/60、`headless-policy.ts` 100/100/100；`repl.ts` 1929 行；空 catch 1；mutation 11/11；legacy 15/15；soak 120+20。

## [1.24.2] — 2026-12-23

### Highlights

- **MCP 8KB 边界补齐**：`formatMcpResultForTool` 现在按**最终格式化输出**（`[UNTRUSTED ...]` 头、注入告警、分页 footer 全部计入）是否超过 8KB 来决定是否进入分页；此前 7.95KB body + wrapper 可能总长 > 8KB，却因 body ≤ 8KB 直接返回，随后被 `sanitizeToolOutput` 的 8KB 通用上限头尾截断而没有分页入口（仍有静默丢失边缘）。现在超限即进入 `orbloop:mcp_read_result` 分页。
- 回归测试：7950 字符 MCP body + JSON/wrapper 超 8KB 时必须分页且最终输出 ≤ 8000；9000 字符无损取回仍通过。

### Verification

- `tests2` 539/539；总覆盖 **83.18% lines / 75.49% branches / 84.03% functions**；65 gates；mutation 11/11；legacy 15/15。

## [1.24.1] — 2026-12-23

### Highlights（用户可见）

- **只读硬开关不可逆**：`ORBLOOP_READ_ONLY=1` 现在是**单向 base latch**；`setHeadlessToolAllowlist()` 只能在其上继续收窄，`clearHeadlessToolAllowlist()` 不会再把它清回“全部放行”。WeChat bootstrap 失败后也不会重新打开写工具；env 在模块加载后才出现（`.env` 在 bootstrap 内加载）也能在第一次工具检查时生效。
- **MCP 结果不再被 4KB 截断**：`sanitizeExternal` 只负责**全量**注入检测与 UNTRUSTED 包裹，长度预算交给调用层；MCP 结果上限对齐普通工具的 **8KB**，超长结果通过新增 `orbloop:mcp_read_result` 工具按 `result_id + offset` 分页取回，不再静默丢 5KB。注入出现在 4KB 之后也会被发现（检测扫描完整结果）。
- **`mv` / `rename` 不再留下幽灵文件**：`mv`、`Move-Item`、`ren`、`Rename-Item` 以及可能删除文件的 git 写操作现在一律做 before/after 快照；移动出工作区/工作区内重命名都会产生 source `delete` 事件并持久化为 `FILE_WRITTEN`，`file_written` 事件的 `op` 类型补上 `"delete"`。
- **`daily-usd.json` 损坏可自愈且日预算 fail closed**：坏文件先隔离到 `.corrupt-<时间>-<随机>` 保留证据；优先从 `.bak` 恢复，否则用本地 seed。**配置了 `maxDailyUsd` 时恢复值至少为 cap，当天剩余调用按“已到上限”阻断**（不会静默归零把预算放大 N 倍）；没有配置上限时用本地累计恢复并继续。每次写入带 fsync + `.bak` 镜像；传输失败的本地差额通过下次 `seedUsd` 对账补回。

### 升级注意 / Behavior changes

- `sanitizeExternal(content, source, mode, { maxChars })` 默认**不再截断**；需要 prompt 级预算的调用方显式传 `maxChars`（peer inbox、MCP 描述仍为 4000）。webfetch / 外部文件等工具输出改由统一的 8KB `sanitizeToolOutput` 截断，和普通工具一致。
- 只读模式下 `clearHeadlessToolAllowlist()` 现在只清 per-runtime 收窄，不解除环境锁；需要解除只读的进程应重新以未设置 `ORBLOOP_READ_ONLY` 的环境启动。
- 配置了 daily cap 且遇到损坏存储时会**保守封锁当天剩余调用**；确认要重置时显式清理当日 `daily-usd.json`（坏文件已隔离保留）或等到下一天 rollover。`readDailyCost()` 仍是严格诊断读（坏文件会抛 `DailyCostCorruptionError`）；预算路径用 `readDailyCostRecovering()` / `addDailyCost()`。
- `mv` / `rename` / `git checkout` 等可能删除文件的操作从 `none`/`post-only` 改为 `before-after` 树快照：换来删除事件完整性，代价是这类命令多一次有界树扫描（仍受 `TREE_MAX_FILES` / `TREE_MAX_DEPTH` 限制）。

### 内部实现 / Verification

- **read-only 不变量**：`src/security/headless-policy.ts` 拆 `readOnlyLocked` base 与 per-runtime `allowlist`，effective = base ∩ narrowing；env 惰性单向后锁；测试覆盖 `set`/`clear` 不能放宽、WeChat bootstrap 失败不清锁、`.env` 晚加载探针（子进程）。
- **MCP 分页**：新增 `src/mcp/output.ts`（`McpResultStore` 32 条 / 2M chars / 30min TTL、8KB 输出预算、纯函数分页渲染、代理工具 `orbloop:mcp_read_result`）；`mcp/policy.ts` 只保留描述/短结果格式化；`repl.ts` 注册 companion reader。
- **mv 删除链**：`command-actions.ts` 增 `MOVE_VERBS`、`ren/rename/rename-item` 写意图、git 可删除子命令 `mayDelete` → before-after；`file-index.ts` 补 rename 输出动词；`tool-batch.ts` 依赖 `commandSnapshotMode`，不新增重复逻辑；`EngineEvent` 的 `file_written.op` 增 `"delete"`。新增 command-actions、snapshot-dir-tree、tool-batch 集成测试（含移出工作区、目录/重命名、FILE_WRITTEN 持久化）。
- **daily cost**：`readStored` 区分 IO error 与 JSON/shape corruption；`loadLocked` 隔离 + `.bak`/seed + cap fail-closed；`writeStored` fsync（Windows EPERM/EINVAL 降级 best-effort）+ `.bak`；`repl.ts` 两处 sync 与 add 传 cap/seed；新增 cap/backup/旧日 backup/坏 backup/IO error/zero delta/并发测试。
- **指标**：`tests2` **539 / 539 pass / 0 skip**；总覆盖 **83.17% lines / 75.46% branches / 84.03% functions**；**65** gates（新增 `mcp/output.ts` 85/70/85）；`repl.ts` 1929 行（65.62/76.61/87.25）；空 catch 仍 **1**；src `: any` 315（v1.24.0 314）；mutation 11/11；legacy 15/15；soak 120+20；CI main/tag/nightly。

## [1.24.0] — 2026-12-23

### Highlights（用户可见）

- **安全边界写在 README 最顶部**：这是可信本地工具，**不是沙箱**；`permissionMode=bypass` 等于把本机交给模型/工具链。无人值守或接收外部输入时，明确两条硬路径：
  1. **容器 / VM**：把 OrbLoop、shell、工作区放进一次性容器/VM（不挂 Docker socket/凭据/完整 home，限制网络），OS 边界由容器/VM 提供；
  2. **只读工具集**：新增 `ORBLOOP_READ_ONLY=1` —— 模型 schema + `ToolExecutor` 双重 allowlist，只允许 read/ls/search/grep/find/view/time/memory/load_skill/webfetch/websearch；bash/write/edit/rm/mkdir/delegate 等不可见也不可执行，`bypass` 也不能放行。
- **非生产推荐 / Experimental 清单**：README 明示 WeChat 全链路、第三方 MCP server、Skills 适配器、Recipes 自动学习适合容器 + 只读模式、仅接可信来源；并给这些模块加了**低基线覆盖率门禁**（总门禁 **49 → 64**），同时新增 MCP stdio 真实子进程接线测试（`mcp/client.ts` 27.77% → **93.43%** lines）。
- **诚实的默认值**：README 不再写 "No hard step limit"；实际默认 **40 steps / 15 分钟 / 300k tokens / 180s LLM timeout**，对应 `ORBLOOP_MAX_STEPS` / `ORBLOOP_TURN_TIMEOUT_MS` / `ORBLOOP_TURN_MAX_TOKENS` / `ORBLOOP_LLM_TIMEOUT_MS`，设为 `0` 即关闭该项。
- **仓库与工具配置对齐**：`package.json` repository 改为 `zhi-zhi-z/orbloop`；Windows ACL 测试与生产实现都用绝对路径 `%SystemRoot%\System32\whoami.exe` / `icacls.exe`，不依赖 PATH。
- **更可读的文档**：README 顶部加入安全边界、硬路径与实验清单；本 CHANGELOG 增加阅读说明；详细 lint/覆盖率分解从 README 移到 [tests2/README.md](tests2/README.md) 与 [docs/security-audit-2026-12-20.md](docs/security-audit-2026-12-20.md)。

### 内部实现 / Verification（折叠）

- **repl.ts 继续拆分**（2217 → **1906 行**，本轮 -311；累计 2931 → 1906）：
  - `src/tui/render.ts` — 颜色、agent badge/panel、tool IN/OUT box、todos、status bar（纯渲染）；
  - `src/tools/output.ts` — `sanitizeToolOutput` 截断/二进制嗅探；
  - `src/security/permission-ask.ts` — 权限询问/缓存/模式/desktop delegate/JIT 授权/TTY prompt（state + JIT map 注入）；
  - `src/runtime/tool-handlers.ts` — `load_skill` / `ask` / `group_report`（state + askBudget + emit 注入）；
  - `src/session/control.ts` — `setInstanceName` / `writeCurrentMetrics` / `sessionGcTick` / `finalizeQuery`（telemetry + 回调注入）。
- **空 catch：65 → 1**（repl 53 → 0）：全仓非 `error-report.ts` 自保 catch 全部改为 `reportError(scope, err)`；`check-empty-catches.mjs` baseline 66 → **1**（唯一保留：`reportError` 写 stderr 自保，避免报告自身抛错递归）。
- **`any` 注解收敛**：src `: any` **362 → 314**（低于本轮前的 323 基线口径）；优先文件：`runtime/prompt.ts` **33 → 3**、`runtime/tool-batch.ts` **29 → 3**、`repl.ts` 73 → 68（其余随渲染/权限/处理器抬出，并新增显式 deps 类型）。`as any` 131 → 130。新增/抽取模块用注入类型替代隐式 any。
- **覆盖率**：`tests2` **531 / 531 pass / 0 skip**；总覆盖 **83.01% lines / 75.32% branches / 83.75% functions**；**64** module gates（repl ratchet 60/65/70，实际 66.15/77.05/87.25；engine.ts 70/35/60；新模块 gates；wechat/mcp/skills/recipes 低基线 gates）。`mcp/client.ts` 新增真实 stdio 子进程测试；`permission-ask.test.ts`、`read-only-toolset.test.ts` 覆盖新路径。
- **验证**：typecheck / dead:check / audit:imports / audit:catches（1）clean；`tests/` 15/15；soak 120+20；mutation 11/11（permission-mode mutation 重定向到 `security/permission-ask.ts`）；CI Windows（coverage）+ Linux 双 job 绿。

## [1.23.0] — 2026-12-22

### Security/accounting/coverage fixes from review (6 findings)

1. **MCP output + peer inbox prompt-injection boundary**:
   - MCP tool results now go through `formatMcpToolOutput` → `sanitizeExternal(..., "mcp:<server>")`; MCP **tool descriptions** (also server-controlled, enter the model's tool schema) through `sanitizeMcpDescription`; thrown MCP errors through the same boundary. Replaces raw `JSON.stringify(r)` in the MCP registration wrapper.
   - Peer inbox in `runtime/prompt.ts` is wrapped once as `[UNTRUSTED (peer inbox)]…[/UNTRUSTED]` before entering the dynamic context; injection fingerprints raise the normal warning/strip behavior. Peer messages still emit raw text to the desktop UI.
   - Tests: `mcp-output-sanitize.test.ts` (clean/injection/undefined/circular + static repl guard) and prompt-budget inbox-injection case; existing budget test still passes (newest task survives).
2. **`repl.ts` coverage ratchet**: the debt-heavy file (53 optional catches) is now gated instead of excluded — `src/repl.ts`: lines floor **60**, branches 65, functions 70; actual 66.30/74.32/86.23. Raise floors only upward. `coverage-gates.test.ts` updated; header comment no longer says "trend only".
3. **Global daily USD bucket**: new `runtime/daily-cost.ts` (`readDailyCost` / `addDailyCost`, `dataPath("cost","daily-usd.json")`). Read-modify-write under `withFileLock` + atomic temp/rename; `queryLoop` syncs before every limit check and adds spend after each LLM step, so `maxDailyUsd` is one shared budget across sessions/engines, not N×25. Session meta `dayUsd` remains as a dashboard mirror (legacy value overwritten on first sync); lock/read failure falls back to the stricter in-memory total. Corrupt file → caller falls back (no silent reset to zero). Tests: rollover, corruption, 4 concurrent worker processes × 3 adds (no lost update), and a queryLoop test proving another session's global spend stops the turn before any LLM call. **Upgrade note**: today's pre-existing per-session `dayUsd` is not migrated into the new global file.
4. **`engine.ts` subprocess coverage**: `isolatedProcessEnv` now pins relative `NODE_V8_COVERAGE` absolute (child temp cwd was writing coverage into a temp dir that got deleted); engine E2Es exit cleanly (`exit` command) so V8 flushes coverage; new `engine-protocol-e2e.test.ts` drives the JSONL protocol (config/session/workspace/file preview/files/memory/completions/groups/kb/skills/instances/permissions/workflows/query/checkpoint/rewind/fork/translate/git/set_instance_name/archive/config_set/session_delete/clear_history/error cases + clean exit) with a fake provider module. `engine.ts` now reports **77.88% lines / 42.17% branches / 70.58% functions**; gate 70/35/60. `group-workspace.test.ts` exits engine gracefully.
5. **Delete/chmod/mkdir write-intent + deletion diffs**: removed `mkdir/chmod/chown/rmdir/rm/rimraf/unlink/del/erase/rd/remove-item/ri` from `READ_ONLY_VERBS`; added delete/chmod/chown/xcopy verbs to `WRITE_VERBS`; any delete command (`rm x`, PowerShell deletes, `find -delete` / `find -exec rm …`) sets `deletes=true` → write intent + **before-after** snapshot. `diffDirTree` now emits `{op:"delete"}` for removed files; `FileOp`/tool-batch/file-index support `delete`; bash diffs and direct `orbloop:rm` emit `file_written`/`FILE_WRITTEN` with `op:"delete"`; transcript `FILE_WRITTEN`/`:rm` replay handles tombstones (current file list still drops missing files by design). Tests: write-intent/snapshot updates, diffDirTree delete, tool-batch bash-rm + direct-rm events. `chmod`/`mkdir` are write-intent but remain post-only (mode bits aren't part of the tree snapshot).
6. **Docs drift**: README CI section now describes Windows **and Linux** jobs + PR coverage gates; per-module coverage refreshed from `coverage-summary.json` (e.g. `openai-provider.ts` 91.05%, `coordination/file-lock.ts` 84.44%, `runtime/tool-batch.ts` 97.31% etc.); `docs/repl-refactor-plan.md` updated beyond v1.5.0 with v1.20–v1.23 modules, current line/coverage baseline, and the new module-level state/singletons table (`EngineApiContext` in engine/api.ts, `cachedUserSid` in private-files, repl-owned controller/runtimeState, engine.ts subprocess state, file-index maps).

### Verification

- `tests2`: **522 / 522 pass / 0 skip**; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: **82.34% lines / 75.20% branches / 82.65% functions**; **49** module gates (added engine.ts, repl.ts, runtime/daily-cost.ts); engine.ts 77.88/42.17/70.58; repl 66.30/74.32/86.23.

## [1.22.0] — 2026-12-22

### Engine API context injection: remove `engine/api → repl` runtime dependency

- **`engine/api.ts` no longer imports `../repl.js`.** `runtimeState` stays owned by the repl composition root (Phase 8: no state-module singleton); repl injects it via the new `configureEngineApi({ state, saveSessionState, effectiveCoordCtxWin, createBashSandbox })` at module init. API functions read the context; `engineCtx()` throws a clear error if the context was never configured.
- Pure helpers extracted so the injected closures are thin repl wrappers:
  - `runtime/coord-window.ts`: `effectiveCoordCtxWin(state)` (ctxWin / coordMaxTok formula);
  - `runtime/bash-sandbox-factory.ts`: `createBashSandboxFor(workspaceRoot, dangerousCommands)`.
  - repl keeps its no-arg `effectiveCoordCtxWin()` / `createBashSandbox()` wrappers and the `saveSessionState()` wrapper, so engine API / CLI behavior and "Saved" output stay unchanged.
- Dependency edge now: `repl → engine/api` (configure + type-only EngineHandle); `engine/api → runtime/coord-window`, `runtime/bash-sandbox-factory`, `session/persist`, etc. — no runtime cycle; api can be imported without loading repl (test asserts source has no repl import).
- Gates added for the two new modules (`coord-window` 95/90/95, `bash-sandbox-factory` 85/60/90); **46** gates total. Tests 511.
- Still one composition-root-owned context (not yet a per-instance factory); a per-instance `EngineContext` remains future work. Deliberately did not move `runtimeState` into a module singleton (`runtime/instance.ts`) — that would undo Phase 8's state ownership rule.

### Verification

- `tests2`: **511 / 511 pass / 0 skip**; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- Coverage: **81.94% lines / 75.94% branches / 80.53% functions**; 46 module gates; repl 64.51% lines; engine/api 99.08/71.42/100.

## [1.21.0] — 2026-12-22

### Tests for moved engine API/persist + JIT cross-process hardening + Windows ACL

- **Engine API tests** (`tests2/engine-api.test.ts`, 10 tests): real filesystem/service integration for workspace set/get, checkpoint create/list/rewind (durable boundary + backup + saved state), clearHistory (live/foreign/busy + archive), fork (messages + resumable transcript), memory CRUD, workflow create/list, file preview (text cap/binary/image/oversize/missing), translate (stream/timeout/errors), JIT/instances/context/task tree.
  - Found & fixed: `engineSetWorkspace("")` resolved to cwd and returned ok; empty/whitespace paths are now rejected before resolve (`empty path`).
  - Coverage: `engine/api.ts` **99.04% lines / 71.53% branches / 100% functions**; gate raised 45/45/30 → **90/65/95**.
- **Persist tests** (`tests2/persist-state.test.ts`, 6 tests): owner/role/usage meta round-trips + malformed/missing tolerance, `saveSessionState` caps/failure isolation, `applyRunState` goal binding/filtering, `writeForkTranscript` event sequence, archive backups. Coverage **100% lines / 74.64% branches / 100% functions**; gate 60/45/75 → **90/70/95**.
- **JIT cross-process** (`security/jit-permissions.ts`):
  - `validate` / `listActive` refresh the shared token store, so live managers see tokens issued or revoked by other engines without restart;
  - `revoke` runs under `withFileLock(tokens.jsonl)` + refresh; persisted audit append must succeed before the in-memory delete; lock busy → fail closed (returns false, token stays valid, no false success);
  - one-shot tokens remain process-local (never loaded from disk), so no replay across processes/restarts;
  - tests: cross-manager issuance/revoke visibility + held-lock fail-closed.
- **Windows ACL for private files** (`util/private-files.ts`): `writePrivateFile`/`appendPrivateFile` now `icacls /reset`, `/inheritance:r`, and grant only current user SID + SYSTEM + Administrators on Windows (POSIX 0o600 unchanged); failures reported. Test verifies explicit+inherited `Users` access removed, no inherited ACEs, and re-hardening on append.
- **Coverage**: 510 tests; **81.91% lines / 75.91% branches / 80.43% functions**; 44 gates (private-files lines gate 90→85 because each OS runner necessarily misses the other OS's branch). JIT coverage 91.55/76.05/100.

### Verification

- `tests2`: **510 / 510 pass / 0 skip**; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / audit:imports (0) clean; soak 120+20; mutation 11/11.
- CI: Windows (coverage gates) + Linux both run the new tests; JIT lock test runs on both; Windows ACL test exercises icacls on windows-latest (Linux returns early).

## [1.20.1] — 2026-12-22

### Cleanup: unused imports + dead exports exposed by them, new blocking gate

- Removed **58 unused import declarations/specifiers across 24 files** (pre-existing + post-refactor leftovers); test files included (3). `tsc --noUnusedLocals` reports 0 unused imports in src + tests.
- Removing unused imports exposed 5 dead exports that were only "used" by those imports; cleaned:
  - removed `stopConfigWatching` (config/watcher.ts; never called) and `sendMarkdown` (wechat/api-client.ts; never called);
  - un-exported internal types `LlmErrorKind` (llm/types.ts) and `ProviderConfig` (types/config.ts);
  - removed unused `ToolOverride` interface (types/tools.ts).
- Removed dead local `recentConversation` in persist.saveSessionState.
- New blocking gate: `npm run audit:imports` (`scripts/check-unused-imports.mjs`, TypeScript AST, src + tests) runs in both Windows and Linux CI jobs after typecheck. Prevents unused imports from creeping back; `knip` alone did not flag unused imports.
- Note: `tsc --noUnusedLocals` still reports 68 unused locals/parameters/functions (dead code hygiene); intentionally not enabled repo-wide yet.

### Verification

- `tests2`: 492/492 pass / 0 skip; `tests/`: 15/15; typecheck / dead:check / audit:catches (66) / **audit:imports (0)** clean; soak 120+20; mutation 11/11.
- Coverage: 80.36% lines / 75.89% branches / 78.27% functions; 44 module gates.

## [1.20.0] — 2026-12-22

### Structural refactors (autonomy / engine API / session persistence) — behavior-preserving

- **`src/runtime/autonomy.ts`** (new): extracted autonomy seams, read-only tool whitelist, poll/fingerprint/directive + tick from `repl.ts` into `createAutonomyController({ state, engineMode, groups, gate?, budget?, pollMs? })`. Explicit deps; no import from repl. `repl.ts` keeps `setAutonomyRunner` / `setBackgroundBusy` / `startAutonomyController` shims and imports `AUTONOMOUS_TOOL_FQNS` / `AUTONOMOUS_TOOL_NAMES`. `recentAsks` / `askBudget` (ask-tool loop guard) correctly stay in repl. `engine.ts` unchanged.
- **`src/engine/api.ts`** (new): pure move of all `engine*` desktop API functions, `FilePreviewResult`, `readRangeFs`, `IMAGE_MIME` + caps, `EngineHandle` (420 lines) from `repl.ts`; signatures unchanged. Runtime dependency is one-way `engine/api → repl` (`runtimeState`, `saveSessionState`, `effectiveCoordCtxWin`, `createBashSandbox`); `repl` imports only `type EngineHandle` from api (no runtime cycle); `engine.ts` import sources/types split. `writeForkTranscript` / `archiveSessionData` imported from `session/persist.ts`; `createBashSandbox` exported from repl (used by bootstrap + workspace_set).
- **`src/session/persist.ts`** (extended): state-injected persistence with no repl import and no rendering:
  - leaves: `writeForkTranscript`, `archiveSessionData`;
  - meta/usage: `stampOwnerMeta`, `loadPersistentRole`, `stampRoleMeta`, `loadPersistentUsage`, `persistUsageMeta`;
  - stateful: `saveSessionState(state)`, `applyRunState(state, sid)`.
  - `repl.ts` keeps same-signature wrappers (`saveSessionState(quiet)`, `applyRunState`), preserving "Saved" / todo rendering and all call sites.
- `repl.ts` shrinks **2931 → 2211 lines** (-720); repl line coverage rises 61.94% → 64.85%.
- Tests: new `autonomy-controller.test.ts` (explicit fake state/gate/budget/groups injection, CLI inert) and `engine-api.test.ts` (engine/api loads through repl no cycle, moved API callable). Gates for `runtime/autonomy.ts`, `session/persist.ts`, `engine/api.ts` added.

### Verification

- `tests2`: **492 / 492 pass / 0 skip**; `tests/`: 15/15; typecheck / dead:check / empty-catch ratchet (66) clean; soak 120+20 pass; mutation 11/11.
- Coverage: **80.35% lines / 75.89% branches / 78.14% functions**; **44** module gates.

## [1.19.0] — 2026-12-22

### Snapshot latency/non-blocking follow-up + JIT secret persistence/0o600 + Linux CI & PR coverage gates

- **Snapshot follow-up (after user re-measure: ~300ms synchronous per write command)**:
  - `commandSnapshotMode` now chooses per command:
    - **none** — simple known-output commands (`echo hi > out`, `cat a > b`, `cp/mv/touch`, `ffmpeg -i in out`, `npm test`, …): `registerBashCommand` already records their outputs; no tree scan.
    - **post-only** — opaque writers (`node/python`, `npm run build`, `git checkout`, `sed -i`, unknown `cmd > out`): one async post-scan filtered by `mtime >= commandStart - 1.5s`; new-vs-edit via `birthtime >= start`; no pre-scan.
    - **before-after** — mtime-preserving/unparsed commands (`tar/unzip/zip/rsync/robocopy/copy-item`, `cp -p`, globbed `cp`, command substitution/imbalanced shell): exact async diff.
  - `snapshotDirTreeAsync`: `readdir({withFileTypes})` + parallel lstat batches (64) — local 480 entries ~20–26ms, same order as sync but **off the main thread** via libuv so spinner/timers keep ticking; sync remains for tests/other callers.
  - Local post-scan ~20ms; known-output commands 0 scan; opaque one async scan; preserve commands async before+after. User-machine 300ms sync should drop to roughly half and no longer freeze the UI; re-measure.
  - Blind spots documented: opaque scripts that preserve mtime or write with old mtime can be missed by post-only; preserve verbs/unparsed shell use before-after; 1.5s tolerance may include files written just before start.
- **JIT secret persistence + private file modes**:
  - New `util/private-files.ts`: `writePrivateFile` / `appendPrivateFile` create with mode `0o600` and tighten existing POSIX modes; Windows mode bits are not an ACL boundary (documented residual).
  - JIT secret now persisted at `permissions/jit-secret` (0o600) and reused across restart (env `ORBLOOP_JIT_SECRET` still wins); `permissions/tokens.jsonl` written 0o600. Session tokens validate after restart; one-shot tokens are never reloaded; revocations/consumptions append audit records so they stay revoked/consumed across restart.
  - Engine writes `.orbloop/config.yaml` and `.env` via `writePrivateFile` (0o600). Combined with JIT tokens: three existing secret-bearing writes hardened + new JIT secret.
  - Tests: `jit-secret-persistence.test.ts` (restart validation, one-shot/revoke non-replay, modes on POSIX, private file helper).
- **CI decision & changes**:
  - **Coverage gates moved to PR/push**: Windows `test` job now runs `npm run test:coverage` (instead of plain tests2); nightly keeps mutation + 500-turn soak + coverage artifact. PR feedback now fails on module gates before merge.
  - **Linux job added** (`ubuntu-latest`: typecheck, dead, ratchet, legacy, tests2, soak). First run found 3 real cross-platform issues, fixed: POSIX bash abort/timeout only killed the shell (now detached process group + `kill(-pid)`); Inbox rapid sends in same ms reordered newest messages (monotonic `sentAt` per sender); Windows drive paths in command-actions on POSIX now fail closed as outside. Subtasks-security path assertions made platform-aware; config-server TTL test accepts ECONNRESET under load. Linux job passed after fixes.

### Verification

- `tests2`: 489 tests / 489 pass / 0 skip / 0 fail; `tests/`: 15/15 locally; coverage: **80.07% lines / 75.73% branches / 77.24% functions**; **41** module gates; mutation 11/11; Windows PR coverage job + Linux job green in CI (see release run links).

## [1.18.0] — 2026-12-21

### Semantic command-action table + path-aware recursive delete + snapshot performance

- **Snapshot path-guard hoist (lossless, A)**:
  - Root cause of slow scans: `snapshotDirTree` called canonical path guards (~3–4 `realpathSync.native` per file). It now canonicalizes the root + workspace/allowed roots once and compares the already-canonical relative path; symlinks/junctions are still never followed.
  - Local benchmark (same repo, 475 entries): **216–235ms → 16–22ms per scan** (~13×); two scans ~440ms → ~35ms. On the reported 1.4s/scan machine expect a proportional drop; re-measure before considering post-scan.
  - Fixed adjacent bug: snapshot/classification now use the active bash cwd (selected workspace) via `bashCwd`, not `process.cwd()`.
  - Tests: workspace filter, skip dirs, allowed write roots, symlink/junction exclusion, diff semantics.
- **Precise write-intent gate (B)**:
  - `commandMayWrite` now uses the shared parser (`commandWriteIntent`) instead of first-8-words/any-`>` heuristics.
  - Skips snapshots for `npm test`, `npm run test|lint|typecheck`, `tsc --noEmit`, `git status|diff`, `ls`, `echo hi`, `echo "a > b"`, `mkdir`, `rm` (deletions not tracked), `ffprobe`, `--version`, etc.
  - Still scans for `npm run build`/unknown scripts, installs, `git checkout|restore`, interpreters (`node/python/...`), `ffmpeg`, producers (`cp/mv/touch/...`), `tsc`, redirects, etc.
- **Argv/action table + paths.ts risk (Q1)**:
  - New `security/command-actions.ts`: quote-aware tokenizer, `; && || |` splitting, wrapper unwrapping (`bash/sh -c`, `cmd /c`, `powershell -Command`, `sudo/env/nice/timeout`, `xargs`, `find -delete/-exec rm`), `cd` tracking, `~`/`$HOME`/`%USERPROFILE%`/`$env:USERPROFILE` expansion, glob base.
  - **Recursive delete is now path-classified**: inside workspace or explicitly allowed write root = caution; home / outside workspace / system / credentials / unresolved operands = **dangerous**. Regex denylist stays as a floor (never downgraded); generic PowerShell-force/`rd /s`/absolute-path `rm` patterns were refined so inside-workspace deletes remain caution while system/root targets stay hard-dangerous.
  - cwd threaded from bash tool → classifier → tool-batch caution prepass.
  - Tests (`command-actions.test.ts`): inside/allowed vs home/outside/system/unresolved; wrappers/cd/find/xargs; cwd-sensitive classification; write-intent skip/scan table.
- **Not done (deferred)**: single post-scan by mtime remains unnecessary unless measurements on the target machine still show a problem; it would lose mtime-preserving (`mv`, `cp -p`, tar/unzip) and skew cases. Re-measure after the hoist first.

### Verification

- `tests2`: 485 tests / 485 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: **79.85% lines / 75.74% branches / 76.88% functions**; **39** module gates (added `security/command-actions.ts`); mutation 11/11 killed.

## [1.17.0] — 2026-12-21

### First-priority verification & closure: real WeChat E2E, permission audit, rewind recovery

- **Real WeChat shared-runtime E2E** (`wechat-shared-e2e.test.ts`, 2 tests): spawns a child running the actual `bootstrap()` + `createWechatSharedRuntime()` against a local OpenAI-compatible SSE stub (temp data home, temp workspace, isolated env). Proves:
  - model-requested `orbloop_bash` is absent from the schema and never executes (marker file absent); follow-up answer works;
  - an allowed `orbloop_read` flows through shared ToolBatch and its body reaches the follow-up model call;
  - shared runtime persists a real transcript (`sessions/<id>/transcript.jsonl`, USER_INPUT present).
  - E2E uncovered/fixed real bugs: remaining ESM `require("node:fs")` in `project/indexer.ts` cache-dir creation; git branch/log probes leaking `fatal: not a git repository` stderr for non-git workspaces (stdio stderr ignored); misleading "use engine.ts" notice (new `ORBLOOP_EMBEDDED=1` set by shared runtime, repl guard respects it). Child stdout flush handled (no Windows libuv exit assertion).
- **Permission-combination audit**:
  - **Real gap fixed**: group `allowAutonomousDangerous` existed in config/UI/tests but was never enforced. `runToolBatch` now hard-denies autonomous dangerous tools unless `groupAllowsAutoDangerous(lead)` is true; `permissionMode=bypass` no longer auto-approves dangerous autonomous calls. Tests: lead+opt-in executes without prompt; non-lead/missing policy denied even with bypass-style allow; no prompt.
  - `allowAutonomousCreate` documented as reserved/no-op (no autonomous agent-creation tool exists; write/bash never in AUTONOMOUS_TOOL_FQNS).
  - Worker tool-surface audit test: dangerous write/edit/bash/rm and coordination tools excluded from worker schema; non-dangerous mkdir may remain (workspace-confined).
- **Rewind recovery**: `TranscriptWriter.truncateTo` writes a full pre-rewind backup (`transcript.jsonl.rewind-<timestamp>-<id>.bak`, newest 5 kept); backup failure throws before truncation. `rewindTo` returns `transcriptBackupPath`; `/rewind` prints it; `engineRewind` returns it. Tests: backup contains discarded turns; retention is bounded at 5.
- **Stabilization**: this closes the first-priority verification/closure list. No pending P0/P1 is known; remaining items are deferred/optional (classifier parser breadth/OS sandbox project, RuntimeState multi-instance DI, optional custom CA/pinning, 59 repl optional catches, WeChat write opt-in). Recommendation: pause new security releases until new evidence.

### Verification

- `tests2`: 481 tests / 481 pass / 0 skip / 0 fail (includes real-bootstrap E2E); `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: **79.57% lines / 75.51% branches / 76.47% functions**; **38** module gates (added `session/transcript.ts`); mutation 11/11 killed.

## [1.16.0] — 2026-12-21

### Secret-redaction breadth (shared redactor)

- **New `security/redact.ts`** (`redactSecrets`) now owns tool-output redaction used by read/grep/bash (`builtin-tools.ts` delegates to it). Removed the dead duplicate redaction block in `virtualization/filesystem.ts`.
- Added coverage for: full/truncated PEM private-key blocks; AWS access key IDs (`AKIA/ASIA/AIDA/AROA/AIPA/ANPA/ANVA`); GitHub `gh[pousr]_` + `github_pat_`; Slack `xox*`; Google `AIza…`; Stripe `sk/pk/rk_(live|test)`; npm tokens; JWT; `Authorization: Basic`; URL-embedded `user:pass@`; JSON/quoted secret key names (`aws_secret_access_key`, `client_secret`, …) in addition to existing `.env`/`sk-`/`ghp_`/Bearer patterns.
- Normal config (`MAX_TOKENS=4096`, `token_count: 12`, `normal: keep`) is preserved; new test `secret-redaction-breadth.test.ts` exercises both the helper and the read tool.
- Updated `scripts/security-mutation-check.mjs` redaction mutant to target the moved code (mutation 11/11 re-verified).
- Still open: classifier OS boundary/parsing, RuntimeState DI, TLS certificate pinning, 59 repl optional catches, WeChat write opt-in policy.

### Verification

- `tests2`: 476 tests / 476 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: **78.77% lines / 75.36% branches / 75.79% functions**; **37** module gates (added `security/redact.ts`); mutation 11/11 killed.

## [1.15.0] — 2026-12-21

### WeChat now runs on the shared runtime (custom ReAct loop deleted)

- **`wechat/shared-runtime.ts`**: WeChat boots the same `bootstrap()` used by CLI/desktop engine (sets `ORBLOOP_ENGINE=1` before dynamic import so banner/update/autostart are skipped) and calls the serialized `handle.query` — shared `queryLoop`, `ToolBatch`, permission/caution pipeline, bash classifier, turn/cost budgets, transcript, resume/rewind, telemetry.
- **`wechat-bot.ts`** is now a thin entry: `createWechatSharedRuntime()` + `createWechatServer({ enqueueQuery })`; the old custom `wechat/headless-loop.ts` (independent provider/tool loop) is **deleted**.
- **Read-only policy now central**: new `security/headless-policy.ts` (`setHeadlessToolAllowlist` / `isHeadlessToolAllowed` / `filterHeadlessTools`); enforced both in `repl.mkTools` (model-facing schema) and `ToolExecutor.execute` (execution gate). `wechat/headless-policy.ts` defines the allowlist; write/bash/rm/docker/curl remain excluded. Bootstrap failure clears the allowlist.
- Tests: `wechat-shared-runtime.test.ts` — allowlist read-only; shared handle delegation/session/abort/blank input; bootstrap without query/exception clears allowlist; ToolExecutor blocks disallowed bash even when registered. Old headless-loop tests removed. Total stays 474.
- Caveat: unit tests inject a fake bootstrap handle; the real `bootstrap()` path (network/API key) is not exercised in CI. WeChat write capability remains intentionally disabled; classifier parsing/OS boundary still residual.

### Verification

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: **78.84% lines / 75.43% branches / 75.65% functions**; **36** module gates (removed headless-loop; added shared-runtime + security/headless-policy); mutation 11/11 killed.

## [1.14.0] — 2026-12-21

### Empty-catch policy wave 3: all non-repl modules instrumented

- **138 empty catches converted to `reportError`** across 45 `src` modules (all non-repl modules + 11 persistence-related `repl.ts` catches); 6 expected-benign catches deliberately kept silent:
  - `tools/shell-harness.ts` reg.exe Git-for-Windows probes (absent registry key is normal);
  - `coordination/file-lock.ts` cleanup/legacy-JSON read catches (critical acquire failures already throw since v1.10).
- Empty-catch AST count: **198 → 66** (59 in `repl.ts`, 5 file-lock, 1 shell-harness, 1 error-report's own non-throwing guard); `npm run audit:catches` baseline lowered to **66**; CI comment updated.
- Repl catches now reporting include: transcript append, telemetry, meta owner/role/usage persistence, state snapshot write, fork transcript write, saveSessionState after rewind/clear, transcript archive rename.
- Noise check: full test suite emits only 12 `[orbloop:error]` lines total (mostly deliberate resume/concurrency/post-turn error paths); expected registry probes are not spammed.
- Still open: 59 repl UI/optional catches, WeChat full shared runtime, classifier parsing/OS boundary, RuntimeState DI, shell secret/TLS.

### Verification

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 66); soak 120+20 pass.
- Coverage: **78.88% lines / 75.31% branches / 75.58% functions**; **35** module gates; mutation 11/11 killed.

## [1.13.0] — 2026-12-21

### Empty-catch policy wave 2: non-fatal failures become observable

- **New `util/error-report.ts`**: `reportError(scope, err, context?)` records the last 200 unexpected non-fatal errors and writes a concise `[orbloop:error]` stderr line; expected `ENOENT` (optional missing files) is ignored; `ORBLOOP_QUIET_ERRORS=1` suppresses stderr but keeps in-memory reports; `recentErrorReports()` / `clearErrorReports()` for diagnostics.
- **41 empty catches instrumented** via AST-guided rewrite:
  - `archive/archive.ts` (20 best-effort archive mirror reads/writes),
  - `session/session-gc.ts` (6 GC stat/delete failures),
  - `project/indexer.ts` (7 scan/cache failures),
  - `memory/storage.ts` (8 non-write read/archive catches; write paths already throw since v1.12).
- Empty-catch AST count: **238 → 198**; `npm run audit:catches` baseline lowered to **198** (CI ratchet still blocking). Top remaining: `repl.ts` 70, `tool-batch.ts` 9, `skill-installer.ts` 7, `builtin-tools.ts` 6, `file-lock.ts` 5, `engine.ts` 5, `transcript.ts` 5.
- Behavior is intentionally non-fatal for generated archive/GC/index (documented best-effort), but failures are no longer silent; persistence-critical paths still throw.
- Tests (`error-report.test.ts`): ENOENT ignored, EACCES recorded, quiet env, clear. Existing archive/GC/memory/indexer-related suites pass (474 total).
- Still open: 198 empty catches (repl/tool-batch/skill-installer/etc.), WeChat full shared runtime, complete classifier/OS boundary, RuntimeState DI, shell secret/TLS.

### Verification

- `tests2`: 474 tests / 474 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; `npm run audit:catches` = 0 (baseline 198); soak 120+20 pass.
- Coverage: **78.83% lines / 75.31% branches / 75.58% functions**; **35** module gates (added `util/error-report.ts`); mutation 11/11 killed.

## [1.12.0] — 2026-12-21

### Empty-catch hardening + central bash classifier fail-closed

- **Memory persistence no longer silently drops writes**:
  - `MemoryStorage.writeIds` (tombstones) now throws on write failure instead of swallowing (deleted memories can no longer resurrect silently).
  - `writeEntities` atomic rename fallback: if both tmp+rename and direct write fail, throws `MemoryStorage: failed to persist <path>: …` (before: `catch {}` returned success).
  - Test (`memory-persistence-failure.test.ts`): tier target unwritable → write surfaces an error.
- **Project indexer**: removed a stray CommonJS `require("node:fs")` inside ESM (cache invalidation silently failed) → static `unlinkSync` import.
- **Central classifier fail-closed**: `ToolExecutor.execute` refuses `orbloop:bash` when no classifier is wired (`isBashClassifierConfigured()`); repl bootstrap wires BashSandbox before queries; test (`bash-central-gate.test.ts`): classifier null → BLOCKED, after wiring → runs. (Direct `builtinTools[].execute` test calls still bypass; production uses executor.)
- **Empty-catch ratchet**: new `scripts/check-empty-catches.mjs` (TypeScript AST count; current **238**, baseline locked) + `npm run audit:catches`, now a CI step. It lists top offenders (`repl.ts` 70, `archive.ts` 20, `tool-batch.ts` 9, `storage.ts` 8, `skill-installer.ts` 7, `indexer.ts` 7, …). Not a mass catch rewrite; new silent catches are blocked, critical memory write paths surfaced this round.
- Still open: remaining empty catches (archive/checkpoint/indexer/session-gc failure policy), WeChat full shared runtime, complete Windows classifier/OS boundary, RuntimeState DI, shell secret/TLS.

### Verification

- `tests2`: 473 tests / 473 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); `npm run audit:catches` = 0 (ratchet); soak 120+20 pass.
- Coverage: **78.80% lines / 75.22% branches / 75.66% functions**; **34** module gates (added `tools/executor.ts`, `memory/storage.ts`); mutation 11/11 killed.

## [1.11.0] — 2026-12-21

### Durable rewind (transcript boundary + resume honesty) + file-scope warning

- **Checkpoint boundary**: `CheckpointManager.create({ transcriptLineCount })` records the transcript line count at checkpoint time (stored in meta); `/checkpoint` and desktop `checkpoint_create` pass `transcript.count`.
- **Rewind truncates the transcript**: new `TranscriptWriter.truncateTo(lineCount)` keeps the checkpoint prefix (temp+rename with fallback, reopens append fd, resets count); `rewindTo` truncates to the boundary **before** appending the rewind audit event. A restart/`resumeSession` now only replays pre-checkpoint turns (+ the rewind marker) — old post-checkpoint turns no longer return.
- **Legacy checkpoints** without a boundary still restore in-memory only; return `durable:false` + explicit warning that old turns may replay after restart. No silent claim of durability.
- **Files are never rolled back** (checkpoints store paths, not snapshots): result carries `filesRestored: 0`, `modifiedFiles`, and a warning (`files are NOT rolled back…`) surfaced by `/rewind` and desktop `checkpoint_rewind`.
- Tests (`tests2/rewind-durability.test.ts`): checkpoint → post events → rewind → transcript has boundary+rewind only; `resumeSession` does not resurrect "second/third"; legacy warning/no truncation; files-not-restored warning. Existing rewind/session/slash tests still pass.
- Still open: 200+ empty catches, WeChat shared runtime, classifier central fail-closed, RuntimeState DI, shell secret/TLS.

### Verification

- `tests2`: 471 tests / 471 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: **78.77% lines / 75.20% branches / 75.45% functions**; **32** module gates (added `session/rewind.ts`); mutation 11/11 killed.

## [1.10.1] — 2026-12-21

- **CI fix**: lower the `coordination/file-lock.ts` coverage gate (lines 75→60, branches 60→55) because c8 in the nightly child-process environment instruments less of the lock module than local runs (local 84.44% vs CI 63.7% lines); behavior tests unchanged (6 tests). No product code change.

## [1.10.0] — 2026-12-21

### Data-integrity + cost + config batch

- **`withFileLock` is now fail-closed by default**:
  - Acquisition failure throws `FileLockError` (internal) and does **not** run the critical section; legacy unlocked behavior requires explicit `{ bestEffort: true }`.
  - Lock file records `{ pid, host, token, acquiredAt }`; same-host live pid is never stolen by TTL; dead-owner/unknown/remote-TTL locks may be broken; release only removes its own token.
  - Tests: live owner not stolen + fn not run; bestEffort opt-in; own-token release; existing stale/2-process serial tests still pass.
- **Cost budgets (USD)**:
  - New `runtime/cost.ts` + `cost` config (`pricing` per model, conservative `fallback`, `maxTurnUsd` default 1, `maxSessionUsd` 10, `maxDailyUsd` 25; env `ORBLOOP_*_COST_USD`, `ORBLOOP_PRICING_JSON`, `ORBLOOP_FALLBACK_PRICING_JSON`).
  - `queryLoop` accumulates prompt/completion/cache cost per call; hard-stops at turn/session/daily ceilings before further model calls/tools (`TURN_LIMIT_EXCEEDED` includes `costUsd`); `persistentUsage.cost` persists session/day spend across restarts and rolls the daily bucket by local date.
  - Pricing is planning estimates (fallback deliberate conservative); override per model for exactness. Token/step/wall caps remain.
  - Tests: pricing/cache math, env override, day rollover, and a queryLoop stop at $0.1 vs $0.00001 cap before tool execution.
- **Config keys wired / dead keys removed**:
  - `toolAliases` now applied in `resolveToolFqn` (colon/underscore alias spellings; unit tested).
  - `virtualization.bash.enabled` actually blocks bash; `virtualization.bash.timeoutMs` is the default bash timeout; bash default cwd follows selected workspace; `BashSandbox` root is workspace-aware and rebuilt on `workspace_set`.
  - `contextMerge` (no reader anywhere) removed from config defaults/types; orphaned `src/types/context.ts` deleted (dead:check 0).
  - Tests: alias resolution, bash disabled, bash cwd follows selected workspace.
- Still open: rewind persistence, 200+ empty catches (critical persistence paths), WeChat full shared runtime, classifier central fail-closed, RuntimeState per-instance DI, shell secret/TLS.

### Verification

- `tests2`: 469 tests / 469 pass / 0 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: **78.73% lines / 75.21% branches / 75.43% functions**; **31** module gates; mutation 11/11 killed.

## [1.9.0] — 2026-12-21

### P0 hotfix: WeChat read-only headless, Windows/PowerShell classifier, deterministic abort test

- **WeChat no longer has a write-capable second ReAct loop**:
  - New `src/wechat/headless-policy.ts`: strict read-only allowlist (`read/ls/search/grep/find/view/time/memory/load_skill/webfetch/websearch`). No bash/write/edit/rm/mkdir/docker/db/curl/github/save_memory.
  - New `src/wechat/headless-loop.ts`: schema built only from allowed tools; **every tool call re-checked against the allowlist before `toolExecutor.execute`**; provider calls receive an `AbortSignal` + explicit per-call timeout (default 120s), wall-clock 300s, max 5 turns, 120k token cap (env overrides); token usage accounted.
  - `wechat-bot.ts` thin entry: registers only allowed builtins (no duplicate `claude-code:` namespace), patches only read-only memory/load_skill, delegates to the headless loop. **Breaking for WeChat write users** — use CLI/desktop engine for writes.
  - Tests (`wechat-headless.test.ts`): bash requested by model never reaches executor; schema excludes bash; allowed read works; hung provider aborts in ~40ms with the explicit timeout. Still a separate read-only loop: full shared runtime/gate for write-capable WeChat remains deferred.
- **Windows/PowerShell/cmd classification** (`BashSandbox`):
  - Added cross-platform dangerous patterns: `Remove-Item/ri/rd -Recurse -Force`, `del/erase /f /s /q` on drive/user roots, destructive cmds targeting `C:\Users`/`C:\Windows`/`%USERPROFILE%`/system paths, `chmod -R 777`/`chmod 777`, moves/copies of `.ssh`/`id_rsa`/`.aws/credentials`/`.npmrc`, `base64 -d | bash/sh`, download→shell (`curl/wget/irm/iwr ... | sh|bash`), PowerShell download→`iex`, `Invoke-Expression`/`iex(`, `-EncodedCommand/-enc/-ec/-e`, `FromBase64String`→exec, `icacls /grant`, `takeown/attrib`; Windows recursive delete without force is caution.
  - Tests (`command-classifier-windows.test.ts`): all five reported examples dangerous + 20 variants + benign controls (`echo`, `git status`, `Get-ChildItem`, `del temp.txt`, `chmod 600`, `Remove-Item .\tmp.txt` safe; `npm publish`/`rm -rf build`/Windows recursive delete caution).
  - Residual: classification remains a denylist; there is no central fail-closed gate when classifier is null for all entrypoints yet, and OS-level sandboxing is still the real boundary.
- **abort-signal flake fixed**: the local SSE test now awaits a `requestSeen` promise from the server handler (3s guard) before aborting instead of sleeping 80ms; asserts `requests === 1` before abort. Stress: abort test 5× pass; full `tests2` 460/460 passed twice back-to-back.
- **Silent group write failure addressed (found while stress-running)**: `groups.writeGroup` now retries rename up to 6×(25ms) and **throws** on failure instead of silently swallowing (the old best-effort catch made a full-run `setGroupPolicy` assertion flip).

### Verification

- `tests2`: 460 tests / 460 pass / 0 skip / 0 fail (two full runs); `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: **78.56% lines / 74.87% branches / 75.16% functions**; **29** module gates (added WeChat loop/policy); mutation 11/11 killed.

## [1.8.0] — 2026-12-21

### RuntimeState module purity + zero skipped tests

- **State module no longer owns a live singleton**:
  - Removed `export const runtimeState` and `export function resetRuntimeState()` from `src/runtime/state.ts`; it is now a pure factory/type module (`createRuntimeState`, `createTurnState`, domain/service types).
  - The live instance is owned by the `repl.ts` composition root (`const runtimeState: ReadyRuntimeState = createRuntimeState() as ...`; one documented bootstrap-invariant cast). Extracted modules continue to receive state/context explicitly.
  - Test seam exposes `state()` / `resetRuntimeState()`; `runtime-state.test.ts` switched from importing the singleton/reset to the seam. `runtime/state.ts` remains 100% / 100% / 100% (330 lines).
  - Residual: `repl.ts` still holds one process-level live instance and functions close over it (full per-instance DI threading is not done); seam reset helpers remain for test compatibility.
- **Removed all remaining N/A `test.skip` cases**:
  - 3 scout-persona cases in `subtasks.test.ts`, 1 scout replay case in `task-tree.test.ts`, 1 `workflow.pitfalls` case in `workflow-engine.test.ts`.
  - `tests2`: **453 tests / 453 pass / 0 skip / 0 fail** (previously 458/453/5).

### Verification

- `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0 (blocking); soak 120+20 pass.
- Coverage: **78.48% lines / 75.04% branches / 75.04% functions**; 27 module gates; mutation 11/11 killed.

## [1.7.0] — 2026-12-21

### Error-recovery extraction, secret-file deny policy, dead:check blocking

- **Phase 7 error recovery extracted** (`src/runtime/model-recovery.ts`, 107 lines):
  - Moved the full catch-path from `queryLoop`: `classifyError` → root-cause labelling → fatal auth/balance handling → context rollback+compress → transient exponential backoff (1s/2s/4s) → content strategy-switch message → max-recovery failure memory + telemetry.
  - `queryLoop` catch now only cleans up abort/spinner and delegates; `queryLoop` **452 → 398 lines**, `repl.ts` **2926 → 2900 lines**.
  - New `tests2/model-recovery.test.ts` (4 tests): auth/balance fatal, 1s→2s→4s backoff + max-3 + failure memory, context rollback/compression, strategy-switch message; module coverage 100% / 93.54% / 100%.
- **Secret-file deny policy** (`src/security/secrets.ts`):
  - File tools (`read`, `grep`, `search` via `guardRead`/grep walker) deny secret-like files by default: `.env`, `.env.*` (except `.env.example/.sample/.template/.dist`), `*.pem/key/p12/pfx/jks`, `id_rsa*`, `.npmrc/.pypirc/.netrc`, `credentials`, `secrets.*`, `.ssh/.aws/.kube` paths.
  - Opt-in via `security.allowSecretReads: true` or `ORBLOOP_ALLOW_SECRET_READS=1`; opted-in reads are still redacted (regression tests updated; non-secret `output.txt` still proves redaction).
  - `bash` remains shell access governed by caution/redaction; this is a file-tool policy, not a shell jail. Residual: unusual secret formats / shell reads.
- **dead:check now blocking**: CI dead-code/export step no longer `continue-on-error`; knip baseline remains 0 (new recovery/secrets files included).
- Still open: RuntimeState singleton/full DI threading + reset helpers; 5 N/A skips; shell secret reads/redaction breadth.

### Verification

- `tests2`: 458 tests / 453 pass / 5 skip / 0 fail; `tests/`: 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; soak 120+20 pass.
- Coverage: **78.48% lines / 75.04% branches / 75.02% functions**; **27** module gates pass (added `runtime/model-recovery.ts`, `security/secrets.ts`); mutation 11/11 killed.

## [1.6.0] — 2026-12-21

### Dead-code cleanup, caution hard policy, pinned-DNS egress

- **Dead-code cleanup (knip baseline → 0)**:
  - Deleted 6 unused files (701 lines): `src/agents/context.ts`, `src/budget/enforcer.ts`, `src/context/messages.ts`, `src/llm/message-converter.ts`, `src/renderer/ansi.ts`, `src/types/renderer.ts`.
  - Removed `export` from 45 unused value exports and 120 unused type/interface exports; restored `SkillAdapter` (imported by adapters). Removed unused `@types/figlet`.
  - Added `knip.json`, `npm run dead:check`, and an **advisory** CI step (`continue-on-error`); full knip report is clean (0 files, 0 value exports, 0 types, 0 unused deps; `cloudflared` declared ignore as optional external binary).
  - Details: [docs/dead-code-baseline-2026-12-20.md](docs/dead-code-baseline-2026-12-20.md).
- **Caution policy (no longer silently auto-allowed)**:
  - Refined `CAUTION_PATTERNS`: plain `>` redirects are safe again; `npm/yarn/pnpm publish|unpublish|deprecate`, `docker rm|rmi|prune`, recursive `rm -rf`, `git clean -f*`, `git branch -D` remain caution.
  - New `security.cautionPolicy`: **`confirm` default** (explicit approval required even in `bypass`/`accept-edits`/cached-allow; non-TTY denies), `warn` (legacy advisory/bypass behavior), `block` (hard deny); env `ORBLOOP_CAUTION_POLICY`.
  - `askPermission` skips permission cache + auto-allow for caution under `confirm`; desktop/delegate and TTY prompt require explicit per-invocation approval; caution prompts do not cache session/all in confirm mode.
  - Tests: classification (redirect safe, publish/delete/clean caution, dangerous precedence), policy defaults/env, bypass integration for confirm/warn/block.
- **Pinned-DNS egress (DNS rebinding residual closed)**:
  - `safeFetchText` now performs the request with a pinned `http`/`https` connection to the already-validated IP (custom `lookup`), so a second DNS answer cannot redirect the socket; redirect hops revalidate and re-pin; `agent:false` (no keep-alive), `Accept-Encoding: identity`, byte caps and timeout.
  - `pinnedRequest` exported and tested against a local HTTP server (200, 302 Location, oversized body, timeout).
- Verification: `tests2` 454 tests / 449 pass / 5 skip / 0 fail; `tests/` 15/15; `npm run typecheck` clean; `npm run dead:check` = 0; soak 120+20 pass; coverage **78.30% lines / 74.80% branches / 74.90% functions**; **25** module gates pass; mutation 11/11 killed.
- Still open: RuntimeState singleton/full DI threading + reset helpers; error recovery/backoff extraction from queryLoop; secret-file deny policy; 5 N/A skips; dead:check advisory (not blocking yet).

## [1.5.0] — 2026-12-20

### Security batch 2 + test typecheck + RuntimeState 5c

- **SSRF/egress hardening** (`src/security/egress.ts`): URL protocol/credential validation, IPv4/IPv6 special-range classification, DNS resolution of all addresses, per-redirect revalidation with manual redirect loop and response caps; `curl` is now `dangerous:true` (POST/exfil) and cannot override Host; `webfetch` uses the validated GET path. Tests cover decimal/hex/octal loopback, `[::1]`, IPv4-mapped IPv6, metadata, DNS and protocol bypasses.
- **Skill path traversal closed**: `isValidSkillName` + repo allowlist enforced in install/load/uninstall/update; `../`, separators, leading dot, >64 chars rejected; tests prove outside `SKILL.md` is never read and invalid names never fetch.
- **MCP trust policy**: `McpServerConfig.trusted?: boolean` defaults false; all tools from untrusted servers register `dangerous:true` (permission required) and startup logs `approval-required`; `trusted:true` is an explicit opt-in.
- **Docker argv-only**: subcommand allowlist (ps/logs/build/images/inspect/version/info), run/exec/compose blocked, no shell interpolation; injection test.
- **Notify**: pure `buildNotifyPlan()` (Windows env var, macOS escaped argv, Linux argv) exported/tested; message never enters script text.
- **Search ReDoS guard**: `unsafeRegexReason()` caps pattern length at 400 and rejects nested quantifiers/repeated wildcards before pure-Node search/grep.
- **Tests are now typechecked**: new `tsconfig.tests.json`; `npm run typecheck` = `tsc --noEmit && tsc -p tsconfig.tests.json` (CI already runs this script); fixed 28 test type errors across 12 files (spawn tickets, OrbloopEvent, N/A scout expectations, event helper, etc.); `subtask-notice` was already removed. Golden prompt fixture refreshed for the intentional docker descriptor change.
- **Phase 5c RuntimeState typing/domains**:
  - `RuntimeState` is now Conversation (8) + LoopControl (8) + Permission (3) + Accounting (14) + RuntimeIdentity (4) state plus one `services` container (46 typed service fields: config/provider/connectors/registries/engine/lifecycle/tooling/autonomy delegates); the old 83-field flat object is gone.
  - Typed service fields replace 36 `any` fields; only `engineSink` callback remains `any`; **22 `undefined as any` → 0**; `ReadyRuntimeServices`/`ReadyRuntimeState` document the post-bootstrap invariant with one boundary cast; 334 repl + 49 slash + 13 test refs moved to `runtimeState.services.*`.
  - Fresh services/state isolation + no-undefined-as-any tests added; `RuntimeState` coverage stays 100%.
- **P2 baseline**: added `knip.json` and [docs/dead-code-baseline-2026-12-20.md](docs/dead-code-baseline-2026-12-20.md): configured baseline **6 unused files (701 lines) / 45 unused exports**; no deletions yet (review public/dynamic entries first). Earlier 119/7/780 claim not reproduced as-is.
- Residual: module-level `runtimeState` singleton + reset helpers remain (full DI threading deferred); caution under explicit bypass is advisory; DNS rebinding between validation/fetch not pinned; finite redaction patterns.

### Verification

- `tests2`: 449 tests / 444 pass / 5 skip / 0 fail；`tests/`: 15/15；`npm run typecheck` (src + tests) clean；soak 120 turns + 20 group cycles pass.
- Coverage: 78.13% lines / 74.82% branches / 74.59% functions; `security/egress.ts` 85.56/61.45/100; `mcp/policy.ts` 100/100/100; `cli/skill-installer.ts` 78.47/77.63/73.68; **24** module gates pass; mutation 11/11 killed.
- Audit updated: [docs/security-audit-2026-12-20.md](docs/security-audit-2026-12-20.md).

## [1.4.0] — 2026-12-20

### Security & correctness hardening (post-v1.3.0 audit)

- **Fixed v1.3.0 regression: duplicate `USER_INPUT` transcript event** (introduced by the Phase 2 prompt extraction). Every turn wrote two events, affecting resume/display-history/archive/file-index/summary consumers. Removed the duplicate; new transcript test asserts exactly one `USER_INPUT` per turn.
- **Workspace guard realpath hardening**: `security/paths.ts` now canonicalizes via `realpathSync.native` (nearest-existing-ancestor for new paths), closing symlink/junction read/write escapes confirmed by probe. `.git/.orbloop/.claude/.env` (and `.env.*`) are protected from write/edit/mkdir/rm; `rm` protections are canonical/case-insensitive and cover workspace root, `node_modules`, `~/.ssh` and system paths; `.orbloop/workspace` scratch remains writable.
- **Removed shell-injection seams in built-in tools**:
  - `orbloop:git` now uses `execFileSync` argv only, subcommand allowlist (status/diff/log/show/branch), per-subcommand flag allowlist and branch list-only; write ops/config/`--output`/`-c` rejected.
  - `search`/`grep`/`find` switched to pure-Node walkers (no `rg`/`grep`/`find` shell interpolation); `notify` passes messages via argv or `ORBLOOP_NOTIFY_MSG` env, never into a command string.
- **Caution is no longer silent**: bash classifier result reaches the tool-batch plan, `onCaution` logs/audits `BASH_CAUTION`, and `askPermission` prints the caution reason before cache/auto/delegate/TTY decisions. Under explicit `bypass`/auto modes caution remains advisory+audited (documented open policy question).
- **Secret hygiene**: `shellEnv()` strips `*_API_KEY/*_TOKEN/*_SECRET/*_PASSWORD` from child tools; search/grep/git outputs are redacted (bash already redacted stdout/stderr).
- **Hard turn limits + explicit LLM timeout** (`runtime/turn-limits.ts`): defaults max 40 steps, 15 min wall clock, 300k tokens, 180s per LLM call; env override `ORBLOOP_MAX_STEPS`, `ORBLOOP_TURN_TIMEOUT_MS`, `ORBLOOP_TURN_MAX_TOKENS`, `ORBLOOP_LLM_TIMEOUT_MS` (0 disables). `TURN_LIMIT_EXCEEDED` event + user-facing stop message; per-call `AbortSignal.any` timeout; provider `maxRetries: 0` (retries owned by bounded recovery).
- **Hygiene**: `iconv-lite` ESM `require`/undeclared dependency replaced by built-in `TextDecoder("gbk")`; `adm-zip`, `docx`, `pptxgenjs` removed (unused); `figlet` retained (dynamic import in bootstrap); stale `dist/` removed and `npm start` now runs `tsx src/repl.ts`; obsolete all-skip `subtask-notice.test.ts` (9 tsc errors) deleted.
- New tests: `tests2/security-seams.test.ts` (5), `tests2/turn-limits.test.ts` (5), tool-batch caution test. Audit details + open findings: [docs/security-audit-2026-12-20.md](docs/security-audit-2026-12-20.md).

### Verification

- `tests2`: 440 tests / 435 pass / 5 skip / 0 fail；`tests/`: 15/15；`tsc --noEmit` clean；soak 120 turns + 20 group cycles pass.
- Coverage: 77.73% lines / 75.13% branches / 74.13% functions; `runtime/turn-limits.ts` 100/94.44/100; `security/paths.ts` 94.44/83.78/100; `runtime/model-call.ts` 98.63/90.8/100; **21** module gates pass; mutation 11/11 killed.
- Open (next batches): SSRF/egress validation for curl/webfetch; skill-name path traversal; MCP default-dangerous policy; docker args shell; test typecheck config; RuntimeState 5c types/domain split; dead-export cleanup. See audit doc.

## [1.3.0] — 2026-12-20

### Changed / internal

- **Phase 2 extraction from `queryLoop`** (behavior-preserving):
  - `src/runtime/prompt.ts` — turn prompt preparation: static prefix, role, goal anchor, dynamic budget block, inbox/group/memory/skills/subtasks sections, history sanitization and message assembly.
  - `src/runtime/post-turn.ts` — auto-learn recipe, completed-todo clearing, auto-receipt/lead-CC, group spend (order preserved; callbacks keep repl formatting).
  - `src/repl.ts` **3814 → 3454 lines**; `queryLoop` **982 → 624 lines**; top-level `let` count unchanged at 63 (Phase 5 target).
- **Characterization tests before the move**: `tests2/fixtures/turn-prompt-golden.json` locks exact system prompt + normalized dynamic messages for plain, continuation and autonomous scenarios; the extracted code must match byte-for-byte.
- **Phase 3 extraction from `queryLoop`** (behavior-preserving):
  - `src/runtime/model-call.ts` — one provider-stream lifecycle: AbortController registration/clear, text/tool/usage accumulation, abort detection (thrown error + cleanly-ended aborted stream), token/cache summary callbacks, per-call telemetry, `LLM_RESPONSE_COMPLETE`, persistent usage and autonomous token accounting.
  - `queryLoop` no longer touches `abortCurrent` directly (uses `setAbortCurrentHook`/`model-call`); error classification/backoff recovery stays in `queryLoop` for now.
  - `src/repl.ts` **3454 → 3421 lines**; `queryLoop` **624 → 590 lines**; `model-call.ts` 197 lines; top-level `let` count still 63.
- **Phase 4 extraction from `queryLoop`** (behavior-preserving):
  - `src/runtime/tool-batch.ts` — one ACT phase: danger/cross-group/autonomy plan gates, serial permission pre-pass, IN boxes, concurrent execution (finish_task control tool, bash tree-diff, telemetry), ordered result messages/file indexing, auto-verify feedback/blocking.
  - Live todo/goal state stays in repl via accessors (`getTodoList`/`setTodoList`/`setActiveGoal`/`setGoalRow`), so tools like `update_todo` that replace the list during the batch are not overwritten on return (caught by `completion.test.ts`).
  - `src/repl.ts` **3421 → 3275 lines**; `queryLoop` **590 → 439 lines**; `tool-batch.ts` 300 lines; top-level `let` count still 63.
  - Error classification/recovery/backoff remains in `queryLoop` for Phase 5.
- **Phase 5a explicit RuntimeState**:
  - New `src/runtime/state.ts`: `RuntimeState` owns conversation/turn/loop/permission/usage state (history, userInputs, todos, goals, pending peer wakes, abort hooks, query queue, permission mode/cache, token/context accounting, persistent usage/role, auto-learn flags, active agent list).
  - 30 top-level `let` variables + 3 mutable const singletons (`permissionCache`, `conversationHistory`, `userInputs`) migrated; 220 references rewritten via a TypeScript-checker codemod (shorthand properties expanded, `typeof` type query handled).
  - `runtimeState` is the live instance; `createRuntimeState()` / `resetRuntimeState()` give fresh defaults. Top-level `let` **lines 63 → 37** (remaining 37 are bootstrap services/config/connectors + a few flags for Phase 5b).
  - `src/repl.ts` **3275 → 3250 lines**; `queryLoop` unchanged at 439 lines.
  - `runtime-state.test.ts` proves seam mutators write through and resets clear state; mutation covers disconnected permission-mode read.
- **Phase 5b RuntimeState/TurnState completion**:
  - Remaining **50 top-level `let` variables** (bootstrap services/config/connectors, delegates, autonomy timers, registries, tools, debug/inbox/blackboard, etc.) migrated into `RuntimeState`; **top-level `let` lines 37 → 0** (63 → 0 across Phase 5).
  - Key service fields typed (`ToolRegistry`, `ToolExecutor`, `WorkflowRegistry`, `WorkflowEngine`, `SubtaskRegistry`, `SlashParser`, `SkillInstaller`, `JitPermissionManager`, `DebugServer`, `Blackboard`, `AgentContract[]`, `groups.Membership`); 458 references rewritten by the checker codemod.
  - Per-turn `finishRequested/finishSummary/finishStatus/verifyFailures/verifyStepKey` moved into explicit `TurnState` (`createTurnState()`), shared by queryLoop and tool-batch; `finish_task` control state no longer passed as 5 loose fields.
  - `src/repl.ts` **3250 → 3212 lines**; `queryLoop` **439 → 426 lines**; `runtime/state.ts` 240 lines; top-level `let` 0.
  - Remaining: incremental reset helpers (`resetHistory`/`resetAutonomyState`/`resetAskState`…) kept for test compatibility; error classification/recovery still in queryLoop.
- **Phase 6 slash-command split** (behavior-preserving):
  - `src/cli/slash/` domain modules (7 files, 547 lines): `sessions.ts` (help/clear/exit, sessions/session/checkpoint/fork/rewind/history/tasks), `memory.ts` (memory/skills/install), `coordination.ts` (instances/groups/group-sync/send), `workflows.ts` (resume/recipe/dynamic workflow fallback/unknown suggestion), `runtime.ts` (switch/diff/sandbox/metrics/debug), `index.ts` dispatcher, `context.ts` types.
  - `repl.ts` `slash()` is now only parse + `dispatchSlash()` with injected log/colors/state/telemetry/callbacks; output ordering and `/session` disabled behavior preserved.
  - `src/repl.ts` **3212 → 2897 lines**; `queryLoop` unchanged at 426 lines; top-level `let` 0.
  - `slash-commands.test.ts` covers handler dispatch across all domains; `session-switch-disabled` still passes through the new dispatcher.
- **Coverage gates extended** to the 6 slash modules plus runtime modules (19 modules total); mutation checks remain 11 (finish_task/TurnState/runtime-state/tool-batch/prompt/model-call/provider/config/redact/write).

### Verification

- `tests2`：436 tests / 424 pass / 12 skip / 0 fail；`tests/`：15/15；`tsc --noEmit` 通过；`test:soak` 通过（120 turns + 20 group cycles）。
- Coverage (v1.3.0): 77.10% lines / 75.00% branches / 73.68% functions；`runtime/prompt.ts` 99.14/82.72/100；`runtime/post-turn.ts` 99.15/86.11/100；`runtime/model-call.ts` 100/88.23/100；`runtime/tool-batch.ts` 93.55/71.27/100；`runtime/state.ts` 100/100/100；`cli/slash/index.ts` 100/89.65/100；`repl.ts` 60.78/67.78/61.36 (moved-out lines; trend only).
- `npm run test:mutation`: 11/11 mutants killed.
- **Released as v1.3.0**: Phases 2–6 are internal refactoring with no behavior change; upgrade from v1.2.1 is behavior-compatible.

## [1.2.1] — 2026-12-19

### Security / hardening

- **`/switch` idle TTL**: the local config server now auto-closes after 30 minutes of inactivity (`ORBLOOP_SWITCH_TTL_MS`, min 1000ms; activity resets the timer). `/switch` prints the auto-close notice. A closed server requires re-running `/switch` for a fresh token/port.
- **Env write API removed from `/switch`**: `POST /api/config` no longer modifies `.env`; non-empty `envVars` are rejected before any config write (legacy empty `envVars: {}` is tolerated). `GET /api/env` remains presence-only, and the dashboard no longer sends `envVars`. Edit `.env` manually and restart to change API keys.
- **`write` content cap**: `orbloop:write` now enforces the same 8MB cap as read/edit, including append (`existing + appended`), and rejects non-string content. Oversized writes do not create/modify files.
- **Truthfulness cleanup**: removed the non-existent `orbloop:cat` from README, Responder allowlist and autonomous-tool lists; also removed README rows for unimplemented `orbloop:test`/`lint`/`format`/`build`/`mcp`. Added a consistency test that fails if README/allowlist advertise unregistered tools.

### Added / tooling

- **Per-module coverage gates** (`scripts/check-coverage.mjs`): 8 security/protocol modules have minimum line/branch/function thresholds; `npm run test:coverage` now runs c8 then the gate. `repl.ts` remains a tracked trend, not a hard gate.
- **Re-runnable security mutation checks** (`scripts/security-mutation-check.mjs`, `npm run test:mutation`): config auth, provider signal, bypass policy, redact capture and write cap mutants; each must be killed by its suite, and source is restored in `finally`. Nightly runs it after coverage.
- **Permission-mode operational truth**: documented that `defaultMode` is read at startup and requires restart; the config-watcher message now says "Config changed on disk (restart to apply)" instead of implying live reload.

### Breaking / Upgrade notes

- `POST /api/config` no longer accepts env changes; scripts that used `envVars` must edit `.env` directly.
- `/switch` closes after 30 min idle; re-run `/switch` if the dashboard is no longer reachable.
- `orbloop:write` rejects content >8MB (and appends that would exceed 8MB); tune `ORBLOOP_MAX_TEXT_FILE_BYTES` if needed.
- `orbloop:cat` was never implemented; references/docs are removed (no runtime behavior to migrate).

### Verification

- `tests2`：404 tests / 392 pass / 12 skip / 0 fail；`tests/`：15/15；`tsc --noEmit` 通过；`test:soak` 通过（120 turns + 20 group cycles）。
- Coverage baseline (2026-12-19): 75.26% lines / 74.38% branches / 72.80% functions；8 个 per-module gates 全部通过（`config-server.ts` 98.32/75.47/93.33、`permission-mode.ts` 100/94.73/100、`auto-receipt.ts` 100/91.66/100、`session-gc.ts` 96.32/77.67/100、`resume.ts` 97.31/77.5/100、`message-sanitize.ts` 95.65/83.33/100、`transcript-io.ts` 85.06/69.23/100、`openai-provider.ts` 81.27/70.76/88.88）。
- `npm run test:mutation`：5/5 mutants killed。
- New tests: `tool-allowlist-consistency`, `coverage-gates`; extended `file-tool-limits` (write/append) and `config-server-security` (TTL, env rejection).

## [1.2.0] — 2026-12-19

### Security

- **`/switch` config server lockdown**: binds `127.0.0.1` only; per-launch random token in the printed URL; root and APIs require Bearer/cookie/query token; Host + Origin allowlists block DNS rebinding and cross-site writes; config POST body capped at 64KB; unknown routes 404; no wildcard CORS; config/env writes are atomic (0600).
- **No secret values over `/api/env`**: returns only key-presence (`{KEY: true}`); env writes validate names/values, cap size/count, never contain newlines, and never overwrite existing keys.
- **File tools bounded**: `read` and `edit` reject text files larger than **8MB** (`ORBLOOP_MAX_TEXT_FILE_BYTES`, min 512) before loading; read output is truncated even for ≤200-line long-line files; redaction runs only on bounded output and covers quoted/unquoted API keys, `sk-…`, `ghp_…`, Bearer tokens. `edit(mode=whole)` no longer reads the old file before replacing it.

### Added

- **`permissions.defaultMode` now has real behavior**: `ask` (prompt), `accept-edits` (auto-allow write/edit/mkdir only), `bypass` (auto-allow permission prompts; system-path blocks, dangerous-command classification and group/autonomy gates still apply). `ORBLOOP_PERMISSION_MODE` / `config.yaml` are wired at bootstrap; mode switch clears the permission cache. Added `src/security/permission-mode.ts` + runtime matrix tests.
- **Abort propagation**: `OpenAiProvider` passes `params.signal` to the SDK request options; queryLoop treats both thrown `AbortError`/`APIUserAbortError` and cleanly-ended aborted streams as interrupts (no retry/tool execution), so Ctrl+C and the 30s/45s helper timeouts actually cancel the request.
- **Coverage baseline tooling**: `npm run test:coverage` (c8 over full `tests2`, output in `coverage/`), nightly artifact upload. Baseline: **75.31% lines / 74.46% branches / 72.84% functions** (`repl.ts` 61.09% line tracked as a refactor target, not a gate). The new bootstrap E2E probe also exercises `bootstrap()` in a child process, so the baseline now includes that path.
- **Incremental refactor start**: pure `planAutoReceipt` extracted to `src/coordination/auto-receipt.ts` (queryLoop only executes the plan); plan for further prompt/finish/model-call/tool-batch/state extraction in `docs/repl-refactor-plan.md`.
- **Permission-mode E2E + hard-guard verification**: real `bootstrap()` + `ConfigLoader`/env → permission prepass tests (`permission-mode-bootstrap.test.ts`), plus a bypass-vs-hard-guard test proving system-path writes stay blocked and dangerous bash still classifies dangerous. Mutation check: 4/4 mutants killed (config-server auth, provider signal, bypass policy, redact capture fix).
- **Nightly coverage verified**: run `50467386604` passed `test:coverage` and uploaded `coverage-report-nightly` (plus soak reports).
- P0/P1 adversarial suites remain part of the default `tests2` run (398 tests).

### Fixed

- Ctrl+C / timeout abort was a no-op because the SDK call ignored the signal; in-flight LLM streams now cancel.
- `read`/`edit` could load a 1GB file into memory and run three global regexes over it; now stat-gated at 8MB, output capped, and redaction is bounded.
- `redact` lost key names (`$1` with a non-capturing group produced literal `$1`) and missed unquoted `.env`/`sk-proj-…`/Bearer forms; fixed and tested.
- `permissions.defaultMode: bypass/accept-edits` were parsed/tested but ignored by `askPermission`; now implemented with tests for both modes and hard-guard boundaries.
- Update-check hardcoded `v1.0.0`, causing false "update available" after the `v1.1.0` release; now compares against `VERSION`.

### Breaking / Upgrade notes

- **`/api/env`** now returns `{KEY: true}` presence only; it no longer returns values. The `/switch` UI was updated accordingly (it only used presence for warnings).
- **`/switch`** now prints a tokenized `http://127.0.0.1:<port>/?token=…` URL; opening the bare `/` returns 401. Scripts calling `/api/config` must send `Authorization: Bearer <token>` (or use the cookie from the tokenized page).
- **`read`/`edit`** now reject files >8MB with a clear error; huge logs must be inspected via `grep`/`bash`. Set `ORBLOOP_MAX_TEXT_FILE_BYTES` to tune.
- **Permission modes now take effect**: `bypass` really skips permission prompts (hard guards still apply); `accept-edits` auto-allows edit tools. Review any existing config that relied on the old ignored behavior.
- `permissions.defaultMode` docs are now in README; current default remains `ask`.

### Verification

- `tests2`：398 tests / 386 pass / 12 skip / 0 fail；`tests/`：15/15；`tsc --noEmit` 通过；`test:soak` 通过（120 turns + 20 group cycles）。
- Coverage baseline (2026-12-19): 75.31% lines / 74.46% branches / 72.84% functions; `repl.ts` 61.09% / 65.96% / 60.76%; full per-module numbers in `tests2/README.md`.
- New suites: `config-server-security`, `abort-signal`, `file-tool-limits`, `permission-mode`, `permission-mode-bootstrap`; auto-receipt planner unit tests; nightly run `50467386604` uploaded `coverage-report-nightly` (21.4MB) and both soak reports.
- Mutation check (2026-12-19): config-server auth bypass, provider signal drop, bypass policy ignored, redact key-name regression — all 4 killed by their suites.

## [1.1.0] — 2026-12-19

### Added

- **Multi-instance loop guards**: a member (or ungrouped agent) woken only by a peer's `result` no longer auto-ACKs it, breaking the member↔member result ping-pong; `task`/`question` wakes keep auto-receipt and the lead still replies with a non-waking `status`. `ask` now has a per-turn budget (4 total / 2 per target) that resets at every `queryLoop` start; exact duplicates are still suppressed for 2 minutes and do not consume the budget.
- **3-member group soak**: `soak-groups.ts` now runs lead + member A + member B with a member→member task/result cross-check, asserting exactly 3 turns/cycle, zero drain turns (no result ACK ping-pong), ledger accounting, and prune only keeping A's unread status (14 checks).
- **Bounded transcript replay**: large `transcript.jsonl` files are replayed from a line-aligned tail window (default 4MB, `ORBLOOP_TRANSCRIPT_TAIL_BYTES`) instead of loading the whole file. `resume` reports `Transcript truncated: …` and prepends a `[Transcript truncated: …]` system marker; task-tree rebuilds set `transcriptTruncated`/`transcriptOmittedBytes`. `readTranscriptSummary` shares the 2MB/128KB threshold constants from `src/session/transcript-io.ts`.
- **Session GC / checkpoint retention**: new `garbageCollection` policy (sweep interval, `sessionRetentionDays`, `keepRecentSessions`, `maxTotalSessionBytes`, `pruneCheckpointsKeep`, `trashRetentionHours`). Inactive sessions beyond the keep-recent floor move to `sessions/.trash` (age or total-size), trash expires after TTL, checkpoints beyond the keep count are pruned for inactive/oversized sessions, and `storage.maxSessionSizeBytes` triggers checkpoint pruning + `SESSION_GC` oversized warnings (never active-transcript truncation). Current/live/recently-exited sessions are protected.
- **Cross-instance telemetry**: each instance writes `instances/<sessionId>/metrics.json` (atomic, counters + bounded latency samples; no audit payloads) every 10s, at turn end, and on exit. `/api/metrics` now returns an aggregate view: self in-memory + live instances, stale/exited listed separately, `?includeStale=1`, and `?scope=self` for the legacy flat shape. Percentiles are recomputed from merged samples; rates from summed numerators/denominators. Dead snapshots are pruned after 24h without touching inbox files.
- **P0 adversarial group tests**: protocol contract in `docs/group-protocol-contract.md`, real-group fixture/isolation harness (`tests2/helpers/group-harness.ts`), real-group auto-receipt matrix, and a real inbox → `autonomyTick` → runner → `queryLoop` path (legacy no-kind, question, ask/reply exclusion, lead status). Mutation checks: disabling the member-result guard makes 6 tests + 8 soak checks fail; disabling the ask budget gate makes 2 tests fail.
- **P1 transcript/GC adversarial tests**: contract in `docs/transcript-gc-contract.md`; tail-window line-boundary / UTF-8 / CRLF / exact-threshold / append tests; resume orphan and unresolved tool_call tests at TOOL_CALL/TOOL_RESULT boundaries; GC destructive-path tests for corrupt heartbeat, foreign dirs/links, trash name collisions, idempotent second pass, future mtimes, move-time trash TTL and run-state non-pinning.

### Fixed

- Failed `ask` sends no longer open the 2-minute duplicate-suppression window or consume ask budget; a transient write failure is immediately retryable (P0 adversarial finding).
- Bounded transcript replay keeps the first complete line when the tail window starts exactly after a newline (previously it skipped one extra line; `omittedBytes` is now exact).
- `resumeSession` returns self-consistent history from a truncated tail: orphan `TOOL_RESULT` messages and unresolved assistant `tool_calls` are stripped via the shared `sanitizeMessages` helper (also used by the live loop), instead of relying on the REPL sanitizer.
- Session-GC trash TTL now counts from the **move time**: an old session moved to `.trash` keeps its full `trashRetentionHours` recovery window instead of inheriting the session's ancient directory mtime and being deleted on the next sweep.
- A present-but-unreadable `instances/<id>.json` heartbeat protects that session from GC conservatively; a valid old `exited` record does not.

### Changed

- `garbageCollection` config now describes the real session/metrics maintenance sweep; the previously dead agent-lifecycle placeholder fields (`terminatedRetentionMinutes`, `archivedRetentionDays`) were removed (extra keys in old YAML are ignored).
- `prompt-budget` is now wired into the dynamic context block: hard total cap (default 6000 chars, `ORBLOOP_DYNAMIC_PROMPT_BUDGET`), priority order group/inbox → resume → subtasks → memory → skills → failures → recent, visible truncation mark, and newest-20 inbox surfacing with an explicit omitted count. `prefix-stability` still holds (dynamic block stays after history).
- Dead-code cleanup: removed `ContextAssembler` and `KeywordRetriever` (never wired; superseded by the stable-prefix prompt and `MemoryStorage.query`). `MemoryRetriever` interface remains for a future semantic implementation.

### Breaking / Upgrade notes

- **`/api/metrics` default shape changed**: it now returns the cross-instance aggregate view (`self`, `aggregate`, `instances`). Scripts expecting the old flat `TelemetryMetrics` must use `/api/metrics?scope=self` (or read `self.metrics`). `?includeStale=1` opts stale/exited instances into the aggregate.
- **`garbageCollection` config redefined**: `terminatedRetentionMinutes` / `archivedRetentionDays` are gone (extra keys in old YAML are ignored). New fields: `sweepIntervalMinutes` (60), `sessionRetentionDays` (30), `keepRecentSessions` (20), `maxTotalSessionBytes` (2GB), `pruneCheckpointsKeep` (10), `trashRetentionHours` (24).
- **Session GC is enabled by default**: on startup and each sweep, inactive sessions beyond the newest 20 that are older than 30 days (or beyond the 2GB sessions budget) move to `sessions/.trash/<id>-<time>` and are deleted after 24h. Current/live/recently-exited sessions and corrupt-heartbeat sessions are protected. Set `sessionRetentionDays: 0` and `maxTotalSessionBytes: 0` to disable session eviction; set `pruneCheckpointsKeep: -1` to disable checkpoint pruning. Recovery within 24h is a manual move back from `.trash/` (no CLI restore yet). Upgrading users should back up `~/.orbloop/sessions` or adjust these values before first launch.
- **`TranscriptReader.readAll()` is bounded**: for transcripts >4MB it replays only a line-aligned tail window (`ORBLOOP_TRANSCRIPT_TAIL_BYTES`, default 4MB); earlier history is omitted with a `Transcript truncated: …` warning + system marker. Callers that truly need more can call `readBounded({ maxBytes })` with a larger explicit window; full-file loading is no longer automatic.
- **Dynamic prompt budget**: post-history dynamic context is hard-capped at 6000 chars (`ORBLOOP_DYNAMIC_PROMPT_BUDGET`); lower-priority sections may be truncated with `…[已截断]` and older inbox messages beyond the newest 20 are explicitly reported as omitted.
- **`ask` per-turn budget**: at most 4 asks per turn and 2 per target; over-limit returns an error. Exact duplicate questions are still suppressed for 2 minutes.
- **Member auto-receipt change**: a member/ungrouped agent woken only by a peer's `result` no longer auto-ACKs it (the turn still runs and is ledgered); `task`/`question` wakes keep auto-receipt, and the lead still replies with a non-waking `status`.
- **`ContextAssembler` / `KeywordRetriever` removed**: never wired into the runtime; their tests were removed. `MemoryRetriever` interface remains.
- **`maxSessionSizeBytes` is a warning/checkpoint-pruning threshold**, not a delete/truncate trigger: the active transcript is never cut; full transcript segment rotation is still deferred.

### Removed

- `src/context/assembler.ts`, `tests2/assembler.test.ts`, `tests/assembler.test.ts`
- `src/memory/retriever.ts`, `tests2/memory-retriever.test.ts`

### Verification

- `tests2`：377 tests / 365 pass / 12 skip / 0 fail；`tests/`：15/15；`tsc --noEmit` 通过；`test:soak` 通过。
- Adversarial: P0 group contract/matrix/real `autonomyTick` path + P1 transcript boundary/GC destructive tests; mutation checks (member-result guard removed → 6 tests + 8 soak checks fail; ask budget gate removed → 2 tests fail; each P1 fix has a failing boundary/destructive test when reverted).
- Soak: loop 120 turns (12 checks) + 3-member group 20 cycles / 60 turns (14 checks); nightly 500 turns + 50 group cycles.

## [1.0.0] — 2026-12-15

首个带 tag 的稳定版本（P0–P6 + 收尾批次 A2–B4）。核心方向：稳定前缀/可恢复会话、多实例组协议、记忆迁移、可观测性与长跑回归。**本次不包含桌面端**（核心-only）。

### Added

- **P2 多实例组协议**
  - 消息 `kind`：`task` / `result` / `question` 唤醒；`status` / `chat` 不唤醒；`chat` 进 prompt 前丢弃；旧消息默认 `task`。
  - 自动回执：lead 回 `status`、member 回 `result`；member 被非 lead 的 peer 叫醒时自动 CC lead。
  - `orbloop:group_report`（仅 lead）作为轮次收口；成员空闲但未汇报时只发一次 `[FINALIZE]` 提醒。
  - 组级预算：`onMessageCooldownSec`、`maxTurnsPerHour`、`maxTokensPerHour`；跨实例共享 `groups/<id>/autonomy-spend.jsonl`；ask 同问题 2 分钟去重。
- **P3 记忆**
  - `/memory migrate` 默认 dry-run，`--apply` 拆分 legacy 共享事实并写 tombstone；`--rollback [backup]` 恢复旧文件、清理已迁移 session 事实与 tombstone。
  - 并发迁移合并磁盘 tombstone，target 预存同 id 也会 tombstone；写 target 与正常 flush 共用锁。
  - `query()` 只返回关键词命中的记忆，不再用 recency/confidence 填 top-K。
- **P4 任务状态**
  - `session-state.json` 持久化 goal / todos / tasks；`plan_tasks`、`update_todo` 每次变更静默保存。
  - `orbloop resume` 后 goal 归属当前 session；`finish_task` 清 plan/task table/active goal；`status="blocked"` 记录 `TASK_BLOCKED`。
  - auto-verify 连续两次失败取消当前 step 并记录 `AUTO_VERIFY_BLOCKED`。
- **P5-lite 技能**
  - `load_skill` 20k 分页 + `offset`/`limit`；load_skill 专用 30k 输出上限（其他工具仍 8k）。
  - `SkillInstaller` 可注入 fetcher；失败不写 stub、空目录重试、API 失败回退 raw；`/skills` 报告无效目录。
  - `SkillRegistry` 冲突决策可测试，import watcher 提供 `close()`。
- **P6 观测 / 长跑**
  - 真实 `TelemetryCollector`：LLM/token/cache、工具成功率/延迟、压缩、错误、audit ring；`/metrics` 与 `/debug` API。
  - `tests2/soak-loop.ts`：真 `queryLoop` + 真实 `TranscriptWriter` + `resumeSession`；`tests2/soak-groups.ts`：lead/member 多轮组协议。
  - `npm run test:soak` 同时跑两者；CI 60 turns + 20 cycles，nightly 500 turns + 50 cycles。
- **会话**
  - `orbloop continue <id>`：重启后复用同一 sessionId（transcript / per-session memory / goal / group / usage），live 实例占用时拒绝。
  - `orbloop resume <id>` 保留“旧历史进新 session（fork）”语义；`/fork` 补写 transcript。
  - `subtasks-security.test.ts`（原 `p1.test.ts`）与新 `continue`/disable 回归。
- **发布工程**
  - `src/version.ts` 统一运行时版本；`CHANGELOG.md`；`v1.0.0` tag。

### Changed

- **BREAKING**：`/session <id>` 进程内切换禁用（旧实现会把 target 历史写进当前 session 并污染保存）；改用 `orbloop continue <id>`（同 session）或 `orbloop resume <id>`（新 session）。`/session` 无参仍列会话。
- **BREAKING**：`load_skill` 超长内容改为分页；需要按输出中的 `offset` 继续读取，而不是一次拿全。
- `/memory migrate --apply` 迁移后 legacy 事实由 tombstone 隐藏；global/裸 project 仍共享。
- debug dashboard 根路径也需 token（`/?token=...`），不再有 wildcard CORS。
- 组预算默认值：10s 冷却 / 30 turns/h / 200k tokens/h；账本每小时或超 32KB 自动压缩。
- 消息、记忆与审计文件加入保留策略：已读 inbox 7 天清理；组账本保留滚动一小时。

### Fixed

- P0：每轮历史重复写入、目标被 40 条 FIFO 冲掉、任务未完成就停止、记忆跨 session 串台、技能安装静默写 stub/发现失败。
- P1：压缩层顺序 L1→L3→L4→L5→L2；触发线为窗口 85%；pinned 摘要/目标在裁剪后保留。
- P1.5：`thinking` 显式 `auto/disabled/enabled`，tool-less 调用也能真正关闭思考（宿主/模型支持范围内）。
- P4 resume 后 goal 被首轮清空（`activeGoalSession` 归属旧 session）。
- 迁移并发时旧 tombstone 被覆盖；target 预存 id 未 tombstone 导致 legacy 复活。
- 500 轮 soak 中 L5 摘要器复用脚本化 provider 导致相位错乱（测试夹具问题，已隔离）。
- debug dashboard 未鉴权/未转义数据（见 Security）。
- `/fork` 未写 transcript 且指向 `resume`，重开为空聊天。

### Security

- debug server：全路由 bearer/query token 鉴权；根页面数据转义；无 wildcard CORS；token 使用 `crypto.randomBytes` 并 0600 持久化。
- 工作区写门禁、系统路径硬阻断、注入守卫、subtask worker 工具授权继续由既有测试覆盖；本次新增 worker/autonomous 对 `finish_task` 等控制工具的排除测试。

### Upgrade notes

1. `/session <id>` → 退出后 `orbloop continue <id>`；需要 fork 时用 `orbloop resume <id>`。
2. 旧 debug 书签请改为启动时打印的 `/?token=...`。
3. 长技能请按 `load_skill` 返回的下一 offset 继续读。
4. 若曾手改 `group.yaml` 的 `autonomy`，新字段会被保留，patch 不会清除未提供字段。
5. 迁移回滚无法区分“迁移前 target 已有同 id”与“迁移后编辑过该 id”；复杂场景请先备份。

### Verification

- `tests2`：340 tests / 328 pass / 12 skip / 0 fail；`tests/`：18/18；`tsc --noEmit` 通过。
- soak：120 turns + 20 group cycles 通过；500 turns 本地通过（transcript 3,588 行 / 1.39MB → resume 2,000 msgs，heap +14.4MB，0 错误）。
- CI：Windows runner（产品 Windows 优先），typecheck + legacy + tests2 + 60 turns/20 cycles soak；nightly 500/50；两份 soak 报告上传 artifact。
