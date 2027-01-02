# OrbLoop

一个跑在终端里的 AI agent，附带一个本地监督窗口：读代码、跑命令、改文件，每一步都可审、可停、可回滚。

CLI-native AI agent with full terminal integration. Built with TypeScript, runs on Node.js 22+.

## 安全边界（先读） / Security boundary — read first

> [!WARNING]
> **这是可信本地工具，不是沙箱。This is a trusted local tool, not a sandbox.** OrbLoop 以你的用户权限运行在真实终端、真实文件系统和真实网络上；它能读写工作区外文件（经询问）、执行 shell、访问网络。只读/写路径检查、危险命令分类、提示注入标记与审批都是**提示与护栏，不是操作系统级边界**。

- **`permissionMode=bypass` 等于把本机交出去。** 它自动放行所有危险工具询问；虽然系统路径保护、危险命令分类、组/自治门禁仍在，但这些不是安全沙箱，无法阻止有权限的 shell/写入/网络操作。只在你完全信任输入、模型、工具链与 MCP server 时使用 bypass。
- **无人值守 / 外部输入**（WeChat、群聊 peer、第三方 MCP server、网页/外部文件、不可信仓库、其他模型）**必须**使用下面至少一条硬隔离路径，不能只依赖 permission mode 或 `sanitizeExternal`：
  1. **容器 / VM 运行（真正的 OS 边界）**：把整个 OrbLoop 进程、它启动的 shell、工作区一起放进一次性容器或 VM；只挂载预期的工作目录，不挂宿主 Docker socket、SSH key、浏览器配置、完整 home 目录；API key 用环境变量注入；限制网络与资源；用完销毁。边界由容器/VM 提供，OrbLoop 自身**不**提供 OS sandbox。示例（在 Linux/WSL2 或支持 Docker 的 host 上）：
     ```bash
     docker run --rm -it --network bridge \
       -v "$PWD:/app" -v "$PWD/workspace:/workspace" -w /app \
       -e DEEPSEEK_API_KEY -e ORBLOOP_DATA_HOME=/workspace/.orbloop \
       node:22-bookworm bash -lc 'npm ci && npx tsx src/repl.ts'
     ```
     也可用 Podman / 专用 VM / 云开发容器；不要挂载宿主凭据或 Docker socket，不要把不可信任务直接跑在开发机上。容器本身未纳入本仓库 CI 的自动化构建验证（需按你的运行时另行验证镜像与挂载）。
  2. **只读工具集（模型工具面的硬开关）**：启动时设置 `ORBLOOP_READ_ONLY=1`（CLI 或桌面 engine 子进程环境均可；写在 `.env` 中也可，bootstrap 加载后首次工具检查即生效）。此时模型可见的 schema 与 `ToolExecutor` 中央检查都只允许：`read / ls / search / grep / find / view / time / memory / load_skill / webfetch / websearch`；`bash / write / edit / rm / mkdir / docker / db / curl / github / delegate / save_memory` 等**不可见也不可执行**，即使 `bypass` 也不能放行非 allowlist 工具。该锁是**单向**的：运行期 allowlist 只能继续收窄，`clearHeadlessToolAllowlist()` 不会解除环境锁；WeChat 只能通过 `npm run wechat` 的独立只读入口运行（bootstrap 前安装 one-way base；bootstrap 失败/畸形不会重新打开工具面；CLI/desktop 不再内联启动 WeChat）；`wechat/headless-policy.ts` 只是 canonical `READ_ONLY_TOOL_FQNS` 的 facade（同一对象，无独立列表）。注意：该开关只约束**模型工具调用**；会话落盘、记忆提取、transcript 与桌面 engine 控制协议仍会写本地数据，因此面向不可信输入时优先用容器/VM，只读模式作为第二层。
- **防御纵深不是边界**：MCP 输出/描述与 peer inbox 已经过 `sanitizeExternal` / `[UNTRUSTED]` 包装，外部文件、网页、WeChat、GitHub 输出也有标记与注入告警；这些降低被提示注入的概率，但**不能**替代容器/VM 或只读工具集。
- **最小权限操作**：默认 `ask` 模式；`accept-edits` 只自动允许编辑工具；`bypass` 仅用于可信本机任务。不要把 API key、SSH key、云凭据或生产数据库放进与不可信任务相同的进程/容器。
- **代理凭据不交给子进程（防御纵深，不是沙箱）**：`shellEnv()` 只按变量名剥 `*_API_KEY/*_TOKEN/*_SECRET/*_PASSWORD`，而代理凭据是写在**值**里的（`HTTPS_PROXY=http://user:pass@host:port`）。现在启动任何子进程前，`*_PROXY` 类变量（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及小写、`*_PROXY` 后缀）都会去掉 `user:pass@`，子进程只拿到 `scheme://host:port`；覆盖 bash/`git`/`docker`/`curl`/MCP stdio server/`cloudflared`/`icacls` 等本仓库全部 spawn 点，默认开启、没有关闭开关，其它环境变量一个不动。代理 URL 出现在**错误文案、错误分类提示（`原文：`/`当前接口地址：`）、transcript 事件、ui-log 落盘、工具输出**时，凭据一律脱成 `***@host:port`（定长占位，不泄露原值长度）。**代价（取舍，不是 bug）**：已认证代理下，bash 里的 `curl` 因为拿不到凭据会直接收到 **407**；需要凭据就在那条命令里自己写明（`curl --proxy http://user:pass@host:port …`）或把它放进该命令自己的配置。**边界**：这是纵深防御——子进程仍可从磁盘、从自己的配置、或从不以 `PROXY` 结尾的变量读到凭据，所以它**不能**替代容器/VM。覆盖范围是 `src/` 里所有 spawn 点；`bin/orbloop.js` 与 `desktop/*.mjs` 启动的 engine 子进程属于**应用自身**（与父进程同一信任域，需要完整 env），不在本规则内。

- **`git` 只做可见性，不拦、不回滚。** bash 的路径门按子命令读 `git`：会丢弃未提交改动的命令（`git restore <path>`，只 `--staged`/`-S` 时除外；`git checkout <path>`/`-f`，含 `--ours`/`--theirs` 与 `<起点> <路径>` 两个操作数；`git switch -f`/`--force`/`--discard-changes`；`git reset --hard`，含 `git -C . reset --hard`、`git --no-pager reset --hard`、`git -c k=v reset --hard` 这类全局选项前缀）**只加一行提示**，不拒绝、不改写意图；`git rm`（不带 `--cached`，含 `-f`）交给删除门，**pathspec 与 `rm` 的操作数走同一套判读**：通配符按静态前缀与受保护名判（`git rm -r ./*`、`git rm -r '*'`、`git rm -r '*.ts'` 在根上按工作区根拒 —— git 的 pathspec `*` 连 `/` 一起匹配，`*.ts` 会删到 `src/deep.ts`；`git rm -r .git/*`、`git rm -r node_modules/*`、`git rm -r 'src/*.tmp'` 分别按受保护名 / 需单独确认判），删具体路径 → 放行；`-C`/`--work-tree` 按出现顺序累积（`git -C a -C b rm -r .` 的基准是 `a/b`）；`git rm --pathspec-from-file`（含 `--pathspec-file-nul`）命令行上没有目标，输出第一行是 `[delete-gate: 本次删除未被验证 …]`，`git restore`/`git checkout` 带同一选项照旧出那条可见性提示；`git rm --cached`、`git restore --staged`、`git reset --mixed`/`--soft`、不带强制的 `git switch`、`git status` 不提示。bash 的 before-after 快照是**可见性 / 文件变更记录**：只存 stat（path / size / mtime / birthtime）与变更清单、没有文件内容，所以被覆盖的未提交改动**不能**用它恢复。

- **WeChat 是独立只读入口**：`npm run wechat`（`src/wechat-bot.ts`）在 bootstrap 前安装 one-way 只读 base 并走 shared-runtime；**必须**提供 `WECHAT_TOKEN`、`WECHAT_CORP_ID`、`WECHAT_ENCODING_AES_KEY`（43 字符；缺失/非法 fail-closed，无默认密钥）。CLI/desktop **不会**内联自动启动 WeChat。GET/POST 回调都校验 `msg_signature` + 5 分钟时间窗，重复签名会被去重；服务默认只监听 `127.0.0.1`（`WECHAT_BIND_HOST` 才显式放开）。仅设置 `WECHAT_CORP_ID` + `WECHAT_TOKEN` 后运行 `orbloop` 只会打印提示，不会在可写 queryLoop 上起服务。`ORBLOOP_WECHAT_TUNNEL=0` 可关闭自动 Cloudflare tunnel；公网回调仍需容器/VM 层面的隔离。

### 非生产推荐 / Experimental (not production-recommended)

以下子系统仍处于“能用 / 持续接入中”，**不建议直接用于无人值守或对外生产**；若必须使用，请放进容器/VM + 只读工具集，并仅接入可信来源。详细覆盖率与接线测试缺口见 [docs/security-audit-2026-12-20.md](docs/security-audit-2026-12-20.md) 与 [tests2/README.md](tests2/README.md)：

| 子系统 | 状态 / 已知缺口 | 建议 |
|---|---|---|
| **WeChat Work 全链路**（[server.ts](src/wechat/server.ts) HTTP 回调/加解密/被动回复、[api-client.ts](src/wechat/api-client.ts) token/media/发送、Cloudflare tunnel） | 仅核心 shared-runtime / headless-policy / wechat-shared E2E 与 v1.25.4 的 HTTP 回调测试（含坏签名/过期/重放）覆盖较高；api-client 仍仅 import 覆盖、依赖真实凭据/公网回调 | 只读 allowlist + 容器/VM；仅接可信企微应用；把回调公网暴露视为外部输入 |
| **MCP 第三方 server**（[mcp/client.ts](src/mcp/client.ts)、[mcp/policy.ts](src/mcp/policy.ts)） | stdio 接线与策略已有测试，但任意第三方 server 的协议/行为不可控；输出已净化 + 8KB 分页取回，但非边界 | 只接可信 server；非 trusted server 保持需审批；在容器内运行；用只读工具集 |
| **Skills 适配器**（[skills/adapters/openclaw.ts](src/skills/adapters/openclaw.ts)、[skills/adapters/claude-code.ts](src/skills/adapters/claude-code.ts)、[skills/adapters/mcp.ts](src/skills/adapters/mcp.ts)） | 适配器多为薄接线、覆盖率偏低；从外部仓库安装技能/插件视为不可信输入 | 只装可信技能；容器内运行；不要把适配器当安全边界 |
| **Recipes 自动学习**（[recipes/auto-learn.ts](src/recipes/auto-learn.ts)、[recipes/session-learn.ts](src/recipes/session-learn.ts)、[recipes/recipe-save.ts](src/recipes/recipe-save.ts)） | 自动生成/更新的 workflow 属于模型产物；session-learn 覆盖低、默认关闭/按需启用 | 人工审查生成的 recipe；不要让其自动执行写入/外发步骤；生产环境关闭自动学习 |


## Privacy & data flow

先分清两份清单：**什么只留在本机**，**什么按设计一定会出去**。每一行都能在代码里对上，不是营销话术。

| 数据 / 行为 | 落在哪里 | 出网？ | 代码依据 |
|---|---|---|---|
| agent 进程、工具执行（read/grep/edit/bash…） | 本机同一个 Node 进程内 | 否 | 工具由本地 [`ToolExecutor`](src/tools/executor.ts#L13) 执行，没有中转服务 |
| 会话 / transcript / 记忆 / 运行状态 | `~/.orbloop`（`ORBLOOP_DATA_HOME` 可改） | 否 | [data-home.ts](src/data-home.ts) |
| 项目索引缓存 | `<项目>/.orbloop/index/project.json` | 否 | [indexer.ts](src/project/indexer.ts#L42) |
| 账号 / 登录态 / 设备标识 | 不存在 | — | 没有登录流程，也不生成设备 ID |
| **模型推理：prompt + 历史 + 工具输出** | 你自己配置的 provider | **是（设计必需）** | [openai-provider.ts](src/llm/openai-provider.ts#L39-L45) |
| provider 余额查询 | `{baseUrl}/user/balance` | 是，仅当客户端发 `balance` 命令 | [balance.ts](src/project/balance.ts#L31) |
| 版本更新检查 | `api.github.com/.../releases/latest` | 是，非 engine 模式启动时 1 次 GET | [repl.ts](src/repl.ts#L1638-L1643) |
| 微信通道 | `qyapi.weixin.qq.com` | 默认**否**，显式启用后是 | [api-client.ts](src/wechat/api-client.ts#L5) |
| `websearch` / `webfetch` | DuckDuckGo / Bing / Google / 目标 URL | 仅模型调用该工具时 | [builtin-tools.ts](src/tools/builtin-tools.ts#L831) |

**必然出网的那一条路，没有本地替代**：CLI 找不到 API key 会直接以退出码 1 结束。请求发往**你自己配置**的 OpenAI 兼容端点（DeepSeek / OpenAI / Moonshot / 硅基流动 / 智谱 / 百炼等，见 `.env.example` 与 `.orbloop/config.yaml` 的 `providers`），请求体里是 prompt、system prompt、对话历史和**工具执行结果**（读到的文件内容、命令输出）—— 模型看不到这些就无法完成任务。没有 OrbLoop 账号体系，也没有 OrbLoop 自己的中转服务器：请求从你的机器直接到 provider。

**更新检查带什么**：该请求不带 token、不带设备 ID、不带自定义 header，只有 Node 默认的 `user-agent: node` 和标准 HTTP 头；GitHub 能看到你的 IP，与任何 HTTP 请求相同。engine 模式（桌面的 engine 子进程）完全跳过这一步。

- **本地优先**：会话、transcript、记忆与运行状态默认在 `~/.orbloop`（或 `ORBLOOP_DATA_HOME`；项目级 `.orbloop` 存放配置/技能），不会因为启动而上传到项目维护者。`.env`、`sessions/` 与编辑器元数据不入库；测试使用临时 home 和脚本化 provider。
- **没有第三方分析/遥测 SDK**：生产依赖只有 `js-yaml`、`openai`、`tsx`（v1.25.14 起不再依赖 `figlet`：banner 是两行文本），`package-lock.json` 的 169 个依赖条目里 posthog / sentry / segment / amplitude / datadog / opentelemetry 全部 0 命中，`src/` 也没有对应上报代码；`/metrics` 与 `/api/metrics` 是本地进程/本地 dataHome 的聚合；CLI 启动时在非 engine 模式下**后台**检查 GitHub Releases 是否有新版本（不阻塞启动，结果只在 idle 状态栏或 `/status` 出现，`ORBLOOP_SKIP_UPDATE_CHECK=1` 完全关闭）。
- **网络外发取决于你启用的能力**：你配置的模型 provider（prompt、工具结果与上下文）、`websearch`/`webfetch`、技能安装/更新（GitHub / raw）、外部 MCP server、WeChat/Cloudflare tunnel（仅在配置后）以及可选通知脚本。不要把这些路径指向你不信任的服务。
- **桌面边界**：桌面 server 只绑定 `127.0.0.1` 并要求每次启动的随机 token；Electron 无远程内容、无 Node integration。页面内容只来自本地 engine 子进程。
- **不要在公开 Issue/PR 中粘贴** API key、`.env`、真实 transcript、会话目录或含个人路径的截图；提交前用 `git diff --cached` 自查。完整报告范围见 [SECURITY.md](SECURITY.md)。

**Current release: v1.25.15 — 反馈包能看见屏幕，停止提示说得清口径.** 纯修复与内部改进，没有新增工具或协议；唯一新增的开关是默认关闭的 `ORBLOOP_UI_LOG=1`（不设置时零行为）。`ORBLOOP_UI_LOG=1` 时把终端真实输出（stdout + stderr，含 ANSI）落到 `data/logs/ui-<sessionId>.log`，单文件 256 KiB 上限、只丢最旧字节，采集脚本可直接收；**落盘前统一脱敏**——`sk-`/`ghp_`/`github_pat_`/`xox*-`/`AKIA`/`Bearer` 等密钥形状换成定长占位，家目录整段前缀归一化为 `<home>`（Windows/`~`/git-bash/WSL 同一结果），终端仍显示明文。本轮停止提示写成 `at step N/M`，pre/post 两种时机分开措辞，并同时报 steps / LLM 回复 / 工具调用三个计数。空响应不再当正常结束：按 `finishReason` + 空正文 + 无工具调用判定，首次即纠偏（max tokens 减半 + `[RECOVERY]` 提示），连续三次中断本轮。`bash` 接上路径门（命令里写明的读写/删除目标走与文件工具同一套判定，受保护段与系统路径拒绝，动态成分只报缺口不宣称覆盖），退出码与管道语义统一口径（probe 的否定答案不再判失败、管道崩溃栈即使 exit 0 也降级、`expectedExitCodes` 只标注不翻转成败）。授权提示写明范围与后果，审计记录触发工具名；提示词声明分节是扫读用的、不是回复模板。详见 [CHANGELOG.md](CHANGELOG.md)。

**Previous release: v1.25.14 — 首屏做减法.** 6 行 ASCII 大字换成 2 行（`◉ OrbLoop v1.25.14` + tagline，版本号弱化跟在品牌名后），启动后留白，再一行弱化状态行 `当前工作区：<中间省略的路径>  ·  <供应商> · <模型>`（权限模式不再出现在首屏，归 `/status`），最后只给一个「试试」（有入口文件 → 解释项目；空目录 → 单文件记账网页）。`◉`/`·` 由程序按控制台能力自动退成 `◆` 或纯文本 `orbloop`，用户不用配。版本检查改成后台发起、只在 idle 状态栏出现（`ORBLOOP_SKIP_UPDATE_CHECK=1` 关闭），`ORBLOOP_NO_BANNER=1` 可隐藏 banner。新增 `/status`（完整工作区路径、模型对、权限模式、工具/技能/文件计数）；移除 `figlet` 依赖。

**Earlier release: v1.25.9 — 运行时引导说人话**（启动不再只打 banner 就进提示符：非 engine 模式固定多打一行 `当前工作区：<绝对路径>`；危险目录给出「先说看到什么 → 原因 → 下一步命令」但**不拦启动**；stdin 不是真终端时说明「输入不会回显」并给出重跑命令；全新会话 + 空目录只提示一次可照抄的示例问法；模型调用失败翻成 402/401/404/429/DNS/拒绝/超时/非 JSON 三段话，原始错误留在缩进行；Windows 启动器先 `chcp 65001` 再拉起子进程）。

**从这里开始：** [安全边界（先读）](#安全边界先读--security-boundary--read-first) · [隐私与数据流](#privacy--data-flow) · [非生产推荐清单](#非生产推荐--experimental-not-production-recommended) · [Quick Start](#quick-start) · [内置工具](#built-in-tools) · [权限模式](#permission-modes--local-config-ui) · [Testing / 维护者](#testing-ci--observability) · [参与贡献](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

```
◉ OrbLoop v1.25.15
local-first coding agent · terminal + desktop
```

> **首屏长这样**（每次启动都有，不做「首次之后自动隐藏」）：banner 两行 → 留白 → 一行弱化状态行 `当前工作区：<中间省略的路径>  ·  <供应商> · <模型>` → 一行「试试」→ 留白 → `◇ You >`。路径太长时只省略中段、最后一级目录始终可见，**完整路径与权限模式（ask / accept-edits / bypass）在 `/status`**，不在首屏。
> 两个开关（都只读环境变量，不写状态文件）：`ORBLOOP_NO_BANNER=1` 隐藏 banner（状态行与「试试」仍打印；没有配置文件键，也就没有「env 与配置谁优先」的问题）；`ORBLOOP_SKIP_UPDATE_CHECK=1` 关闭后台版本检查（默认只在交互终端发起，结果只出现在 idle 状态栏或 `/status`，不打断输入）。控制台不能输出 UTF-8 时 `◉`/`·` 自动降级为 `◆` 或纯文本 `orbloop`，不需要用户配置。

---

## Quick Start

### 普通用户（从 npm 安装）

```bash
# 全局安装（已发布在 npm registry，需要 Node.js >= 22）
npm i -g orbloop
orbloop                      # 在你的项目目录里运行（banner 会显示实际版本）

# 或一次性运行，不全局安装
npx orbloop

# 升级到最新版
npm i -g orbloop@latest
```

首次启动前配置 provider：`export DEEPSEEK_API_KEY=sk-...`（PowerShell：`$env:DEEPSEEK_API_KEY="sk-..."`），或在项目根目录建 `.env`。只要 OpenAI 兼容的接口即可（DeepSeek / OpenAI / 硅基流动 / Moonshot 等，见 `.env.example` 与 `.orbloop/config.yaml` 的 `providers`）。 如果配置了其他 provider（例如 `apiKey: ${OPENAI_API_KEY}`），只需设置它自己的环境变量；`DEEPSEEK_API_KEY` 不再是前置条件。

### 参与开发（源码运行）

```bash
# 1. 克隆仓库
git clone https://github.com/zhi-zhi-z/orbloop.git
cd orbloop

# 2. 安装依赖（跨平台）
npm install
# Windows 也可直接用 install.bat

# 3. 配置 API Key
cp .env.example .env
# 编辑 .env，填入你的 API Key

# 4. 启动（tsx 已是包内依赖）
npx tsx src/repl.ts

# 5. (可选) 把本仓库链接成全局命令
npm link
orbloop
```

**前置条件：** Node.js >= 22.0.0（TypeScript / tsx 由依赖提供，无需单独安装）。

---

## Desktop MVP

```bash
npm run desktop                  # 本地 web 桌面（打开默认浏览器，127.0.0.1 + 每次启动随机 token）
npm run desktop:electron         # Electron 窗口 + 托盘 + 系统通知（需已安装 Electron 二进制）
npm run test:desktop             # 真实 engine 子进程的 bridge/server 集成测试（10 条：8 条 real engine + 2 条静态 spec/renderer；无需 Electron GUI）
npm run desktop:electron -- --workspace "D:/path/to/project"
```

> **`desktop:electron` 的边界**：Electron 在 `devDependencies` 里，**不随 npm 包安装**（不给每次安装加 ~100MB+）。它是**仓库内源码运行**的能力 —— 需 `npm install` 后 `npm run desktop:electron`；`npm i -g orbloop` 安装的用户没有这个 npm script，包里也不含 Electron 二进制。`orbloop` 已公开发布在 npm registry（自 1.25.6 起），正式安装方式就是 `npm i -g orbloop` / `npx orbloop`；源码 clone + `npm link` 只用于参与开发。npm 安装用户的可视化入口是包内 web 桌面：`node <包安装目录>/desktop/server.mjs --open`（`desktop:web` / `npm run desktop` 只是仓库内脚本，全局安装后不能直接 `npm run desktop:web`）；否则用 CLI（`orbloop`）。

七项最小能力：**聊天流**（streaming text + 工具卡片/结果 + 取消）、**看得清的权限确认**（风险/目标/谨慎原因/预览/倒计时 + Deny 默认 + Allow once；Esc=拒绝）、**改动可审阅**（改动文件列表 + 会话基线 diff / git diff / 预览）、**会话管理**（列表/新建/切换；`continue` + pinned `ORBLOOP_SESSION_ID`，运行中拒绝切换；分叉当前会话并自动切入，原会话保留；删除非当前会话，带确认与 active/live-owner 守卫）、**工作区选择与切换**（`--workspace`/`ORBLOOP_DESKTOP_WORKSPACE` 启动校验；Electron 原生目录对话框切换后重启 engine 并强制新会话；拒绝文件系统根/家目录/系统目录/运行中切换；大小写/符号链接别名 no-op）、**状态栏**（模型/token/上下文占用/费用/权限模式/忙碌状态）、**不在键盘前的通知**（Electron 未聚焦/最小化时完成、权限、提问通知；不自动批准）。Windows/Linux CI 都跑 bridge/server 测试；Electron GUI 不进入 CI。

边界与未做：只本地 `127.0.0.1` + token + CSP/contextIsolation；**不**做文件恢复/撤销、设置平台、KB/群组/工作流编辑器、移动/云端/多用户、自动更新/签名、远程访问或新工具/通道。后台运行依赖桌面进程/tray 存活；`ask` 模式下无人应答的权限会在 120s 超时后**拒绝**（可 `ORBLOOP_PERMISSION_TIMEOUT_MS` 覆盖，范围 200ms–10min，测试用）。write/edit/rm 的 pre-image 仅内存、进程重启丢失；bash 的非 git 改动只能看当前预览/git diff；**切换会话/分叉**会重启 engine 子进程并重放 transcript；**切换工作区**强制新会话、不重放，其他工作区的 session 会从列表隐藏且 `continue`/`switchSession` 被拒绝（`resume <id>` 仍可把历史开进当前工作区的新 session）。desktop 子进程 cwd 就是选定工作区：`.env` 与项目 `.orbloop/config.yaml` 从该工作区（或 launcher 环境）读取，repo 根 `.env` 不会自动继承；desktop 模式下 cwd 优先于配置里的 `security.workspaceRoot`，`workspace_set` 已移除（外部调用者改为在新 cwd 重启 engine）。**会话删除不可恢复**（删除 `sessions/<id>/` 下的 transcript/session-state/meta/checkpoints/sidechains；不动工作区文件、Git 历史或全局记忆），且不提供文件恢复/撤销。详见 [desktop/README.md](desktop/README.md)。

---

## Slash Commands

| Command | Description |
|---|---|
| `/help` | Show all commands |
| `/status` | Full workspace path (not the shortened banner one), coordinator/worker model, permission mode, tool/skill/file counts, update state |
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
| `/instances` | List other running OrbLoop instances (multi-open) |
| `/send <id> <msg>` | Send a message to another instance's inbox |
| `/clear` | Clear screen |
| `/exit` | Save and exit (or `/quit`) |

> 注：`/resume <id>` 在 REPL 内恢复的是**暂停的 workflow**。进程内 `/session <id>` 切换已禁用（会混用当前会话状态）；**继续同一会话**请退出后运行 `orbloop continue <id>`，**把旧历史打开到新会话**请运行 `orbloop resume <id>`。`/session`（不带参数）仍可列出会话。

---

## CLI Commands

```bash
# Start interactive REPL
orbloop

# Continue the SAME session (same id/transcript/memory/goal; refuses if live elsewhere)
orbloop continue <session-id>

# Open a saved session's history in a NEW session (fork; new session-id)
orbloop resume <session-id>

# List sessions (no REPL startup)
orbloop sessions

# List running instances + their blackboard state (no REPL startup)
orbloop instances

# Send a message to another running instance (no REPL startup)
orbloop send <session-id> <message>
```

> 多开：可以在多个终端各开一个 `orbloop`，共享同一工作目录互不干扰（端口自动回退，内存/历史写入加锁合并，git 自动提交带锁重试，且先探测是否为 git 仓库——非 git 目录静默跳过，不刷错误行）。实例间通过黑板（`~/.orbloop/instances/<session-id>.json`）互通状态：每个实例在开始任务时上报 `state: reasoning + currentTask`，任务结束后把**最近完成的任务与结果摘要**（`lastTask`/`lastResult`）持久化到黑板，所以其他实例即使空闲也能回答"对方刚才在做什么"；系统提示词会注入其他实例的完整会话 ID。通过 inbox（`~/.orbloop/instances/<id>/inbox/`）互发消息；已读消息保留 7 天后自动清理（未读永不清理；启动时与每小时各扫一次）。**Agent 自主对话**：提问方用 `orbloop:ask <会话ID> <问题>` 阻塞等待回复（至多 120s，超时可重试或转问别的实例）；每个空闲实例的后台应答器会自动回答收到的 `ask`（只读工具、有界轮次、永不递归问别人），`send_message` 仍是单向留言（收件方下次提问时浮现）。可用 `config.yaml` 的 `coordination.autoReply: false` 关闭自动应答。实例名：环境变量 `ORBLOOP_INSTANCE_NAME` → `config.yaml` 的 `coordination.name` → 固定默认名 `orbloop`（**不再**取会话 ID 前 8 位——那 8 位是当天日期 `YYYYMMDD`，会让模型在自我介绍时自称日期）；设备名：`ORBLOOP_DEVICE`（默认主机名）。

> **跨工作区会话**：`continue`、桌面 `switchSession` 与 CLI `/sessions` 只接受 `meta.workDir` 与当前工作目录一致的会话；其他工作区的会话不会列出/不能继续。`resume <id>` 仍可把旧历史打开到当前工作区的新 session。desktop 的 `--workspace` 校验会拒绝 home、文件系统根、系统目录（含 `C:\Windows`）；`workspace_set` 已移除，切换工作区通过重启 engine（新 cwd）完成。

---

## Built-in Tools

### File Operations
| Tool | Description |
|---|---|
| `orbloop:read` | Read a text file with offset/limit |
| `orbloop:write` | Write content to a file atomically |
| `orbloop:edit` | Surgical string replacement in a file |
| `orbloop:ls` | List directory contents |
| `orbloop:mkdir` | Create directory recursively |
| `orbloop:rm` | Delete file/directory (same delete list as the bash path gate; `node_modules` / the workspace root need one extra confirmation) |
| `orbloop:find` | Find files by name pattern |
| `orbloop:view` | Browse directory tree |

> **File-tool limits**: `orbloop:read`, `orbloop:edit` and `orbloop:write` cap text content at **8MB** (`ORBLOOP_MAX_TEXT_FILE_BYTES`, min 512); oversized reads/edits/appends are rejected before loading or writing. Use `grep`/`bash` (`head`/`tail`/`rg`) for huge logs. `read` truncates the returned text and redacts common secret shapes (quoted/unquoted API keys, `sk-…`, `ghp_…`, Bearer tokens) on the bounded output only.

### Search
| Tool | Description |
|---|---|
| `orbloop:search` | Search code with regex (rg > grep > Node.js fallback) |
| `orbloop:grep` | Line-level text search |

### Network
| Tool | Description |
|---|---|
| `orbloop:curl` | HTTP request (GET/POST/headers/body) via Node.js fetch |
| `orbloop:webfetch` | Fetch web page + strip HTML to readable text |
| `orbloop:websearch` | Search the web (DuckDuckGo → Bing fallback, no API key) |
| `orbloop:github` | GitHub API (read PRs, issues) |

### Execution
| Tool | Description |
|---|---|
| `orbloop:bash` | Execute shell commands (spawn, streaming, timeout, exit code) |

> **bash 路径门保护命令行里写明的目标**：删除判定与 `orbloop:rm` 是同一份清单（系统路径、`.git/.orbloop/.claude/.env*`、`~/.ssh`、工作区根硬拒；`node_modules` 要 rm 工具单独确认一次），且 bash 侧没有第二条确认通道 —— 对命令行里**字面写明**的目标（含大括号静态展开出来的词），要么放行，要么拒绝并写明出口；写/读类目标同理。`rm/unlink/shred/rimraf`、`rd`/`del`/`erase`/`Remove-Item`（跨平台判，Windows 上没有 Git Bash 时同一行经 cmd.exe 执行）、`git clean -f`、`git rm`（不带 `--cached`，pathspec 与 `rm` 的操作数同一套判读，`--pathspec-from-file` 按「未验证」报）、`find -delete` 与 `find -exec <删除动词>` 的操作数（不论内层 `rm` 带不带 `-r`、写在哪个 `-exec`/`-execdir` 子句上；`-L`/`-H`/`-P`/`-D`/`-O` 这类全局选项不算起始目录；**只有**表达式**最后一个** `-maxdepth` 是 1 且是纯合取时，`-name`/`-iname` 模式才按 `<起始目录>/<模式>` 当直接子项判（比的是那个词本身，`-maxdepth 01` 虽然 find 也当 1，但不是 `1`，照旧算宽范围、退回判起始目录 —— 实测 `find . -maxdepth 01 -name '*.tmp' -delete` 按工作区根拒；要按一级子项判就把值写成纯 `1`）—— `find . -maxdepth 1 -name '.env*'` 与 `rm -f ./.env*` 同结论（拒），`find . -maxdepth 1 -name '*.tmp'` **不再与 `rm -f ./*.tmp` 同结论**：它转「需单独确认」（`find -name` 匹配点开头文件，`*.tmp` 能删掉 `.env.tmp`；bash 的 `*` 不匹配点文件，所以 `rm -f *.tmp` 仍放行），碰不到 `.env.` 的模式（`report-*`）照旧放行，`-iname` 与 `-name` 同判、大小写不敏感；`-name` 默认匹配**任意深度**的 basename，所以没有 `-maxdepth 1`、或表达式里有 `!`/`-not`/`-o`/`-or`/`-prune`/`(`/`)`/`,`、或带 `-path`/`-ipath`/`-wholename`/`-regex`/`-iregex`/`-lname`/`-ilname` 这类未读的收窄谓词时，退回判起始目录（`find . -name '*.tmp' -delete` 按根拒，`find build -name '*.tmp'` 判 `build`）—— 退回判起始目录**不等于**放行：合成的 `<起始>/<模式>` 仍排在起始目录前面先按正面删除目标判一遍，所以补集写法照样会被拒 —— `find build ! -name '.env*' -delete`（`-not` 同理）因合成的 `build/.env*` 落在 `.env` 族直接硬拒，`! -name '*.keep'` 这类落在「需单独确认」档；拒绝理由可能指到**被排除的那个模式**（`build/.env*`）而不是起始目录；`-exec`/`-execdir`/`-ok`/`-okdir` 内层的参数不当 find 自己的谓词；反过来，`-name`/`-iname`/`-path`/`-type`/`-size` 这类带一个参数的谓词后面那个词是**数据**（`-name '-exec'` 是模式、不是子句，`-delete` 与后面的模式不会被当成内层参数吞掉），`-fprint`/`-fprint0`/`-fls`（文件名）与 `-fprintf`（两个：FILE、FORMAT）同理，所以 `-fprint -exec -delete` 里 `-exec` 是文件名、`-delete` 才是删除，而 `-fprint -delete` 里的 `-delete` 只是文件名、不算删除；`-maxdepth 1` 下 `-delete` 命中的目录只有空的才会被删（子项在 depth 2 不被访问，find 报 `Directory not empty`，内容不会删），真正递归的是没有 `-maxdepth` 的宽范围删除；没写模式时才判起始目录，`find . -delete`、`find . -exec rm {} +` 照旧拒）、`xargs <删除动词>` 的字面操作数（xargs 自己的选项与前面的 `sudo`/`env` 之类跳过，`xargs rm -f .env` 与 `rm -f .env` 同判；完全来自 stdin 的不算）、以及 `bash -c`/`sh -c`/`cmd /c`/`powershell -c` 的内层字符串都进这道门；通配符按**静态前缀 + 段级匹配**判（`node_modules/*`、`.env*`、`.env.*`、`*.local`、`[.]env.local`、`../x/*`、根下 `rm -rf *`、`*/`、`*node_modules*`、`*modules`、`[a-z]*`、`packages/*/node_modules` 阻断；`dist/*`、根下 `rm -f *.log` 照旧放行 —— 只有「落在普通文件上」的收窄型通配符才按前缀放行）。删除通配符分三档：**硬拒** = 能落到 `.git`/`.orbloop`/`.claude`/`.env` 这类受保护名的（`find … -name '.env*'`、`*.local`、`[.]env.local`、`?env.local`、`rm -f ./.env.*`），以及根上的放开型模式（`find -name '*'`/`'.*'` 是 matchesAll，判工作区根）；**需单独确认** = 能命中 `.env.` 开头名字、但落不到上面那份名单的（`find -name '*.tmp'`/`'*.bak'`/`'*.old'`，以及 PowerShell `Remove-Item -Force *.bak`、`cmd /c del /s *.bak` —— 这些通配符都匹配点开头文件，理由会写明「这条通配符会命中 `.env.*`（如 `.env.tmp`）」）；**放行** = 碰不到 `.env.` 的收窄型模式（`find -name 'report-*'`、`dist/*`）与 bash 的 `rm -f *.tmp`/`*.log`（bash 的 `*` 不匹配点开头文件，这是它和 `find -name`/PowerShell/cmd 的唯一差别）。这批 `.env.` 后缀**不是全枚举**，而且两条规则管的不是同一批模式：**后缀名单**只在通配符没有 `.env` 字面头时起作用 —— 硬拒里按后缀判的部分只覆盖 17 个常见后缀（`local`/`development`/`dev`/`production`/`prod`/`test`/`testing`/`staging`/`preview`/`ci`/`example`/`sample`/`template`/`vault`/`secret`/`secrets`/`backup`），`*.local`、`[.]env.local`、`?env.local`、`-iname '*.PRODUCTION'` 靠它落到 `.env.local`/`.env.production`；**字面前缀规则**是另一条，字面头落在 `.env`/`.env.` 上的通配符（`rm -f .env*`、`rm -f .env?`、`rm -f .env.z*`、`find … -name '.env.[x-z]*'`）一律按 `.env` 那族拒，尾巴是什么后缀都不看 —— 所以它兜不到 `*.key`：`*.key` 落空的原因是后缀表里没有 `key`，它没有 `.env` 字面头。`*.key`/`*.pem` 这类名单外后缀在 bash `rm` 侧与 `*.tmp` 同档放行（bash 的 `*` 不匹配点开头文件，另留一条通配符缺口行），在 `find -name` / PowerShell / cmd 侧与 `*.tmp` 同档判「需单独确认」（这三处通配符匹配点文件，由 `envDotNameFor()` 判出来，`find -name '*.key' -delete` 就是这一档）。**真实残余只有一种**：POSIX `rm` 侧把点文件纳入通配符（`shopt -s dotglob` 或等价设置）时，`rm -f *.key` 这类名单外后缀会连带删掉 `.env.key`；`find -name`、PowerShell、cmd 侧没有这个残余。**不扩表**：后缀枚举永远不完整，扩一个漏一个。**也不改成「该通配符能否匹配 `.env.` 前缀任意名字」的通用判定**：那要重写 `guardedNameFor()`，并把现有这批放行断言翻成拒（`rm -f *.tmp`、`*.log`、`rm -rf build/*`、`rm -rf dist/*` —— 仅抽取层就 5 条断言，门级同一批还有 9 条），代价大于这点暴露。被这条硬拒的通配符，拒绝语除「密钥文件由用户自己创建」外还另给一条可执行出口：收窄成 `report-*` 这类具体前缀，或直接写具体文件名。大括号先静态展开再逐个判（`rm -rf {node_modules,dist}`、`.git{,.bak}` 都按展开后的词判），序列 `{1..9}` 与 extglob `@(…)`/`!(…)` 静态判不了，按「未验证」报缺口。动态成分**只告警、不拒绝**：`xargs` 完全来自 stdin 的目标、`find -exec` 的内层目标、`find -name "$PAT"` 这种读不出的模式、变量/`$( )`、PowerShell 表达式（`-Path (Join-Path …)`、`$env:X`、逗号数组（引号内的逗号是同一个路径：`Remove-Item 'logs,node_modules'` 照旧放行；只有引号外的顶层逗号才按数组拆，`build,node_modules` 拆成两个词分别判；括号没配对时按「未验证」报缺口，不猜；命令串里的 `rm`/`del`/`erase`/`rd`/`rmdir` 别名与 `Remove-Item` 同判；管道接 `Remove-Item`）只报缺口行，删除目标不可静态确定时输出第一行是 `[delete-gate: 本次删除未被验证 …]`，不声称覆盖；`npm run clean`、`sh script.sh`、`bash script.sh`、`make clean` 里的删除**完全不进门、也没有任何提示**（实测 0 缺口 0 提示，别把它当成「会提醒你」）；`> file` 覆盖按「写」处理（属写门，覆盖即销毁的边界与清单见 #141）。正确读法是「文件工具 + bash 里字面写明的路径会被拒绝，动态成分只告警」—— 不要把这道门当成沙箱。

> **#112 收口：脚本不解析、「覆盖即销毁」、以及「目标算不出来」为什么不 fail-closed。** 脚本与内联代码**只记录、不解析**：`npm run clean`、`sh script.sh`、`bash script.sh`、`make clean` 里的删除连门都不进、输出里也没有任何提示（实测口径见上一段：0 缺口 0 提示）；留痕的只有内联代码 —— `node -e "…rmSync('.git')"`、`python -c "shutil.rmtree('node_modules')"` 报**一条内联代码缺口**（`node -e 的内联代码：代码里写的路径不在命令行上`），代码里写的路径一个都不判、也不拒绝，`writeIntent` 记成 `opaque`（只影响运行后的 mtime 归因，不当判定用）。这是「不解析、只记录」的边界，不是「已经被兜住」。
> **覆盖即销毁**：写门放行、且没有 before 侧内容的写法按同一条口径算 —— `> file`（`>>` 同为写目标，但它追加、不销毁原内容）、`truncate -s 0 file`、`| tee file`、`cp /dev/null file`、`dd of=file` 都是命令行上写明的写目标，走写门判定（受保护名、系统路径、工作区外照旧拒）；这几条里只有 `sed -i` 另报一条缺口（替换脚本里的 `w` 命令会写命令行上没有的文件），其余不报缺口。写门放行之后**没有内容可留**：bash 的 before-after 快照是可见性 / 文件变更记录，每条只存 path / size / mtime / birthtime 与变更清单，不含文件内容，所以被覆盖的原内容读不回来 —— 覆盖就是覆盖（清单与可选入口见 #141）。
> **「目标算不出来」的非递归删除维持告警、不 fail-closed**：`rm "$FILE"`、`Remove-Item $env:TEMP\foo` 走输出第一行的 `[delete-gate: 本次删除未被验证 …]`；`find -exec rm {} +` 与命令行上没写字面操作数的 `xargs`（`find . -maxdepth 2 -name '*.tmp' | xargs rm -f`）走缺口行，都不拒绝。`xargs` 里**命令行上写明的字面目标照常判**：删除动词的操作数进的是与 `rm` 同一份读法、同一道删除门（`xargs rm -f .env` 与 `rm -f .env` 同结论 —— 硬拒；`xargs -0 rm -f '*.key'` 与 `rm -f '*.key'` 同结论 —— 放行，另有一条通配符缺口行；`xargs rm -rf node_modules` 与 `rm -rf node_modules` 同结论 —— 需单独确认；`-n`/`-I`/`-P`/`-a` 这类 xargs 自己的选项不影响这一步），只有**完全来自 stdin/管道**的目标才算不出来。原因：bash 侧没有第二条确认通道，deny 之后这几条没有可执行出口（现成出口模板是按命令给的，例如 `git clean` 那条是「先 `git clean -fdxn` 看一眼会清掉哪些文件」）；折中最多是把提示写得更显眼，而 `[delete-gate]` 已经钉在输出首位；递归形态另有兜底 —— `rm -rf $DIR`、`xargs rm -rf`、`rm -rf $(pwd)/dist` 都先被判成 dangerous，根本进不到这道门。所以这里给的是「说清没判」，不是「已判安全」。
> **口径 C（能命中 `.env.` 的通配符一律转「需单独确认」）在 find 侧的代价**：`find . -maxdepth 1 -name '*.tmp' -delete` 这类常用清理**不再一次放行** —— bash 侧没有第二条确认通道，实际就是整条命令不执行；理由是这个 `-name` 匹配点开头文件，`*.tmp` 能删掉 `.env.tmp`。出口：把模式收窄到碰不到 `.env.`（`report-*`）、逐个写文件名，或改用 bash 通配符 `rm -f *.tmp`（bash 的 `*` 不匹配点开头文件，放行，另有一条通配符缺口行）。

### Memory & Planning
| Tool | Description |
|---|---|
| `orbloop:memory` | Search/recall working + long-term memory |
| `orbloop:save_memory` | Persist important facts |
| `orbloop:correct_memory` | Correct wrong memories |
| `orbloop:plan_tasks` | Create structured task plan |
| `orbloop:update_todo` | Update task status (pending → in_progress → completed) |
| `orbloop:finish_task` | Explicitly end the turn; `status: "blocked"` records `TASK_BLOCKED` and surfaces the reason |

### Skills & Ecosystem
| Tool | Description |
|---|---|
| `orbloop:load_skill` | Load Claude Code skill instructions |
| `orbloop:notify` | Send desktop notification |
| `orbloop:git` | Git read-only queries (status, diff, log, show) |
| `orbloop:docker` | Docker operations (ps, logs, build) |
| `orbloop:db` | Database query (read-only SELECT) |

### 多实例协同 (Multi-instance)
| Tool | Description |
|---|---|
| `orbloop:ask` | Ask another running instance a question and block for its reply (≤120s); exact duplicate within 2 min is suppressed, and each turn is capped at 4 asks / 2 per target |
| `orbloop:send_message` | Send a one-way note; `kind`: task/result/question wake, status/chat do not |
| `orbloop:instances` | List other running instances + their state/current task |
| `orbloop:group_report` | Lead-only final report for a group round (end marker; emits `group_report`) |

> 其它已注册（按需/内部）工具：`orbloop:time`、`orbloop:groups`、`orbloop:group_inspect`、`orbloop:delegate`、`orbloop:poll`、`orbloop:subtasks`、`orbloop:run_recipe`、`orbloop:ask_user`；完整 schema/描述以 `src/tools/builtin-tools.ts` 为准。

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

- **Hard per-turn limits (on by default)** — 40 steps (`ORBLOOP_MAX_STEPS`), 15 min wall clock (`ORBLOOP_TURN_TIMEOUT_MS`), 300k tokens (`ORBLOOP_TURN_MAX_TOKENS`), 180s per LLM call (`ORBLOOP_LLM_TIMEOUT_MS`); set any variable to `0` to disable that bound
  - `ORBLOOP_TURN_MAX_TOKENS` counts what each call **adds** to the turn: the first call in full, later calls only the prompt growth plus the completion. A 65k prompt re-sent 6 times is therefore billed once, not six times — that is what used to stop a long-context turn after 5 steps.
  - That number is a heuristic on a turn's **growth**, not a meter of provider spend. A compressed prompt, or one rewritten to the same size, is charged only its completion here while the provider bills the whole prompt again, so real spend can be several times higher and the turn keeps running. For a money bound use `ORBLOOP_MAX_TURN_COST_USD`.
- **Intelligent termination** — detects completion, empty turns, repetitive patterns
- **A turn always says something** — a turn that spends every step on tools and produces no body text (the `finishReason: "tool_calls"` shape, issue #99) still ends with one fixed line carrying its own numbers — steps, tool calls, the last result's first line — and why it ended (normal end, step/budget stop, empty-reply hard stop, give-up after an error, interrupt, loop stop). A chain of consecutive silent steps prints one status line every `ORBLOOP_SILENT_STEP_NOTICE` steps (default `3`, `0` disables) naming the tool and its target, the current todo, and the previous result. Both lines are composed locally: no model call, nothing added to the prompt; tool text is quoted through the same sanitizer the tool box uses.
- **Streaming output** — real-time text and tool call display
- **Spinner** — visual feedback during tool execution
- **Three output layers** — the user's turn (`◇ You >`), the model's reply (one solid `●` on its first line only, `■`/`*` on leaner consoles) and system output (indent + severity glyph `·`/`✓`/`⚠`/`✕`). A system line opens its own block with one blank line and never lands inside a reply or a tool box. `[orbloop:error]` keeps its tag, but it is no longer at column 0 (it sits inside a system line), so a log match must not anchor on line start.

### Error Recovery
- **Root cause analysis** — auto-classifies 400/context/timeout errors
- **Auto strategy switch** — injects recovery prompts on repeated failure
- **Auto-verify stop** — after edits, `tsc`/lint runs; two consecutive failures on the same plan step cancel that step and log `AUTO_VERIFY_BLOCKED` instead of looping forever
- **Checkpoint rollback** — restores clean state on corruption
- **Failure memory** — remembers failed strategies to avoid repetition
- **Ctrl+C interrupt** — once to cancel the in-flight LLM stream (the AbortSignal reaches the SDK) or running tools, twice to save and exit

### Multi-Channel (CLI + read-only WeChat)

- **CLI REPL** — full writable terminal agent with slash commands
- **WeChat Work Bot** — separate **`npm run wechat`** entry (`src/wechat-bot.ts`) on the shared bootstrap/queryLoop; one-way read-only latch before bootstrap; no bash/write/edit/rm
- **Not auto-started** — the CLI no longer starts WeChat inline; setting `WECHAT_CORP_ID`/`WECHAT_TOKEN` only prints a reminder to run the dedicated entry
- **Callback auth** — GET and POST require `msg_signature` + a fresh timestamp (5-minute skew window); replayed signed callbacks are ignored; config is fail-closed (no default AES key)
- **Loopback by default** — the HTTP server binds `127.0.0.1`; set `WECHAT_BIND_HOST` only if you deliberately accept direct LAN callbacks
- **Separate session, shared data home** — same memory/skills/data home as CLI/desktop, but its own runtime/session; it does not expose the CLI's live writable conversation
- **Optional tunnel** — `npm run wechat` best-effort starts Cloudflare Tunnel when `cloudflared` is installed (`ORBLOOP_WECHAT_TUNNEL=0` disables)


---

## Configuration

### Step 1: Get an API Key

OrbLoop 使用 OpenAI 兼容 API，支持几乎所有大模型供应商。选一个：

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

编辑 `.orbloop/config.yaml` 的 `providers` 部分。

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

`permissions.defaultMode` (or env `ORBLOOP_PERMISSION_MODE`) controls the dangerous-tool permission prompt:

| Mode | Behavior |
|---|---|
| `ask` (default) | Prompt for every dangerous tool; non-TTY / no prompt delegate denies. |
| `accept-edits` | Auto-allow file edit tools (`write`, `edit`, `mkdir`); outside-workspace writes, `bash` and other dangerous tools still prompt. |
| `bypass` | Auto-allow all permission prompts. Hard guards still apply: system-path write blocking, dangerous-command classification, group/autonomy gates. ⚠️ **Not a sandbox** — bypass hands the machine to the model/toolchain; see 安全边界 above. |

`defaultMode` is read at startup; restart OrbLoop after changing `config.yaml` or `ORBLOOP_PERMISSION_MODE`. `/switch` saves config but does not hot-reload permission mode or providers.

每次授权只按屏幕上报出的范围生效（落盘在 `permissions/tokens.jsonl`，0o600）：

- `[y]` 仅本次；`[a]` 仅此工具（本会话），token 的 `tool` 就是那一个工具名，不会写 `"*"`；
- `[A]` **其它所有工具**（本会话 1 小时）：先打印范围，再要你**按字面 `y` 确认**一次才生效（回车、空格、其它任意键都是取消）。它**含** `curl` / `docker` / `db` / `groups` 等有副作用的工具，**不含** `write` / `edit` / `rm` / `bash` —— 这四类仍然逐次询问或被拒，除非单独对它们按 `[a]`；按 `[A]` 时若当前这个工具正是那四类之一，会直接提示改用 `[a]`；
- 边界说明：`mkdir` 这类**未标记危险**的写操作在 ask 模式下本来就不询问，`[A]` 的排除名单只覆盖 `write` / `edit` / `rm` / `bash` 这四个**会询问**的工具，不表示所有写动作都被挡住；
- token 同时记录触发它的工具（`triggerTool`）与授予范围（`grantedScope` / `grantedTools` / `excludedTools`），与屏幕文案同源；拒绝不产生任何 token。
- `bypass` 是显式配置模式，不属于上面这类用户授权：它的 token 明确写 `excludedTools: []`，真的覆盖所有工具。

`/switch` starts a **loopback-only** (`127.0.0.1`) config server with a per-launch random token in the URL; root/API require Bearer/cookie/query token, Host/Origin allowlists block DNS rebinding/CSRF, request bodies are capped at 64KB, `/api/env` returns only key presence (never secret values), and config writes are atomic (0600). The server auto-closes after **30 min idle** (`ORBLOOP_SWITCH_TTL_MS`, min 1000ms). `/api/config` does **not** modify `.env`: edit `.env` manually and restart to change API keys.

---

## Session Persistence

Every session is auto-saved to `~/.orbloop/sessions/<session-id>/`:

- `meta.json` — session metadata (timestamp, model, config)
- `session-state.json` — conversation history, memories, agent state
- `transcript.jsonl` — full event log

**继续同一会话**：`orbloop continue <session-id>` —— 复用原 sessionId，保留 transcript、per-session memory、goal/plan、group 身份和累计用量；如果该 session 正被另一个实例打开，会拒绝启动。
**打开旧历史到新会话**：`orbloop resume <session-id>` —— 读取旧 transcript/session-state，但分配新的 sessionId；旧会话保持原样（fork 语义）。
`transcript.jsonl` 是完整事件日志，即使没有 `session-state.json` 也可通过 CLI 回放恢复。进程内 `/session <id>` 切换已禁用。

### Transcript bounds & session GC

- **Bounded replay**: `TranscriptReader.readAll()` / `readBounded()` replay a huge transcript from a line-aligned **tail window** (default 4MB, override with `ORBLOOP_TRANSCRIPT_TAIL_BYTES`) instead of loading the whole file. A window starting exactly after a newline keeps the full first line; mid-line cuts skip the partial line (UTF-8/CRLF safe). `resume` surfaces a warning, prepends a `[Transcript truncated: …]` system marker, and returns self-consistent history (orphan tool results / unresolved tool_calls are stripped); task-tree rebuilds flag `transcriptTruncated`. `readTranscriptSummary()` keeps its display-only strategy (files >2MB: head 128KB + tail 128KB); all thresholds live in `src/session/transcript-io.ts`. Contract: [docs/transcript-gc-contract.md](docs/transcript-gc-contract.md).
- **Checkpoint retention**: inactive or oversized sessions keep the newest `garbageCollection.pruneCheckpointsKeep` checkpoints (default 10); active sessions under cap keep all their checkpoints.
- **Session GC**: run at startup and every `garbageCollection.sweepIntervalMinutes` (default 60). Live/current/recently-exited sessions and the newest `keepRecentSessions` (20) are never trashed; older inactive sessions beyond that floor move to `sessions/.trash` when older than `sessionRetentionDays` (30) or when sessions exceed `maxTotalSessionBytes` (2GB, oldest first). Trash is deleted `trashRetentionHours` (24) after the **move time**; trash names never overwrite existing entries; foreign dirs and symlink/junction targets are not followed; a corrupt instance heartbeat protects its session conservatively.
- **`storage.maxSessionSizeBytes`** (100MB): a safety threshold, not a delete/truncate trigger. It causes checkpoint pruning plus a visible `GC: session … above maxSessionSizeBytes` warning (`SESSION_GC` audit event); the active transcript is never cut. Full transcript segment rotation is intentionally deferred until real long sessions need it — `continue`/`resume` semantics stay intact.
- Immediate deletion remains explicit: desktop **`session_delete`** (only non-active sessions not held by another live instance; confirmation dialog; permanently removes `sessions/<id>/` — transcript, session-state, meta, checkpoints, sidechains; workspace files, Git history and global memory are untouched; no undo). `clear_history` still archives transcript/state to dated `.bak` files. Desktop row UI + `/api/session/delete` + `EngineBridge.deleteSession()` are wired; the engine refuses its own active session and the desktop also checks `instances_list` for live owners.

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

Skills are loaded via `orbloop:load_skill` tool. SKILL.md frontmatter is parsed for tools, instructions, and capabilities.

- Short skills return in full; long SKILL.md is returned in 20k-char chunks with a `next offset` the model can pass back via `load_skill(offset=...)` / `limit=...`. The `load_skill` tool output cap is 30k (other tools stay at 8k), so the old 12k/8k double truncation no longer cuts the middle.
- A failed install never writes a stub; an empty leftover directory is cleaned and retried.
- `/skills` lists valid skills and explicitly reports invalid installed directories.
- Registry conflicts: project > user > import > builtin; same-priority versions compare numerically (`v10 > v2`); equal versions alias (`name-2`).

---

## Recipes — 自动化工作流（自动学习）

Recipes 是可复用的多步骤工作流。三个自动学习阶段：

| 阶段 | 触发时机 | 行为 |
|---|---|---|
| **P1 手动保存** | `/recipe save <name>` | 从本次执行轨迹生成 YAML，存入 `.orbloop/skills/workflows/` |
| **P2 回合自动学习** | 每轮结束后 | 检测到重复的多工具模式，自动保存为 recipe（用户无需手动 `/recipe save`） |
| **P3 会话级学习** | `/exit` 退出时 | LLM 总结整个会话，提取可复用工作流，去重后保存/更新 |

- 自动学习的 recipe 带 `# auto-learned by orbloop` 标记
- **手动维护的 recipe 永远不会被自动覆盖**
- 新版本更简单会更新旧的（复杂度 = 步骤数 + 工具数）；更复杂则跳过
- 名称高度相似（jaccard ≥ 0.6 且 ≥ 4 个 token）会按重复跳过

管理：`/recipe list` · `/recipe run <trigger>` · `/recipe forget <trigger>` · `/recipe new`

---

## WeChat Work Integration (read-only separate entry)

WeChat is intentionally **not** started by `orbloop` or the desktop app: external messages must not reach the CLI's writable queryLoop.

1. Configure `.env` with the **required** credentials: `WECHAT_CORP_ID`, `WECHAT_TOKEN`, `WECHAT_ENCODING_AES_KEY` (43-character base64 key; there is no default), plus `WECHAT_AGENT_ID`, `WECHAT_SECRET`; optional `WECHAT_PORT` (default 9878). Missing/invalid required credentials make the bot fail closed at startup.
2. Start the dedicated read-only bot: **`npm run wechat`** (or `npx tsx src/wechat-bot.ts`). It boots the shared runtime with a one-way `lockHeadlessToolset([...WECHAT_ALLOWED_TOOLS])` before bootstrap, loads the HTTP server only after bootstrap (so `.env` is honored), binds `WECHAT_PORT` on **`127.0.0.1`** by default, and prints health/callback URLs.
3. If `cloudflared` is installed, the bot tries to open a Cloudflare Tunnel (to `127.0.0.1`) and prints the public callback URL; otherwise expose `/wechat` with your own tunnel/reverse proxy. Set **`ORBLOOP_WECHAT_TUNNEL=0`** to disable auto tunnel. Only set `WECHAT_BIND_HOST=0.0.0.0` if you deliberately accept direct LAN callbacks.
4. Configure the callback URL in 企业微信后台 → 应用管理 → 自建应用 (path `/wechat`). WeChat's GET URL verification and POST messages both require a valid `msg_signature` and a timestamp within ±5 minutes; invalid/missing signatures and stale requests get 403 without reaching the query, and replayed signed callbacks are ignored after the first processing.
5. Treat callbacks as **untrusted external input**: the model tool surface is read-only (no `bash/write/edit/rm`), but for stronger isolation run this entry in a container/VM. Read-only mode is not an OS sandbox.

The CLI/desktop do not auto-start WeChat. When `WECHAT_CORP_ID`+`WECHAT_TOKEN` are present, `orbloop` prints a notice and leaves the channel off; use the dedicated entry above. See [src/wechat-bot.ts](src/wechat-bot.ts) and [src/wechat/shared-runtime.ts](src/wechat/shared-runtime.ts).

---

## Testing, CI & Observability

```bash
npm test                 # tests/ + tests2/ (deterministic, no network)
npm run typecheck        # tsc --noEmit && tsc -p tsconfig.tests.json (src + tests)
npm run audit:prod       # production dependency audit (high+); fails on runtime advisories
npm run test:soak        # loop + group soak (default 120 turns / 20 cycles)
npm run test:coverage    # tests2 under c8; coverage/ + text/json summary
npm run eval:prompt-live -- --dry-run  # optional live prompt eval self-check (no API; see docs/prompt-live-eval.md)
npm run test:mutation    # security-gate mutation checks (mutates source, restores in finally)
ORBLOOP_SOAK_TURNS=500 npm run test:soak
ORBLOOP_SOAK_GROUP_CYCLES=50 npm run test:soak:groups
ORBLOOP_SOAK_REPORT=soak-report.json ORBLOOP_SOAK_GROUP_REPORT=soak-groups-report.json npm run test:soak
```

- **CI** (`.github/workflows/test.yml`): **Windows + Linux** jobs on every push/PR. Windows: typecheck, `audit:imports`, dead:check, empty-catch ratchet, `audit:any`, `audit:prod`, legacy tests, **`test:coverage` with per-module gates + raw CJS/ESM variant guard**, `test:desktop` (10 tests), `test:mutation` (11 security-invariant mutants, ~12s), 60-turn loop soak + 20 3-member group cycles; soak artifacts uploaded. Linux: typecheck, imports, dead, ratchet, any, `audit:prod`, legacy, tests2, `test:desktop`, 60-turn/20-cycle soak (no coverage). Electron binary download is skipped in CI (`ELECTRON_SKIP_BINARY_DOWNLOAD=1`) because only Node-side desktop bridge tests run there. Nightly (`soak.yml`): 500-turn soak + `audit:prod` + coverage + mutation. Stability acceptance standard (repeat runs, first-attempt CI, floor restoration, evidence): [docs/stability-acceptance-2026-12-26.md](docs/stability-acceptance-2026-12-26.md). Dependabot proposes grouped npm/GitHub-Actions minor/patch updates weekly (`.github/dependabot.yml`).
- **Nightly soak** (`.github/workflows/soak.yml`): 500 scripted turns + 50 3-member group cycles (150 turns) at 03:00 UTC, plus manual `workflow_dispatch` with a custom turn count; also runs `npm run audit:prod`, `npm run test:coverage` (with per-module gates), `npm run test:mutation`, and uploads the coverage report artifact.
- **Coverage baseline** (2026-12-30, `tests2` **847 tests** on v1.25.15 + #59/#97/#98; 0 skipped; plus **10** desktop tests — 8 real-engine + 2 static): **87.19% lines / 77.90% branches / 87.63% functions** overall (Windows, 2026-12-30; the branch figure drifts ±0.01 between runs); **69 per-module gates** — includes `repl.ts` (ratchet floor 60/65/70; actual 76.61/77.05/91.42), `engine.ts` subprocess coverage (70/35/60; 81.41/48.46/76.47), `coordination/file-lock.ts` (raised to 90/60/90; actual 95.9/68.18/100), `util/error-report.ts` (raised to 95/90/95; actual 100/97.01/100), `runtime/prompt.ts` (90/75/95; 99.21/85.53/100), `session/control.ts` (75/50/90; 84.54/57.14/100), `mcp/output.ts` (85/70/85; paging/cache), `security/permission-summary.ts` (85/70/80; 93.04/80/87.5), `session/file-diff.ts` (90/80/90; 95.31/88.34/95.65), WeChat HTTP server (80/40/80; 86.6/62.13/92.85 — real callback tests incl. bad signature/stale/replay), the extracted `tui/render`, `tools/output`, `security/permission-ask` (92.68/87.3/100), `observability/ui-log-redact.ts` (new in v1.25.15: 90/80/95; actual 97.65/87.23/100 — the shipped log's redaction rules are a security control), `runtime/tool-handlers`, `session/control`, and low-baseline gates for experimental wechat/api-client, mcp, skills and recipes modules. Four modules appear here only in the overall figures — they are **not** in `check-coverage.mjs` thresholds, so nothing fails if they regress: `observability/ui-log.ts` (91.52/68.49/95.65), `runtime/startup-guidance.ts` (100/90.58/100), `runtime/environment-context.ts` (100/82.92/100), `llm/factory.ts` (92.5/81.25/100). Per-module table and test inventory: [tests2/README.md](tests2/README.md); acceptance evidence: [docs/stability-acceptance-2026-12-26.md](docs/stability-acceptance-2026-12-26.md). The old intermittent c8 drop was traced to ESM/CJS dual source maps from temp `.ts` children in `file-lock.test.ts` (now `.mts` + `file://` ESM); `check-coverage.mjs` rejects raw c8 reports containing CJS wrappers for `src/`. `npm run typecheck` checks `src` + tests via `tsconfig.tests.json`; `npm run dead:check` is a blocking knip check; `npm run audit:catches` is a blocking empty-catch ratchet (baseline **1** — only reportError's self-guard; previously 66); `npm run audit:any` is a zero-dependency AST explicit-`any` ratchet (baseline **463 occurrences / 61 files** (actual **460 / 60** after v1.25.14 and #97/#98 dropped a few `as any`; baseline left as-is, a new occurrence still fails); no ESLint stack); `npm run audit:imports` is a blocking unused-import check (0 findings); `npm run audit:prod` and full `npm audit` are **0**; mutation 11/11; legacy 15/15; soak 120+20.
- **Live prompt eval** (optional, not CI): `npm run eval:prompt-live` runs real-model prompt/tool-choice/injection scenarios against your configured provider; `--dry-run` builds the real prompts/tool schemas with no API calls. Design, scenarios, scoring, cost and a local 11/11 smoke baseline: [docs/prompt-live-eval.md](docs/prompt-live-eval.md).
- **Runtime telemetry**: `/metrics` prints LLM calls/tokens/cache hit, tool success/latency, compression triggers, errors, heap and audit ring stats.
- **Cross-instance metrics**: each instance publishes a small snapshot to `instances/<sessionId>/metrics.json` (every 10s, at turn end, and on exit; atomic rename, counters + bounded latency samples, never audit payloads/prompts). `/api/metrics` is now an **aggregate view**: self in-memory metrics + live instances (liveness from `instances/<id>.json` heartbeat), with stale/exited instances listed separately and excluded from the aggregate unless `?includeStale=1`. Percentiles are recomputed from merged samples; rates/cache hit from summed numerators/denominators. `?scope=self` keeps the old flat single-instance shape. Dead snapshots older than 24h are pruned; inbox files are untouched.
- **Dynamic context budget**: the post-history dynamic block has a hard cap (default 6000 chars; `ORBLOOP_DYNAMIC_PROMPT_BUDGET`) using `packSections` priorities (group/inbox → resume → subtasks → memory → skills → failures → recent). Cuts carry a visible truncation mark; inbox shows the newest 20 messages and explicitly reports omitted older ones. `<environment_context>` also carries `path_style`, `python_command` and `network_profile`; `network_profile` defaults to `cn` (mirror hints), and `ORBLOOP_NETWORK_PROFILE=global` omits China-specific hints. Tool schemas are the single tool list; the old static `Available Tools` catalog is gone, and memory/failure/skill/subtask/peer notes are wrapped as `[UNTRUSTED]`. Installed recipes are injected as a compact `[UNTRUSTED]` dynamic index (trigger + description); the resume note is driven by the real resume flag, not history length. Recent text history is not duplicated in the dynamic block (only multimodal messages get a `[图片]` text hint); worker/responder prompts align on schema tool names and explicit untrusted-data rules. The RECIPES static policy is omitted when both recipe auto-learn flags are off and no recipes exist. Autonomous and read-only sessions compose only the prompt sections/tool families their tool surface allows (normal mode unchanged).
- **Debug server**: `/debug` starts a local HTTP server bound to `127.0.0.1`; the startup line prints a tokenized dashboard URL (`/?token=...`). All routes are authenticated — APIs use `Authorization: Bearer <token>` or the query token — there is no wildcard CORS, and dashboard data is HTML-escaped. `/api/metrics` (aggregate; `?scope=self`, `?includeStale=1`), `/api/audit`, `/api/agents`, `/api/tasks`, `/api/hooks` expose live data.
- **Soak scope**: the loop soak drives the real ReAct loop with a scripted provider and real `TranscriptWriter`/`resumeSession`, asserting history/audit/heap bounds, compression firing, tool success, token/cache accounting, zero errors, and transcript→resume fidelity. The 3-member group soak runs lead + member A + member B cycles through real inbox files: lead task + B task → A result → B woken on A's result (does NOT auto-ACK) → lead status; asserting exactly 3 turns/cycle, no drain turns, no result ping-pong, ledger accounting, and prune keeps only unread. Both measure the framework, not model quality; real-provider probes stay behind `ORBLOOP_ALLOW_REAL=1`.

---

## Requirements

- **Node.js 22+** —— 运行 `orbloop` 只需要这一项；`tsx` 是包的运行时依赖，不需要单独安装，也不要求本机有 TypeScript。
- **一个 OpenAI 兼容的 provider + API key**（DeepSeek / OpenAI / 硅基流动 / Moonshot 等）。默认读 `DEEPSEEK_API_KEY`；也可以写进 `.env`、环境变量，或在 `.orbloop/config.yaml` 的 `providers` 里配置任意兼容端点。
- TypeScript 5.7+ 只在**参与源码开发**时需要（仓库内 `npm run typecheck` / `npm run build`）。

---

## License

MIT

## Contributing & Security

- 参与前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)（开发/测试/冻结范围/提交检查）与 [SECURITY.md](SECURITY.md)（私下报告漏洞、范围与安全港）。
- 安全问题**不要**开公开 Issue；使用 GitHub Security Advisories（Repository → Security → Report a vulnerability）。
- Issue 表单在 `.github/ISSUE_TEMPLATE/`，PR 模板在 `.github/PULL_REQUEST_TEMPLATE.md`；提交前移除密钥、真实 transcript 和个人路径。
- 项目当前为 **source-first**：桌面是本地源码运行（无签名安装包/自动更新/云同步）；Electron GUI 不在 CI 中，仅 Node 侧 bridge/server 测试进 CI。版本支持与安全边界以 README 顶部和 `SECURITY.md` 为准。
