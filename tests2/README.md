# tests2 — 运行时不变量的回归层

> 2027-01-02 状态：`tests2` **1013 条：1013 通过 / 0 跳过 / 0 失败**；
> `tests/` **15/15 通过**；`desktop/tests` **10/10 通过**（8 条真实 engine 子进程 + 2 条静态 spec/renderer 检查）；`tsc --noEmit` 通过；`test:soak` 通过；`npm run test:coverage`（含 per-module gates + raw CJS/ESM guard）与 `npm run test:mutation` 通过；验收标准见 [../docs/stability-acceptance-2026-12-26.md](../docs/stability-acceptance-2026-12-26.md)。

## 为什么这样组织

这个目录不再按“源码模块”平铺归档，而是按**接缝与不变量**组织。

原因是这个仓库真实踩过的坑：模块写好了，不代表它在运行时路径上生效。
比如 `history-budget` 写好了，40 条 FIFO 却还在主循环里；旧的 `ContextAssembler` / `KeywordRetriever` 与主循环并行存在、从未被调用（已删除）。
现在 `prompt-budget` 已接入动态上下文块，由 `prompt-budget-wire.test.ts` 证明接线。
所以 tests2 的判断标准是：

1. **能证明接线**：优先走真实 `queryLoop` / engine seam，而不是只测模块函数。
2. **旧代码必须红**：每个修过的 bug 都要有一条在旧实现上失败的回归。
3. **断言负空间**：不只断言“有”，还要断言“没有”——没有重复、没有串台、没有静默停止、没有假 stub。
4. **确定性**：脚本化 provider、临时 `ORBLOOP_DATA_HOME`、不联网、不碰真实用户数据。
5. **分层诚实**：模块契约、运行时接缝、基准、真机冒烟分开标注，不把 spec 当成 live 覆盖。

## 四个测试层（T1–T4）

| 层 | 标记 | 跑什么 | 是否进 `npm run test:tests2` |
|---|---|---|---|
| T1 模块契约 | 🔵 | 单个类/函数的输入输出，mock 外部依赖 | 是 |
| T2 运行时接缝 | 🟢 | 真实 `queryLoop`、真实 tool executor、真 engine 子进程 | 是 |
| T3 基准 | 🧪 | 固定语料/固定任务的框架级指标（脚本化 provider） | 是 |
| T4 真机冒烟 | 🚨 | 真 CLI + 真模型 + 真 git/组 | 否，必须 `ORBLOOP_ALLOW_REAL=1` |
| N/A 规格 | ⏭ | 已清零：未实现特性的 `test.skip`（scout / tree / pitfalls）已删除 | 否 |

> ⚪ 标记表示“模块有测试，但不在 live path 上”。这类测试保的是模块行为，
> **不**能当成该能力已经接线的证据；接线由 🟢 用例负责。

## 套件地图（按不变量）

### 1. 上下文、目标与缓存

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `history.test.ts` | 🟢 | 每轮只追加本轮消息；两轮后 history 恰好 `env,u1,a1,u2,a2`（环境块只注入一次），没有整段复制 |
| `goal.test.ts` | 🟢 | 目标首轮注入、新任务替换、`继续` 保留；目标在 token 裁剪后仍被 pin 住 |
| `prefix-stability.test.ts` | 🟢 | 同任务 system prompt 字节稳定；动态块在历史之后、当前输入之前；`thinking` 模式透传 |
| `history-budget.test.ts` | 🟢/🔵 | pinned 摘要/尾部地板；按 token 预算裁剪；0 预算也不掐断当前回合 |
| `compression-pipeline.test.ts` | 🟢 | L1→L3→L4→L5→L2；L2 最后；L3 先于破坏性裁剪；当前用户回合保留 |
| `compression-trigger.test.ts` | 🔵 | 触发线是窗口的 85%，不是固定 80k；环境变量只能压到 95% 以下 |
| `context-summarize.test.ts` | 🔵/⚪ | `summarizeHistory`、digest、压缩 L1 offload；部分函数尚未接 live 管线 |
| `compaction-summary.test.ts` | ⚪/🔵 | 摘要封顶、硬截断、只留最新一条、summarizer 失败回退 snip |
| `context-summary-replay.test.ts` | ⚪/🔵 | 摘要行落盘/回放；恢复时只留最新一条 `SUMMARY_TAG` 行 |
| `prompt-budget.test.ts` | 🔵 | `packSections` 的硬预算/优先级/reserved/截断标记/边界 |
| `prompt-budget-wire.test.ts` | 🟢 | 真 `queryLoop` 动态块硬预算：高优先级 inbox 保留、最新消息优先、截断有标记、超量旧消息显式 omitted、chat 不进块 |
| `loop.test.ts` | 🟢 | 真 ReAct 循环：工具执行、压缩在线、重复工具硬停、400 回滚、图片历史 |
| `context-metering.test.ts` | 🟢 | 上下文计量：700KB tool_call 参数与 content 同量级、不重复计数、该回合触发压缩、真实 `promptTokens` 优先、超窗口只警告一次 |
| `bench-compression-token-ratio.test.ts` | 🧪 | 固定语料下 L1–L5 的压缩比，验证“压得下去且没有越滚越长” |

### 2. 完成、任务与编排

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `completion.test.ts` | 🟢 | 计划未完成时触发有限次 `[CONTINUE]`；`finish_task` 显式收尾且不再多调一次模型 |
| `p4-finish-edges.test.ts` | 🟢 | `finish_task(blocked)` 记录 `TASK_BLOCKED` 并清 plan/goal；连续两次 auto-verify 失败取消当前 step；autonomous/worker 工具可见性 |
| `task-tree.test.ts` | 🔵 | 从 transcript 重建任务树、实时 overlay、plan id 不冲突 |
| `subtasks.test.ts` | 🔵 | worker 工具授权、persona 边界、并发上限、结果只交付一次 |
| `subtask-cancel.test.ts` | 🔵 | 取消/超时/杀工具进程；取消后新任务仍可跑 |
| `workflow-engine.test.ts` | 🔵 | 顺序/并行 DAG、交互暂停/恢复、重试、取消、死锁、终态只触发一次 |
| `subtasks-security.test.ts` | 🔵 | SubtaskRegistry 真循环、注入守卫、工作区写/读门禁 |
| `concurrency-sandbox.test.ts` | 🔵 | `withConcurrency` 不重复领取/不拒绝；bash 危险命令分级 |
| `auto-verify.test.ts` | 🔵 | tsc/lint 探测、失败输出截断、防抖、超时按失败处理 |
| `bench-fixed-task-completion.test.ts` | 🧪 | 6 个固定任务的框架完成率（脚本化 provider；测框架，不测模型） |

### 3. 记忆归属与质量

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `memory-scope.test.ts` | 🟢 | 跨 session 读/删/forget 全部拒绝；新事实写 per-session 文件；旧共享文件回退与编辑收养 |
| `memory-migration.test.ts` | 🟢 | dry-run/apply 按 owner 拆分、备份、tombstone、幂等；并发迁移合并 tombstone；target 预存同 id 也 tombstone；`--rollback` 恢复 legacy/清理 session facts/tombstone |
| `memory-storage.test.ts` | 🔵 | update/remove/reload 合并；删除是终态，peer 写入不能复活 |
| `memory-extractor.test.ts` | 🔵 | 纠正/项目事实/偏好/代码风格提取时的 scope 与 confidence |

### 4. 多实例协同

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `groups.test.ts` | 🔵 | 组是 roster 不是频道；单 lead、一实例一组、会话轮换、策略门禁；autonomy 冷却/轮次/token 预算可配置且 patch 保留 |
| `group-workspace.test.ts` | 🟢 | 真 engine 子进程：组工作区写进 group.yaml 和每个成员的 meta |
| `inbox.test.ts` | 🔵 | note/ask/reply、kind=task/status/result/question/chat、thread 配对、read-once、路径穿越拒绝；chat 进 prompt 前被丢弃；已读消息 7 天清理，未读/坏文件保留 |
| `autonomy-gate.test.ts` | 🔵 | patrol/always 仅 lead、interval+fingerprint 双门禁、on-message 冷却、滚动小时轮次/token 上限 |
| `group-protocol.test.ts` | 🔵 | 自动回执分型（lead=status / member=result）、member 被 peer 叫醒时 CC 主管；member 被 `result` 叫醒时不自动 ACK |
| `group-budget.test.ts` | 🔵 | groups/<id>/autonomy-spend.jsonl 的跨实例滚动小时 turn/token 账本；坏行/过期记录忽略；超过一小时/32KB 自动 compact |
| `ask-dedupe.test.ts` | 🔵 | 同一 target+question 2 分钟内不重复发送；per-turn 4 次 / per-target 2 次预算与重置 |
| `p2-group-integration.test.ts` | 🟢 | 真 `queryLoop`：lead 自动回 status、member 自动回 result + CC lead、chat 标记已读但不进 prompt |
| `group-loop-guards.test.ts` | 🟢 | 真实 group 矩阵（result-only 不 ACK/不 CC、混合 result+task 只回 task、lead task 不重复、question、无 group、lead status）；ask 4/2 预算、去重不计数、每轮重置、发送失败可立即重试 |
| `group-autonomy-wake.test.ts` | 🟢 | 真 inbox → `autonomyTick` → runner → `queryLoop`：result-only 唤醒/无 ACK/无 CC、peer task 回 result+CC、lead task、legacy 无 kind、question、ask/reply 不唤醒、lead status |
| `p2-finalize.test.ts` | 🟢 | `[FINALIZE]` 只催一次；reasoning 成员抑制；`group_report` 仅 lead、发事件、清 pending |
| `responder.test.ts` | 🔵 | 后台应答器：只读工具、busy 跳过、at-most-once、不自动回 note；v1.25.12：对方提问/引用/工具输出显式声明为数据而非系统指令；group lead prompt 含环境 + `orbloop_notify` |
| `blackboard.test.ts` | 🔵 | 跨实例状态持久化、过期清理、原子写 |
| `file-lock.test.ts` | 🔵 | 跨进程互斥、stale lock 回收、读-合并-写不丢更新 |
| `port-fallback.test.ts` | 🔵 | EADDRINUSE 端口回退、真实端口上报 |
| `smoke-multi.ts` / `smoke-groups.ts` | 🚨 | 真机 3 实例/群组冒烟；默认拒绝运行，需显式允许 |

> P0 协议契约与残余风险见 [docs/group-protocol-contract.md](../docs/group-protocol-contract.md)；真实 group/inbox 夹具在 `helpers/group-harness.ts`（每个用例独立 group + 临时 dataHome + seam 状态重置）。

### 5. 技能

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `skill-discovery.test.ts` | 🔵 | `skills/claude-code/<name>/SKILL.md` 两层布局可被发现；根目录 `canHandle` 正确 |
| `skill-installer.test.ts` | 🔵 | 注入 fetcher：失败不写 stub/清空目录、坏响应拒绝、API 失败回退 raw、空目录重试、`loadReport` 报无效目录、完整内容不截 12k |
| `skill-registry-conflict.test.ts` | 🔵 | 优先级 project > user > import > builtin、版本 `v10 > v2`、同级同版本 alias 决策、project 覆盖 user、project+import 去重 |
| `skill-content.test.ts` | 🟢 | `load_skill` 20k 分页 + offset 回调；load_skill 30k 上限不被 8k 截断，其他工具仍 8k |

> 缺口：完整 `SkillCatalog` 统一（installer/registry 仍是两套扫描）未做；`addManifest` 的 `name-2` 实际别名落盘路径只由冲突决策覆盖，尚未用两个真实 adapter 触发端到端。

### 6. 会话与持久化

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `session-persistence.test.ts` | 🔵 | transcript 回放、resume、checkpoint、rewind、fork、pinned 重入、usage 持久化 |
| `run-state.test.ts` | 🔵 | 从 session-state 读取 goal/todos/tasks；坏 JSON 返回空；TaskRegistry.restore 重建父子索引 |
| `run-state-write.test.ts` | 🟢 | `saveSessionState` 真的写入 goal + todos，供下一次 resume 恢复 |
| `run-state-resume.test.ts` | 🟢 | `resume` 把旧历史加载进新 sessionId 后，goal 归属当前 session；首轮“继续”不替换恢复的 goal |
| `session-continue.test.ts` | 🔵 | `orbloop continue <id>` 目标解析：全 id/唯一前缀、歧义/缺失拒绝、live 实例占用拒绝、exited/stale 放行 |
| `session-switch-disabled.test.ts` | 🟢 | `/session <id>` 拒绝切换，当前 history/goal 不被 target 覆盖 |
| `transcript-bounded.test.ts` | 🟢 | 大 transcript 尾部窗口回放、行边界、resume 截断 warning+系统标记、task-tree 截断标记；summary 阈值常量对齐 |
| `transcript-boundary-adversarial.test.ts` | 🟢 | P1 边界：窗口恰好落在行首保留首行、行中切+中文 UTF-8+CRLF、阈值相等/追加、resume 在 TOOL_RESULT/TOOL_CALL 边界无 orphan/未决 tool_calls、截断 marker |
| `session-gc.test.ts` | 🟢 | 年龄/总量 GC、keepRecent/当前/live/recent-exit 保护、checkpoint 保留、oversized 仅告警、trash TTL、dry-run |
| `session-gc-adversarial.test.ts` | 🟢 | P1 破坏性：坏心跳保护、foreign/链接目标不跟删、trash 名冲突不覆盖、二次幂等/future mtime、trash TTL 从移入时间算、run-state 非隐式 pin |

> 会话/GC 契约与 P1 修复记录见 [docs/transcript-gc-contract.md](../docs/transcript-gc-contract.md)。

### 7. LLM 与配置

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `openai-provider.test.ts` | 🔵 | SSE 分片重组、并行 tool call 累积、usage/cache 字段归一化、`thinking` 四态、401 分类 |
| `abort-signal.test.ts` | 🟢 | provider 把 signal 传给 SDK 请求选项；abort 中止流且不重试；queryLoop 对抛错/正常结束两种 abort 都停止、不继续；真实本地 SSE 流被 SDK 取消 |
| `retry.test.ts` | 🔵 | 统一错误分类（`Connection error.`/`socket hang up`/undici AggregateError/超时/DNS 同一张表）、两本账分离（同请求重试 transport 1 / 429+5xx 2，其余 0；413/400 只允许形状恢复）、1s/2s 退避、30s 单次上限、429 **与 5xx** 的 `Retry-After` 取大值、`TimeoutError` 归为 timeout 而非用户取消、`status 500` 文本含 `aborted` 仍按 5xx、不可重试短路、用户 abort |
| `config-loader.test.ts` | 🔵 | 四层配置合并、环境变量别名、坏 YAML 跳过、路径一致 |
| `provider-factory.test.ts` | 🟢 | v1.25.10：无可用 key 的 provider 不创建、legacy 无 key 不伪造、`isNoProviderError` 精确匹配；v1.25.10 gate 修复后补 `missingProviderKeyEnvs()`（只报配置里的 `${ENV}`，不把 providers:[] 当缺 key） |
| `startup-guidance.test.ts` | 🟢 | v1.25.9：当前工作区行、危险目录警告不阻塞、非 TTY 提示、缺 key/缺 provider 三段提示、80 列；v1.25.10：缺服务商门可达、模板 baseUrl/模型占位；gate 修复后补 OpenAI-only 配置无需 DEEPSEEK_API_KEY 即可启动、缺 OPENAI_API_KEY 时提示指向实际 env；v1.25.14：banner 只有两行（版本弱化在品牌名后）、状态行 `当前工作区：<中间省略>·供应商·模型` 不含权限模式、`shortenPath` 保留最后一级、三档字形检测（unicode/compat/ascii 由程序判断）、`ORBLOOP_NO_BANNER`、恰好一行「试试」按目录形态三选一、更新提示只挂在 idle 状态栏 |
| `update-check.test.ts` | 🟢 | v1.25.14：`ORBLOOP_SKIP_UPDATE_CHECK=1` 只认 `1`、版本比较（相等/更旧/短版本/垃圾串都不算更新）、`tag_name` 解析、注入 fetch 下「只报更新 + HTTP 失败返回 null」、请求必带 `AbortSignal` 超时 |
| `readme-banner.test.ts` | 🟢 | README banner 代码块与真实 REPL stdout 逐字节相等（不 trim、只去 ANSI）；v1.25.14 重录为两行，并加 `TERM=dumb` 纯文本形态与 `ORBLOOP_NO_BANNER=1` 形态两条 |

### 8. 工具、安全与执行

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `tool-execution.test.ts` | 🔵 | executor 的 schema/预算/可见性门禁、输出截断、bash 接线、shell 环境构造 |
| `config-server-security.test.ts` | 🟢 | `/switch` 服务只绑 127.0.0.1；Bearer/cookie/query token；Host/Origin 防重绑定/CSRF；body 64KB 上限；`/api/env` 只返回 key 存在；POST 拒绝 envVars 写入（空对象兼容）；原子写；未知路由 404；空闲 TTL 自动关闭且活动会重置计时 |
| `file-tool-limits.test.ts` | 🟢 | read/edit/write 8MB 上限（env 可调）、超限拒绝且不改文件、≤200 行长行输出仍截断、whole 不读旧文件可收缩大文件、redact 保留 key/覆盖 .env/sk-/ghp_/Bearer、write append 上限、结果大小上限 |
| `permission-mode.test.ts` | 🟢 | `ask`/`accept-edits`/`bypass` 策略矩阵；queryLoop 下 accept-edits 只放行 edit 类、bypass 放行 bash/write、ask 非 TTY 拒绝；切换模式清缓存；bypass 不绕过硬门禁（系统路径写仍被拦、危险 bash 仍判 dangerous） |
| `permission-mode-bootstrap.test.ts` | 🟢 | 子进程跑**真 `bootstrap()` + 真 ConfigLoader/env**：项目 YAML `defaultMode: bypass` 生效；`ORBLOOP_PERMISSION_MODE=accept-edits` 覆盖 YAML `ask`，放行 write、拒绝 bash；不调用 seam.setPermissionMode |
| `tool-allowlist-consistency.test.ts` | 🟢 | Responder allowlist 与 README 工具表里的 `orbloop:*` 必须真实注册（防 `orbloop:cat` 类幽灵工具） |
| `coverage-gates.test.ts` | 🟢 | per-module 覆盖率门槛：达标通过、行/分支回退失败、缺模块失败；`repl.ts` 已纳入 ratchet 硬门槛 |
| `prompt-golden.test.ts` | 🟢 | Phase 2 特征测试：plain / second turn / autonomous 三种场景的 systemPrompt、规范化动态块与 messages 与重构前 fixture **逐字节一致**；跨平台只允许 `<REPO>`/`<HOME>` 两个路径占位符（第三个即红），且分隔符只在这两段替换出来的路径内归一，其余字节不动，Windows/Linux 共用一份 fixture |
| `prompt-module.test.ts` | 🟢 | 抽出的 `runtime/prompt.ts`：前缀/目标锚/角色/群组/记忆/失败/技能/子任务/inbox/预算截断/ask 指令/history 清洗；v1.25.12：TRUST & DATA、dynamic 外部块 `[UNTRUSTED]`、无静态工具清单/无 FQN 冒号名、`AUTONOMOUS_TOOL_NAMES` 覆盖全部允许 FQN；P1：真实 resume 标志、Available Recipes 索引、skills 边界政策；P2：recent 文本不重复注入（多模态提示保留）、绝对规则软化；P3：静态段压缩 + RECIPES config gate + FQN 收尾；P4：autonomous/read-only 模式按工具面裁剪静态段与动态索引；v1.25.13：单实例不注入 name+id（仅有效分组 roster 才注入）、悬空分组成员不注入、`ORBLOOP_ROLE` persona 仍生效 |
| `prompt-contract.test.ts` | 🟢 | v1.25.12：normal / autonomous / read-only 三种提示词里出现的每个 `orbloop_*` 工具名必须属于该模式实际工具面；工具描述不得含陈旧目录/“never retry”冲突/冒号交叉引用；main↔worker 共享 `TRUST_DATA_RULE`；SESSION_SUMMARY 含密钥禁抄规则 |
| `prompt-wiring.test.ts` | 🟢 | v1.25.12：真 `queryLoop` + seam 验证 normal/autonomous 段接线、workflow registry → `Available Recipes` 动态注入、`resumeNoticePending` 一次性消费（长历史不误报） |
| `post-turn.test.ts` | 🟢 | 抽出的 `runtime/post-turn.ts`：auto-learn 顺序与跳过条件、todo 清理、自动回执/CC、group spend |
| `model-call.test.ts` | 🟢 | 抽出的 `runtime/model-call.ts`：provider 请求字段、流式 text/tool/usage 累积、abort 钩子生命周期、抛错/正常结束两种 abort、usage/telemetry/持久化/autonomous 记账 |
| `tool-batch.test.ts` | 🟢 | 抽出的 `runtime/tool-batch.ts`（v1.24.1 增简单 `mv` before/after + source delete/FILE_WRITTEN 回归）：危险工具预检/拒绝、autonomous & 跨组硬拒绝、finish_task 清 todo/goal/taskRegistry、auto-verify 反馈与两次失败取消、IN/OUT/spinner/abort 顺序 |
| `runtime-state.test.ts` | 🟢 | Phase 5 显式 RuntimeState/TurnState + Phase 5c：state/services 分离、typed domains、fresh services、无 `undefined as any`、create/reset 独立默认值；seam 写穿 state；reset 清理 |
| `security-p1.test.ts` | 🟢 | v1.5.0 P1：SSRF IPv4/IPv6/编码回环/协议/重定向路径；curl 需授权；skill 名路径穿越；MCP 默认需批准；docker argv；notify plan；search ReDoS guard；pinnedRequest 连接/Location/大小/超时 |
| `wechat-shared-runtime.test.ts` | 🟢 | v1.15.0：WeChat 走共享 bootstrap/handle.query（不再有独立 ReAct loop）；只读 allowlist 在 schema(mkTools)+ToolExecutor 双重强制；v1.24.3：WeChat 安装 one-way read-only base，bootstrap 失败/畸形只清 runtime narrowing、不重开写工具；canonical 策略 alias |
| `wechat-entrypoint.test.ts` | 🟢 | v1.25.3：CLI `repl.ts` 不再内联 `createWechatServer`/`cloudflared`；`npm run wechat` → `wechat-bot.ts` → `createWechatSharedRuntime`（锁在 import 前）；README 独立只读入口/不自动启动；v1.25.4：`.env` 凭据 + `WECHAT_PORT` 被 bootstrap 后动态 import 的 server 读取，bot 启动 `/health`；缺 WECHAT_* 时 fail-closed 退出 |
| `wechat-server.test.ts` | 🟢 | v1.25.3：真实 HTTP handler——health/404/坏签名 403；加密 URL 校验回显；加密文本回调→UNTRUSTED→注入 query→加密被动回复；enter_agent 事件不调用 query；v1.25.4：POST 坏/缺签名与过期时间戳 403 且不查询、同签名重放去重、默认仅绑定 127.0.0.1 |
| `bin-launch.test.ts` | 🟢 | v1.25.4：`bin/launch.js` 把参数原文传给 `node + 本地 tsx`（空格/`%`/引号/空串不重写）；脚本路径为包根绝对路径、子进程 cwd 固定为用户当前目录（不 chdir 到包目录），调用方 cwd 里放诱饵 `src/repl.ts` 也不会被执行；真实 `bin/orbloop.js sessions`（cwd=临时目录）烟测、无 DEP0190/无 shell 层 |
| `command-classifier-windows.test.ts` | 🟢 | v1.9.0 P0：Windows/PowerShell/cmd 破坏性命令、凭据移动、base64/下载→shell、EncodedCommand 等；无害命令误报控制 |
| `cost-limits.test.ts` | 🟢 | v1.10.0：pricing/cache 估价、env 覆盖、按天 rollover、queryLoop 在 turn cost 上限前停止（不进工具） |
| `config-wiring.test.ts` | 🟢 | v1.10.0：toolAliases 解析；bash.enabled=false 真阻断；bash cwd 跟随 selected workspace；contextMerge 死配置已删 |
| `file-lock.test.ts` | 🟢 | v1.10.0：strict lock 失败不执行 fn；活锁不被 TTL 抢；bestEffort 显式 opt-in；仅释放自己的 token；原有 stale/双进程串行测试 |
| `rewind-durability.test.ts` | 🟢 | v1.11.0：checkpoint transcript boundary；rewind 截断 post-checkpoint 事件；resume 不复活旧轮次；legacy 仅内存+warn；文件不恢复明确警告 |
| `memory-persistence-failure.test.ts` | 🟢 | v1.12.0：MemoryStorage 写失败（tier 不可写）必须向调用方抛错，不静默丢事实/墓碑 |
| `bash-central-gate.test.ts` | 🟢 | v1.12.0：ToolExecutor 在 classifier 未接线时 fail-closed 拒绝 orbloop:bash；接线后正常执行 |
| `error-report.test.ts` | 🟢 | v1.13.0：reportError 记录非致命错误、忽略 ENOENT、quiet env 只静音 stderr、clear/recent 诊断；v1.24.3：相同错误合并计数/stderr 5min 去重、primitive/circular/坏 stderr、200 条淘汰、非 git resume 不误报；v1.25.13：`expected: true` 显式豁免（记录但不打 stderr）、`execFileSync` 非零退出补 `EXIT_<status>` code；#93：错误行走系统行（`✕` + 缩进 + 前后空行，`[orbloop:error]` 不再在行首），并且写 stderr 前让出 #98 的进度行、写完 reclaim（spinner 活跃时既不盖帧也不被下一帧擦掉） |
| `shell-harness-registry.test.ts` | 🟢 | v1.25.13：注册表探针（可注入 platform/sysRoot/existsFile/exec）——缺键（`status:1`、无 `code`）标 `expected` 后**不产生 stderr** 但仍进诊断；超时/非 ENOENT 真异常照常上报；`InstallPath` 解析去重、非 win32 与缺 `reg.exe` 短路 |
| `instance-identity.test.ts` | 🟢 | v1.25.13：实例名优先级 env → `coordination.name` → 固定默认 `orbloop`（**不再**取会话 ID 前 8 位＝当天日期）；metrics 快照兜底名同一规则，显式实例名原样发布 |
| `secret-redaction-breadth.test.ts` | 🟢 | v1.16.0：PEM/AWS/GitHub/Slack/Google/Stripe/npm/JWT/Basic/URL creds/JSON 密钥键脱敏；正常配置不误伤；read 工具集成 |
| `proxy-credentials.test.ts` | 🟢 | 代理凭据（`HTTPS_PROXY=http://user:pass@host:port`）不进子进程、不留文案：`stripProxyCredentials` 抽取（http/socks5/无 scheme/**带引号**/`NO_PROXY` 列表/路径里的 `@` 不误伤/多 `@` 循环剥净/幂等）；`scrubProxyEnv` 覆盖大小写与任意 `*_PROXY` 后缀、其它变量逐字节不变、不改入参；**真子进程**断言（`orbloop:bash` 里 `process.env.HTTPS_PROXY`、MCP stdio server 自报 env）只拿到 `scheme://host:port`；错误文案（`原文：`/`当前接口地址：`）、`SYSTEM_ERROR`/聊天/记忆事实、transcript 落盘 JSONL、ui-log（含跨块切分）全部是 `***@host:port`；文本侧不跨 JSON 字段边界、不吃中文无空格散文（`redactProxyCredentials` 要求 userinfo 里有 `:`）；`redactSecrets` 统一一个占位符并覆盖 `socks5://` |
| `wechat-shared-e2e.test.ts` | 🟢 | v1.17.0：真实 bootstrap + 本地 SSE stub 的 WeChat E2E；schema 无 bash 且 marker 未写；allowed read 经 ToolBatch；真实 transcript |
| `worker-tool-policy.test.ts` | 🟢 | v1.17.0：worker schema 排除 dangerous write/edit/bash/rm 与 coordination 工具 |
| `command-actions.test.ts` | 🟢 | v1.18.0：递归删除路径判定（workspace/allowed=caution；home/outside/system/敏感/未解析=dangerous）；wrappers/cd/find/xargs；cwd 敏感；写意图 skip/scan 表；v1.24.1：`mv`/`Move-Item`/`ren`/`Rename-Item`/`git mv` 强制 before-after、`git checkout` 等可删除 git 写操作；#112：`scanDeleteTargets()` 共用抽取（通配符前缀、`git clean` 目标、非递归删除也抽取，运行时目标只报未验证） |
| `snapshot-dir-tree.test.ts` | 🟢 | v1.18.0：hoist 后快照保持 workspace/allowed 过滤、跳过目录、symlink/junction 排除、diff 语义；v1.24.1：mv 出工作区/重命名 source delete + dest write |
| `jit-secret-persistence.test.ts` | 🟢 | v1.19.0：JIT secret 落盘复用（session token 重启有效；one-shot 不重放；revoke 持久）；secret/tokens 0o600；writePrivateFile；#59：session 通配 token 校验不过 write/edit/rm/bash（旧版无字段的 token 走默认豁免）、单工具 token 只匹配自己、`excludedTools: []` 才真的全放、审计行带 triggerTool/grantedScope/excludedTools，改宽 scope 会让 HMAC 失效 |
| `autonomy-controller.test.ts` | 🟢 | v1.20.0：autonomy 控制器显式注入 state/gate/budget/groups；消息唤醒 lead；CLI/无 runner inert；v1.25.12：peer notes 走 `[UNTRUSTED]` 注入检测，指令改用 schema 工具名 |
| `persist-state.test.ts` | 🟢 | v1.21.0：owner/role/usage meta、saveSessionState 截断/失败隔离、applyRunState goal 绑定、fork transcript、archive 备份 |
| `private-files-acl.test.ts` | 🟢 | v1.21.0：Windows icacls 去继承/仅用户+SYSTEM+Admins；append 重新加固（Linux 早退）；icacls 被子进程策略拦截（spawn EPERM / 被终止且无输出）时按签名 skip（断言失败仍 fail）；注入子进程覆盖运行时降级：写盘成功只提示一次、不报 error |
| `headless-policy.test.ts` | 🟢 | v1.24.3：runtime narrowing 无 base 行为、自定义 base + late env 交集、set/clear/enable 不放宽、env 在 import 前锁定子进程 |
| `mcp-output-sanitize.test.ts` | 🟢 | v1.23.0：MCP 输出/描述/错误走 sanitizeExternal；clean 包 UNTRUSTED；注入告警；circular fallback；repl 注册静态检查；v1.24.1：8KB 分页/无损取回/全量注入扫描/reader 错误/静态 wiring；v1.24.2：7950 字节 near-boundary wrapper 预算（最终输出含 UNTRUSTED/告警/footer 计入 8KB） |
| `mcp-client-wiring.test.ts` | 🟢 | v1.24.0：真实 stdio 子进程 MCP server 接线（initialize/tools/list/tools/call/error/auto-connect/disconnect）；mcp/client 覆盖率 93.43% |
| `permission-ask.test.ts` | 🟢 | v1.24.0：权限询问抽取模块——模式/cache/delegate/caution/JIT 授权/并发串行（非 TTY 路径）；#59：`[a]` 只签单工具（token 绝不 `tool:"*"`）、`[A]` 两段式（首键不产生 cache/token/审计，**二次确认只认字面 `y`**：回车/空格/换行/空输入一律取消）、桌面 all 必须由确认对话框再答一次 all、write/edit/rm/bash 不接受 all 且提示里不提供 `[A]`、session 授权不放行 write/bash、拒绝零 token、提示写明「其它所有工具」含 curl/docker/db/groups |
| `grant-scope.test.ts` | 🟢 | #59：授权范围模型——`write/edit/rm/bash` 是唯一的 session 通配豁免集（跨 `orbloop_`/`orbloop:`/adapter 前缀都识别）、`curl/docker/db/groups` 是「仍被覆盖」的示例集（提示必须照实说，不能读成只读）、显式 `excludedTools: []` 才真的覆盖全部（bypass）、提示文案与 token 的 `triggerTool`/`grantedScope`/`grantedTools`/`excludedTools` 同源、空/未知名不落成 token 范围 |
| `permission-summary.test.ts` | 🔵 | v1.25.0：桌面权限可读摘要——bash/write/edit/rm/mkdir/web/mcp/未知工具标题、目标、caution/explicitOnly、内容预览边界、密钥脱敏、循环/畸形 args 不抛错 |
| `desktop-protocol.test.ts` | 🟢 | v1.25.0：真实 engine 子进程——`status` 快照、`permission_request.summary/caution/explicitOnly/expiresAt`、allow/deny + `permission_resolved`、未应答 `permission_timeout` 自动拒绝、`file_diff` 非 git 创建/修改/删除基线 |
| `file-diff.test.ts` | 🔵 | v1.25.0：内存 pre-image + unified diff——新文件/修改/删除/未变/无基线/CRLF/二进制/超大/目录/预算淘汰/截断/会话隔离/clear；first capture wins；结果路径绝对、header 相对 |
| `read-only-toolset.test.ts` | 🟢 | v1.24.0：`ORBLOOP_READ_ONLY=1` 只读 allowlist、ToolExecutor 中央拦截、README 安全边界/硬路径静态检查；v1.24.1：单向 latch、set/clear 不能放宽、WeChat bootstrap 失败不清锁、`.env` 晚加载子进程探针 |
| `environment-context.test.ts` | 🟢 | v1.25.12：每轮 `<environment_context>` 全部由 guard 自己的函数/常量生成（读写根、`allowedWritePaths` 的读+写语义、scratch、只读会话、secret 开关、protected 写/删段、`~/.ssh`、平台/shell、`path_style`、`python_command`、`network_profile`）；`ORBLOOP_NETWORK_PROFILE=global` 去掉中国镜像提示；把块里对同一路径的结论与真 `guardRead`/`guardWrite` 逐条对拍；内容哈希不变不重发、换权限模式原地替换；块永不进 system prompt；静态扫描钉住 `readOnly` 覆盖只属于 live-eval——`src/` 下任何调用点带该覆盖即按 `file:line` 报错 |
| `daily-cost.test.ts` | 🟢 | v1.23.0：全局日桶 rollover/损坏/4 子进程并发累加不丢更新；v1.24.1：坏文件隔离+bak/seed 自愈、cap fail-closed、旧日/坏 backup、IO error 不误隔离、pending seed 对账 |
| `engine-protocol-e2e.test.ts` | 🟢 | v1.23.0：真实 engine.ts 子进程 JSONL 协议——config/session/workspace/preview/files/groups/kb/skills/workflows/query/checkpoint/fork/translate/git/config_set/clear/errors + 干净退出 |
| `engine-api.test.ts` | 🟢 | v1.21.0：10 条真实集成测试——workspace set/get、checkpoint/rewind、clearHistory、fork、memory CRUD、workflow、preview、translate、JIT/instances/task tree |
| `caution-policy.test.ts` | 🟢 | v1.6.0：caution 模式（普通重定向 safe；publish/docker rm/rm -rf/git clean/branch -D caution）；默认 confirm、env 覆盖；bypass 下 confirm 不自动放行、warn 兼容、block 硬拒 |
| `model-recovery.test.ts` | 🟢 | v1.7.0 Phase 7：auth/balance 致命；#86 两本账——同请求重试 `正在重试（第 n/N 次，原因：…）` + `N 次重试都失败`，形状恢复 `正在压缩上下文后继续（第 n/N 次恢复）` / `正在换一种做法（第 n/N 次恢复）` + `2 次压缩恢复后仍失败` / `换做法后仍失败`，413/400 的日志里不出现「重试（第 n/N）」；#89 D1 预算（传输层 1、429/5xx 2、配置类 0；413 = 2 次压缩恢复、400 = 1 次换做法，独立计数不占重试预算）；5xx `Retry-After` 生效；`SYSTEM_ERROR` 同时报两本账（`recoverable` 不等于「属于重试」）；#81 瞬态失败不写记忆、可行动失败写具体事实并按 fact 去重；用户 abort 不解释不记忆 |
| `slash-commands.test.ts` | 🟢 | Phase 6 slash 域模块：help/memory/skills/sessions/tasks/history/instances/groups/send/sandbox/metrics/diff/debug/recipe/workflow fallback/unknown 建议 |
| `security-seams.test.ts` | 🟢 | 安全缝：每轮仅 1 条 USER_INPUT；junction/symlink realpath 守卫；`.git/.orbloop/.claude/.env` 保护与 rm 大小写；git/search/grep/find 无 shell 注入；密钥 env 剥离与输出脱敏；GBK TextDecoder |
| `turn-limits.test.ts` | 🟢 | 硬步数/墙钟/token 上限；换工具循环也会停；runModelCall 显式 timeout 中止 provider signal；v1.25.15：停止原因带 `at step N/M`、pre/post 两种时机分口径（`post` 点名未执行的工具）、steps / LLM 回复 / 工具调用三计数（只在两者不等时追加定义串）、`TURN_LIMIT_EXCEEDED` 带 `llmCalls`/`toolCalls`/`pendingToolCalls`/`phase`；停止提示在**终端**与桌面通道（`errToChat`）是同一串文案（pre/post 各一条，逐字比对，含英文原因串与步数分母），另有一条**完全不设 engine sink**、只捕获 stdout 的断言，防止终端输出再退回 `errToChat` 的条件里 |
| `bash-path-gate.test.ts` | 🟢 | v1.25.15：bash 的字面路径门——重定向/写类/读类目标解析成绝对路径、引号里的 `>` 不算写、`/dev/null` 等设备名不打扰、裸词不当路径；`.git`/`.orbloop`/`.env` 与越界读写被拒且**不弹第二个窗**、工作区内递归删除放行、含受保护段仍拒并给出替代做法；`node -e`/`bash -c`/`sed -i`/`find -delete`/`xargs`/`$( )`/通配符各报一条缺口，纯静态命令静默，拒绝时也保留缺口行。**#112 删除门补口**：删除目标改由 `scanDeleteTargets()` 统一抽取后喂 `judgeBashDeletePath()`（gate 里不再有第二份删除清单，`shred` 也并进同一抽取）——通配符按**所有**模式段判（`node_modules/*`、`*`、`*/`、`*node_modules*`、`*modules`、`[a-z]*`、`.env*`、`packages/*/node_modules`、`../x/*` 阻断，`dist/*`、`dist/*/`、根下 `rm -f *.log` 放行且保留通配符 gap）、`cmd /c rd|del|erase /s` 与 `Remove-Item -Recurse`（跨平台判）、`bash -c`/`sh -c` 内层字符串、`git clean -f`（无 pathspec 取实际 cwd，`-n` 不算删除）、大括号展开（`{node_modules,dist}`、`.git{,.bak}` 按展开后的词逐个判，序列 `{1..9}` 与 extglob `@(…)`/`!(…)` 报未验证）`；`xargs` 后删除动词的字面操作数进同一道删除门（`xargs rm -f .env` 硬拒、`xargs rm -f node_modules/a.txt` 需确认、`xargs -0 rm -f '*.key'` 与 `rm -f '*.key'` 同结论、`xargs rm -rf node_modules` 与 `rm -rf node_modules` 同结论，带 `-n`/`-I`/`-P` 也一样），命令行上没有字面操作数时仍只留一条 gap 行且文案写明「完全来自 stdin/管道」（不记两本账）；**#125**：`find -exec <删除动词>` 的操作数进删除门（不论内层 `rm` 带不带 `-r` —— `find node_modules`/`find .` deny，`find build`、`find dist -name '*.tmp'` 照旧放行，内层目标仍只留缺口行，文案写明「内层删除目标未验证 / 删除门只判了起始目录」）；**#125 第二步**：只有表达式带 `-maxdepth 1` 且是纯合取时，`-name`/`-iname` 模式才按 `<起始目录>/<模式>` 当直接子项、复用 `rm` 的通配符读法（`find . -maxdepth 1 -name '.env*'`、`-name node_modules`、`-name '.git'` deny，`-iname '.ENV*'` 大小写不敏感同判，`find . -maxdepth 1 -name '*.tmp' -delete` 与 `rm -f ./*.tmp` 同结论放行（口径 C 之后改为需确认，见本条末尾）；`find . -delete` 不带模式仍拒；`find build -exec rm {} +`、`-O2`、多 `-exec` 均不回退；`find $DIR`、`find . -name "$PAT"` 仍只报未验证）；**PR #130 评审的四类漏判**：`-name` 默认匹配任意深度的 basename，所以没有 `-maxdepth 1` 的 `find . -name '*.tmp' -delete`（工作区里带 `node_modules/pkg/a.tmp`、`.git/x.tmp`、`.orbloop/config.yaml`）退回判起始目录 → deny 且一个文件没删、`-maxdepth 2` 同理；`!`/`-not`/`-o`/`-or`/`-prune`/`(`/`)`/`,` 让模式变成补集（`find . ! -name '*.keep' -delete`、`-prune -o -delete`、`-o -delete`）→ 退回起始目录 deny；`-exec`/`-execdir`/`-ok`/`-okdir` 内层的 `-name`/`-maxdepth` 不是 find 自己的谓词（`find . -exec echo -name '*.tmp' \; -delete`）→ 只判起始目录 deny；`-path`/`-regex`/`-ilname` 这类未读的收窄谓词（`-path './node_modules/*'`）不放行 → 退回起始目录 deny；`-maxdepth 1` 下 `-delete` 命中的目录只有空的才会被删（子项在 depth 2 不被访问，find 报 `Directory not empty`，内容不会删），缺口行按此写、真正递归的是没有 `-maxdepth` 的宽范围删除；PowerShell 表达式（`-Path (Join-Path …)`、`$env:X`、管道接 `Remove-Item`）不再被拆成「工作区内字面路径」放行，改报未验证；`npm run clean`/`sh script.sh`/`make clean` 实测零缺口零提示（README 按此写）；**PR #130 评审第二轮**：`-maxdepth` 取**最后一个**生效值（`-maxdepth 1 -maxdepth 3`、`-maxdepth 1 … -delete -maxdepth 5` → 退回起始目录 deny，`-maxdepth 3 -maxdepth 1` 才 scoped，`-maxdepth 01` 不放宽）；`.env.` 前缀保护从模式侧也可见（`find . -maxdepth 1 -name '.env.*'`、`*.local`、`[.]env.local`、`?env.local`、`-iname '*.PRODUCTION'`、`rm -f ./.env.*` 全部 deny 且真跑一个文件没删，`*.tmp`/`*.log`/`build/*` 不受影响，根因是 `guardedNameFor()` 这一处共享读法、与 #112 同根）；**#127 复核**：`find` 的**每个** `-exec`/`-execdir` 子句都算（删除写在第二个也 deny）、路径前的 `-L`/`-H`/`-P`/`-D`/`-O` 不算起始目录、PowerShell 无空格逗号先拆数组再判表达式（`(Join-Path …),node_modules` 里写明的 `node_modules` 仍 deny）、命令串里的 `rm`/`del`/`erase`/`rd`/`rmdir` 别名与 `Remove-Item` 同判（POSIX 的 `rm` 不受影响）、表达式只跳过自己（同条命令写明的 `node_modules` 仍 deny）、`build,node_modules` 按逗号数组拆成两个路径判而 POSIX 逗号仍是文件名；不可静态确定时 `[delete-gate]` 提示钉在输出第一行（`split("\n")[0]`）；**PR #130 评审第三轮**：`findExpressionWords()` 认「带一个参数的谓词」（`-name`/`-iname`/`-path`/`-type`/`-size` 等 29 个），模式值不再被当 exec 操作符——`find . -maxdepth 1 -name '-exec' -o -name '.env*' -delete`、`-iname '-execdir'`、`-name '-ok'`、`-name '-okdir'` 四条实测（GNU findutils 4.9.0）都会删掉 `.env.local`/`.env.production`，现在全部 deny 且真跑一个文件没删；`find . -maxdepth 1 -name '-exec' -delete` 的 `-delete` 仍被识别（按 `./-exec` 判）、`-ok` 后面的第二个 `-name` 模式也不会被吞；`find -exec` 缺口行只在真有子句时出现；**PR #130 口径 C（维护者定，`.env.` 通配符转需确认）**：删除通配符分三档 —— 硬拒（能落到 `.git`/`.orbloop`/`.claude`/`.env` 的：`find -name '.env*'`、`*.local`、`[.]env.local`、`?env.local`、`-iname '*.PRODUCTION'`、`rm -f ./.env.*`，以及根上的放开型 `-name '*'`（matchesAll → 工作区根），断言里额外确认它们**没有**降级成 needs-approval）、需确认（能命中 `.env.` 开头名字但落不到上面名单的：`find . -maxdepth 1 -name '*.tmp'`/`'*.bak'`/`'*.old'`/`-iname '*.TMP'`、`powershell -Command "Remove-Item -Force *.bak"`、`cmd /c del /s *.bak`，理由文案是「这条通配符会命中 `.env.*`（如 `.env.tmp`）」且不复用字面名的出口句）、放行（碰不到 `.env.` 的收窄型模式 `report-*`，以及 bash 的 `rm -f *.tmp`/`*.log`/`rm -rf build/*` —— bash 的 `*` 不匹配点开头文件，`find -name` 与 PowerShell/cmd 的匹配点文件）；`*.tmp` 那条真跑一次确认非 TTY 下被拒且文件还在，`report-*` 仍能删；**PR #130 评审第四轮**：元数表补齐「带文件参数」的 find 动作 —— `-fprint`/`-fprint0`/`-fls`（各 1 个文件名）、`-fprintf`（2 个：FILE、FORMAT），连同 `-maxdepth`/`-mindepth`/`-regextype`/`-samefile`/`-context`/`-files0-from`/`-anewer`/`-cnewer` 与 `-newerXY`；`-delete` 改成只认操作符位置的那一个（`find . -maxdepth 1 -fprint -delete` 里的 `-delete` 只是文件名，find 不删、门侧也不算删除）。`find . -maxdepth 1 -fprint -exec -delete`、`-fprint0 -exec -delete`、`-fls -exec -delete`、`-fprintf out -exec -delete` 改前 allow 且 `targets: []`（GNU find 4.9.0 真跑会删掉 `.env` 与 `a.txt`），改后按起始目录 deny、缺口行是 `find -delete`（不再谎报 `find -exec`），真跑四条全被拒、文件都在、`-exec` 那个写文件副作用也没发生；`-name '*.tmp' -fls -exec -delete` 与 `-name '*.tmp' -fprint out -delete` 仍按 `./*.tmp` 判（口径 C 需确认）；**#137**：字面前缀规则补门级用例 —— `rm -f .env.z*`、`rm -f .env?`、`find . -maxdepth 1 -name '.env.[x-z]*' -delete` 三条既不匹配裸的 `.env`、也不在 17 项后缀名单里，只有 `guardedNameFor()` 的字面前缀规则拦得住（此前只有 `command-actions.test.ts` 一条精确路径断言间接把着）：门级判定 + 真跑各一遍，`.env.zsh`/`.env.production` 一个没删、拒绝来自 gate；被硬拒的 `.env.` 通配符多印一条可执行出口（收窄成 `report-*` 这类具体前缀，或写具体文件名），`rm -f .env.local` 这类字面名与 `.git`/`node_modules` 两档都不许串味；边界同步写进 README（17 项后缀只覆盖常见后缀，字面前缀规则兜的是字面头为 `.env`/`.env.` 的模式、兜不到 `*.key`；名单外后缀在 bash `rm` 侧与 `*.tmp` 同档放行、`shopt -s dotglob` 下会连带删 `.env.key`，`find -name`/PowerShell/cmd 侧与 `*.tmp` 同档需确认）；**#112 组 4/5 文档收口（纯文案，不新增断言）**：`bash script.sh` 与 `npm run clean`/`sh script.sh`/`make clean` 同为零缺口零提示；`node -e "…rmSync('.git')"`/`python -c "shutil.rmtree('node_modules')"` 只出一条内联代码缺口、`writeIntent` 是 `opaque`；覆盖写（`>`、`truncate -s 0`、`tee`、`cp /dev/null`、`dd of=`）按写门判且无缺口、`sed -i` 另有一条缺口，快照只存 path/size/mtime/birthtime 与变更清单、不含内容；「目标算不出来」的非递归删除（`rm "$FILE"`/`Remove-Item $env:TEMP\foo` 走 `[delete-gate]` 首行，`find -exec` 与完全来自 stdin 的 `xargs` 走缺口行）维持告警不拒绝，理由（无第二条确认通道、出口模板按命令给、递归形态已被 classifier 判 dangerous）写进 README；口径 C 下 `find . -maxdepth 1 -name '*.tmp' -delete` 需单独确认，常用清理的代价一并写明 |
| `bash-exit-semantics.test.ts` | 🟢 | v1.25.15：`interpretExit()` 一个口径——`;` / `&&` / `||` 是语句、`|` 才是管道；probe（grep/rg/diff/cmp/test + head/tail/wc 等透明过滤器）exit 1 是「答案是否」，含可失败程序的管道不是 probe；SIGPIPE 141 良性；运行时崩溃栈即使 exit 0 也降级，`cat crash.log` 不降级；`expectedExitCodes` 只标注、绝不翻转 success |
| `empty-completion.test.ts` | 🔵 | v1.25.15：空响应判定（无正文 + 无工具调用，纯空白算空）、诊断（`finishReason`/`completionTokens`/`nearLimit`，provider 未回报 usage 记 null 而不是 0）、`recoveryMaxTokens` 减半且不低于下限不超过原值、`[RECOVERY]` 与中断提示的文案要素 |
| `empty-completion-recovery.test.ts` | 🟢 | v1.25.15：真 `queryLoop`——顶到上限的空回复被记录且重试改变形状、无 usage 也照样纠偏、纠偏后上限复原且下一轮干净、异常路径由 `finally` 清空 override、中途 `/model` 改的上限压过纠偏值、连续三次空响应中断本轮并给出下一步（中断提示同样在终端与桌面通道逐字一致） |
| `turn-output.test.ts` | 🟢 | #99 输出层保证：轮末无正文时出现**一条**固定说明 + 本轮统计（步数 / 工具调用数 / 最后一条结果首行）+ 退出原因，且正常结束（`finish_task`）、步数上限、空回复硬停、错误恢复放弃、死循环、中断六条路径都走同一收尾（循环体内的异常也落到同一 `catch` → 同一收尾）；有正文的轮次（含带 `summary` 的 `finish_task`）不加任何一行；连续 N 步静默每 N 步出现一次状态行（点位到工具 + 目标参数 + 当前 todo + 上一条结果，输出经同一 sanitizer + ANSI 序列剥离），不在第 4/5 步重复；`ORBLOOP_SILENT_STEP_NOTICE` 改 N、`0` 关闭；没有 engine sink 时终端仍拿到同一串文案，`TURN_NO_BODY` 记录里带那句原文 |

> 安全相关的跨文件断言还在：`subtasks-security.test.ts`（注入守卫、工作区写/读门禁）、
> `concurrency-sandbox.test.ts`（危险命令）、`auto-verify.test.ts`（失败输出不污染上下文）。

### 9. 观测、CI 与长跑

| 文件 | 层 | 钉住什么 |
|---|---|---|
| `telemetry.test.ts` | 🔵 | 真实 telemetry：token/缓存率/工具成功率/p50-p95/压缩/错误/审计环上限；`/api/metrics` 聚合视图、`?scope=self`、`/api/audit` 的 Bearer 鉴权与真实数据 |
| `metrics-aggregate.test.ts` | 🟢 | 快照原子写/读、审计不进文件、跨实例聚合（rate 重算、延迟样本合并）、self 覆盖磁盘、live/stale/includeStale、stale TTL 清理、HTTP 聚合与转义 |
| `metrics-snapshot-wire.test.ts` | 🟢 | repl `writeMetricsNow()` 真写入 `instances/<sessionId>/metrics.json`，且不持久化审计 payload |
| `ui-log.test.ts` | 🟢 | `ORBLOOP_UI_LOG=1` 的屏幕快照：关闭时零行为（不建目录、stdout 逐字节不变）；开启时 stdout+stderr 落 `logs/ui-<sessionId>.log` 且 exit 时 flush；写盘前统一脱敏（终端保留明文密钥/真实家目录，落盘为 `sk-***`、`<home>`；跨两次 write 的密钥与跨字节的中文路径都不漏）；写盘失败静默且不影响终端；单文件 256 KiB 上限只丢最旧字节（脱敏后仍 < 300 KB）；engine 模式不录 stdout |
| `ui-log-redact.test.ts` | 🟢 | 反馈日志脱敏规则（纯函数 + 流式）：`sk-`/`ghp_`/`github_pat_`/`xox[abp]-`/`AKIA`/`Bearer`/`Authorization`/URL userinfo 全部换成定长占位（不泄露原长度）；家目录按归一化前缀整段替换为 `<home>`（Windows `\`、`/`、大小写、`\\?\`、git-bash `/c/Users/`、WSL `/mnt/c/Users/`、`~`、`%USERPROFILE%` 同一结果），不碰其它用户名/邮箱/IP；每个切分点上的流式输出都等于整串脱敏结果 |
| `answer-mark.test.ts` | 🔵 | #93 回答行首实心标记：三档字形各不同且不借用已用符号（`◇`/`◉`/`◆`/`·`/`\|`/`→`/`○`/`✕`/`⚠`/`✓`）；只打在第一行，后续行与代码块逐字节不变；随第一个可见字节一起写出（不在长思考前单独挂着）；空回复与纯空白回复不打标记但保留自身字节；只调工具的一步不打；engine 模式一个字节都不加 |
| `system-line.test.ts` | 🔵 | #93 系统输出第三层：`formatSystemLine` 两空格缩进 + 严重度字形/颜色（info/success/warn/error 可分辨），字形按控制台三档降级；`systemLine` 只在从用户行/回复/工具框进入系统块时补**一个**空行（系统行之间不空）；`[orbloop:error]` 两侧各一空行；工具框/ diff 渲染器不受影响 |
| `auto-commit.test.ts` | 🟢 | #113 轮末自动提交先判断是否 git 仓库：**明确的**非仓库（`fatal: not a git repository`）静默跳过——stdout/stderr 一个字节都不出、不记 error report、不创建仓库；探针因别的原因失败（git 不在 PATH / dubious ownership / 3s 超时）仍保留一行 `[orbloop:error] repl:`（带 git 的原因），免得「有仓库、提交停了」无声；真仓库仍照常 `git add -A` + 提交、`git: committed [orbloop] <summary>` 系统行不变，干净工作树同样静默 |
| `reply-layers-e2e.test.ts` | 🟢 | #93 真 REPL + 本地 SSE stub：一轮里用户行（`◇ You >`）、回复（仅首行 `●`，代码块原样）、系统行（一个空行 + `· turn:`/`Saved`）三层分开；纯空白回复不打标记、空回复纠偏提示仍自成一块且只有一个 `●` |
| `pr-body-check.test.ts` | 🔵 | PR 正文形状检查（`scripts/check-pr-body.mjs`，真子进程跑，看退出码与 `::error`/`::warning`）：缺验证段 / 段内只有 HTML 注释 / 段内只有散文 / 空正文 / 标题下无内容必须红；反引号命令、裸 `npm run`、链接、`###` 子标题下的命令必须绿；围栏（```/~~~）双向——`# 注释` 不截断段、代码块里的 `## Verification` 不算段；同仓库违规红、fork 与来源未知只 warning 并写 `fork_reminder=true`；未填写的模板本身必须红 |
| `soak-loop.ts` | 🧪 | 脚本化 provider 驱动真 `queryLoop` 跑 N 轮（真实 `TranscriptWriter`）：history/audit/heap 有界、压缩触发、工具 100%、token/cache 记账、转写落盘并 `resumeSession` 回放；输出 soak-report.json |
| `prompt-live-eval.ts` | 🧪 | **可选真实模型 live eval（非 CI；需要 provider/key，不执行工具）**：11 场景经真实 `prepareTurnPrompt` + 模式工具面（normal/read-only/autonomous），首条 assistant 回复按 required/forbidden 工具、文本信号、注入警告打分；支持 `--dry-run`（无 API）与 JSON 报告；方案/成本/局限见 `docs/prompt-live-eval.md` |
| `soak-groups.ts` | 🧪 | 真 inbox + 真 `queryLoop` 的 **3 成员**（lead + A + B）循环：lead task + B task → A result → B 被 result 叫醒但不 ACK → lead status；每轮恰好 3 turn、无 drain 循环、ledger 记账、prune 只留 A 的未读 status；输出 soak-groups-report.json |

> 两个 soak 都不带 `.test`，不进 `run-all.ts`；由 `npm run test:soak`、CI（60 轮 + 20 个 3 成员 cycles = 60 turns）和 nightly（500 轮 + 50 cycles = 150 turns）执行。

## P0–P6 回归对照

| 改动 | 回归测试 |
|---|---|
| 历史只追加本轮，去掉 CLI 预写入 | `history.test.ts` |
| 目标锚 + 替换 40 条 FIFO | `goal.test.ts`、`history-budget.test.ts` |
| 计划未完成时继续，`finish_task` 显式收尾 | `completion.test.ts` |
| 记忆按 session 读/改/删 | `memory-scope.test.ts` |
| 技能安装不写 stub、冲突优先级、load_skill 分页 | `skill-installer.test.ts`、`skill-registry-conflict.test.ts`、`skill-content.test.ts` |
| 按 token 裁剪历史 | `history-budget.test.ts` |
| 按 session 分文件 + 旧文件回退 | `memory-scope.test.ts` |
| legacy 共享记忆迁移（含并发/回滚） | `memory-migration.test.ts` |
| query 只返回关键词命中的记忆 | `memory-storage.test.ts` |
| provider 前缀缓存字段 | `openai-provider.test.ts` |
| 稳定前缀 + 动态块后置 | `prefix-stability.test.ts` |
| 动态块总预算 / inbox 最新优先 | `prompt-budget-wire.test.ts` |
| 压缩层顺序 L1→L3→L4→L5→L2 | `compression-pipeline.test.ts` |
| 显式 `thinking: auto/disabled/enabled` | `openai-provider.test.ts`、`prefix-stability.test.ts` |
| 目标/计划在 resume 后恢复 | `run-state.test.ts`、`run-state-write.test.ts`、`run-state-resume.test.ts` |
| `/session` 进程内切换禁用 | `session-switch-disabled.test.ts` |
| `orbloop continue` 同 session 续写 + live 占用保护 | `session-continue.test.ts` |
| 大 transcript 尾部有界回放 + resume 截断提示 | `transcript-bounded.test.ts` |
| 截断边界：行首/行中/UTF-8/CRLF/阈值；resume orphan/未决 tool_calls | `transcript-boundary-adversarial.test.ts` |
| session GC / checkpoint 保留 / oversized 告警 | `session-gc.test.ts` |
| GC 破坏性：坏心跳/链接/trash 冲突/幂等/移入时间 TTL | `session-gc-adversarial.test.ts` |
| 跨实例 telemetry 快照 + `/api/metrics` 聚合 | `metrics-aggregate.test.ts`、`metrics-snapshot-wire.test.ts` |
| `finish_task` 收尾 plan + task table | `completion.test.ts`、`p4-finish-edges.test.ts` |
| 轮末必须有一句人话：无正文时固定说明 + 统计，六条退出路径同一收尾；连续静默每 N 步一条状态行（工具 + 目标 + todo + 上一条结果） | `turn-output.test.ts` |
| `finish_task(blocked)` / worker / autonomous 可见性 | `p4-finish-edges.test.ts` |
| auto-verify 失败限定当前 step；两次失败取消 | `auto-verify.test.ts`（探测侧）、`p4-finish-edges.test.ts`（循环侧） |
| 组消息 kind：status/chat 不唤醒 | `inbox.test.ts`、`autonomy-gate.test.ts` |
| 组消息自动回执 + CC 主管 | `group-protocol.test.ts`、`p2-group-integration.test.ts` |
| member 被 result 叫醒不自动 ACK（断乒乓） | `group-protocol.test.ts`、`group-loop-guards.test.ts`、`group-autonomy-wake.test.ts`、`soak-groups.ts` |
| 真实 inbox → autonomyTick → queryLoop（含 legacy/question/ask-reply） | `group-autonomy-wake.test.ts` |
| ask 超时重试环 / per-turn 预算 / 发送失败可重试 | `ask-dedupe.test.ts`、`group-loop-guards.test.ts` |
| 组级滚动小时 turn/token 预算 | `group-budget.test.ts`、`autonomy-gate.test.ts`、`groups.test.ts` |
| chat 不唤醒也不进 prompt | `inbox.test.ts`、`p2-group-integration.test.ts` |
| `group_report` / finalize 只催一次 | `p2-finalize.test.ts` |
| 自动回执/CC 计划（纯函数） | `group-protocol.test.ts`（`planAutoReceipt`） |
| LLM abort signal → SDK / 不重试 / queryLoop 停止 | `abort-signal.test.ts` |
| read/edit 大小上限、长行输出截断、redact | `file-tool-limits.test.ts` |
| write 上限（含 append）、文件工具策略一致 | `file-tool-limits.test.ts` |
| README/allowlist 幽灵工具清理 | `tool-allowlist-consistency.test.ts` |
| `/switch` 配置服务器鉴权/Host/Origin/body/env | `config-server-security.test.ts` |
| `/switch` 空闲 TTL、env 写入 API 移除 | `config-server-security.test.ts` |
| `permissions.defaultMode` 实际生效（bootstrap/env/YAML/硬门禁） | `permission-mode.test.ts`、`permission-mode-bootstrap.test.ts` |
| per-module 覆盖率门槛 | `coverage-gates.test.ts` + `npm run test:coverage` |
| prompt 抽取行为不变 | `prompt-golden.test.ts` + `prompt-module.test.ts` |
| finish/auto-learn/receipt/spend 抽取 | `post-turn.test.ts` + `group-loop-guards.test.ts` + `soak-groups.ts` |
| model-call 流/abort/usage/telemetry 抽取 | `model-call.test.ts` + `abort-signal.test.ts` + `loop.test.ts` |
| tool-batch 权限/并发/finish/auto-verify 抽取 | `tool-batch.test.ts` + `completion.test.ts` + `p4-finish-edges.test.ts` + `auto-verify.test.ts` + `tool-execution.test.ts` + `permission-mode.test.ts` |
| 显式 RuntimeState/TurnState（todo/goal/history/abort/permission/queue/usage/services/finish/verify） | `runtime-state.test.ts` + `tool-batch.test.ts` + `completion.test.ts` + `loop.test.ts` + `permission-mode.test.ts` + `abort-signal.test.ts` |
| slash 命令按域拆分（help/memory/sessions/coordination/workflows/runtime） | `slash-commands.test.ts` + `session-switch-disabled.test.ts` |
| 真实 telemetry + `/metrics` + debug API | `telemetry.test.ts` |
| 长跑下 history/heap/audit/transcript 有界且可 resume | `soak-loop.ts` + CI soak 步骤 |
| 组协议长跑：3 成员、3 turns/cycle、member-result 不 ACK、ledger/prune | `soak-groups.ts` + CI soak 步骤 |

## 测试设计约定

1. **优先测接缝**：能用 `ORBLOOP_TEST=1` 的 seam 驱动真 `queryLoop`，就不要只测 helper。
2. **每个修复必须能指回旧 bug**：测试注释写清楚“旧代码为什么红”，否则删掉也不可惜。
3. **一条不变量一个文件**：文件名用 `<area>-<invariant>.test.ts`；避免一个文件里混三个主题。
4. **mock 边界，不 mock 被测对象**：provider 可以脚本化；`MemoryStorage`/`SkillRegistry` 本身不要 mock。
5. **负空间断言**：`!includes`、`length === 0`、`notEqual` 与正向断言同样重要。
6. **确定性**：临时 `ORBLOOP_DATA_HOME`、临时 cwd、脚本化 provider；默认不联网。
7. **skip 只用于 N/A**：本仓库没实现的特性用 `test.skip` 并在 README 说明；不要用它掩盖失败。
8. **bench 只测框架**：完成率/压缩比不解释为模型质量；模型质量用受控真机探针单独跑。

## 怎么跑

```bash
npm run test:tests2          # 全部自动用例（smoke-* 不带 .test，不会被匹配）
npm test                     # tests/ + tests2/
npm run typecheck            # tsc --noEmit

npx tsx --test tests2/loop.test.ts
npx tsx --test tests2/completion.test.ts
npx tsx --test tests2/prefix-stability.test.ts

# 基准
npx tsx --test tests2/bench-compression-token-ratio.test.ts
npx tsx --test tests2/bench-fixed-task-completion.test.ts

# 长跑（确定性框架 soak，不联网）
npm run test:soak
ORBLOOP_SOAK_TURNS=500 npm run test:soak
ORBLOOP_SOAK_GROUP_CYCLES=50 npm run test:soak:groups

# 可选真实模型提示词评测（非 CI；不执行工具；先 --dry-run 自检）
npm run eval:prompt-live -- --dry-run
npm run eval:prompt-live -- --runs 3 --verbose --out prompt-live-eval-report.json

# 真机（会启动真实 CLI/模型）
$env:ORBLOOP_ALLOW_REAL=1
npx tsx tests2/smoke-multi.ts
```

`run-all.ts` 用绝对路径发现一层 `tests2/*.test.ts`，不依赖 shell 通配符（Windows cmd/PowerShell 不展开），每个文件由 Node test runner 独立子进程运行。

## 当前状态与已知跳过

- `tests2`：Windows **1013 / 1013 pass / 0 skip / 0 fail**（2027-01-02 本机实测；含新增 `proxy-credentials` 13 条）；Linux 由 CI job 实测（v1.25.12 基线为 676/679 pass + 3 条平台条件跳过：2 条 Windows-only console、1 条 system layer path 为 `/etc`；v1.25.13 / v1.25.14 / v1.25.15 / #99 新增用例全部跨平台，无 Windows-only 断言）。
- `desktop/tests`：**10 / 10 pass**（8 条真实 engine 子进程 + 2 条静态检查；不进入 `tests2`/c8 计数；CI Windows+Linux 跑 `npm run test:desktop`，Electron GUI 不跑）。
- `tests`：**15 / 15 pass**（删除 `tests/assembler.test.ts` 后）。
- `test:soak`：默认 120 轮 + 20 个 3 成员 group cycles（=60 turns）通过；实测 loop 20/60/120/500 轮、group 5/20 cycles（CI 60+20 cycles、nightly 500+50 cycles）；120 轮含 transcript 822 行/318KB 且 resume 480 msgs；500 轮下 history 26k chars、heap +10.9MB、audit 300/300。
- **没有用 skip 掩盖失败**：剩余 5 条 N/A 规格（`subtasks.test.ts` 3 条 scout、`task-tree.test.ts` 1 条 scout replay、`workflow-engine.test.ts` 1 条 `pitfalls`）已在 v1.8.0 删除；此前过时的 `subtask-notice.test.ts` 已于 v1.4.0 删除。没有用 skip 掩盖失败。

## 覆盖率基线（2026-12-30，v1.25.15）

`npm run test:coverage`（c8，跑全部 `tests2`，输出 `coverage/` + text/json summary；nightly 上传 artifact）。**这是风险基线，不是全局门槛**：

- 全量：**87.19% lines / 77.90% branches / 87.63% functions**（v1.25.15 + #59/#97/#98，847 tests；2026-12-30 Windows 实测，分支覆盖率有 ±0.01 抖动；另 10 条 desktop 测试，其中 8 条真实 engine 子进程）。历史 c8 下降的根因不是 worker 丢失：`file-lock.test.ts` 临时 `.ts` child 在包外被 tsx 编成 CJS，与 ESM 测试运行产生同一 URL 的两份 source map，c8 按 last-reported 随机取一份；现改为 `.mts` + `file://` import，并由 `check-coverage.mjs` 对 raw c8 报告中的 CJS wrapper 直接 fail。
- 关键模块：`config-server.ts` 98.32% / 75.47% / 93.33%；`session-gc.ts` 96.34% / 77.67% / 100%；`message-sanitize.ts` 95.65% / 88% / 100%；`resume.ts` 97.51% / 72.34% / 100%；`auto-receipt.ts` 100% / 91.66% / 100%；`permission-mode.ts` 100% / 94.73% / 100%；`openai-provider.ts` 92.35% / 80% / 90%；`builtin-tools.ts` 84.4% / 71.29% / 94.44%；`runtime/prompt.ts` 99.19% / 85.53% / 100%；`runtime/environment-context.ts` 100% / 82.92% / 100%；`runtime/post-turn.ts` 99.16% / 86.11% / 100%；`runtime/model-call.ts` 98.71% / 91.2% / 100%；`runtime/tool-batch.ts` 97.79% / 80.89% / 100%；`runtime/state.ts` 100% / 100% / 100%；`runtime/turn-limits.ts` 100% / 94.11% / 100%；`security/paths.ts` 98.63% / 91.59% / 100%；`security/egress.ts` 88.32% / 61.06% / 100%；`mcp/policy.ts` 100% / 100% / 100%；`cli/skill-installer.ts` 78.61% / 78.75% / 73.68%；`cli/slash/index.ts` 100% / 93.1% / 100%；`repl.ts` 76.61% / 77.05% / 91.42%；`session/control.ts` 84.54% / 57.14% / 100%；`util/error-report.ts` 100% / 97.01% / 100%；`tui/answer-mark.ts` 100% / 100% / 100%（v1.25.15 新增，未设 gate）；`tui/system-line.ts` 100% / 100% / 100%（同上）；`tui/progress-line.ts` 97% / 100% / 100%（#98 新增，未设 gate；未覆盖的是真实 `setInterval` 调度那几行——测试用手工时序）；`engine.ts` 81.41% / 48.46% / 76.47%；`runtime/startup-guidance.ts` 100% / 90.58% / 100%（v1.25.14 新增字形三档分支，未设 gate）；`observability/ui-log.ts` 91.52% / 68.49% / 95.65%（v1.25.15 新增，未设 gate）；`observability/ui-log-redact.ts` 97.65% / 87.23% / 100%（v1.25.15 新增 gate：这份日志要寄给维护者，脱敏规则是安全控制）；`security/proxy-env.ts` 100% / 100% / 100%（新增 gate：代理凭据一旦漏给子进程或落进 transcript/ui-log，漏的是用户代理口令，不是一行文案）；`llm/factory.ts` 92.5% / 81.25% / 100%。
- **per-module gates**（`scripts/check-coverage.mjs`，`npm run test:coverage` 末尾执行；PR + nightly 都执行）共 **69** 个模块；低于门槛即失败。#59 新增 `security/grant-scope.ts`（95/90/95，实际 100/100/100：这个模块决定 session 授权能覆盖哪些工具，静态文案与 token 都从它取值）；`security/permission-ask.ts` 实际升到 96.3/92.77/100（gate 仍 65/80/90）。`repl.ts` 已纳入（lines 60 / branches 65 / functions 70 ratchet，实际 76.61/77.05/91.42）；`engine.ts` 70/35/60（实际 81.54/48.22/76.47）；`coordination/file-lock.ts`（raised 90/60/90，实际 95.9/68.18/100）与 `util/error-report.ts`（raised 95/90/95，实际 100/97.01/100）已从原 60/55/70 与 80/75/55 恢复并上调（raw CJS/ESM guard 同步防止复发）；v1.25.0 新增 `security/permission-summary.ts`（85/70/80）与 `session/file-diff.ts`（90/80/90）；WeChat HTTP handler 由真实回调测试覆盖（`wechat/server.ts` gate 80/40/80；实际 86.6/62.13/92.85；file-send/markdown/error 分支仍待补）；另含 `mcp/output.ts`（85/70/85）、`tui/render.ts`、`tools/output.ts`、`security/permission-ask.ts`、`runtime/tool-handlers.ts`、`session/control.ts`、`bin/workspace-choice.js` 相关路径校验（经 paths.ts 测试）及实验模块低基线 gates。
- `repl.ts` 自 v1.23.0 起已是硬 gate（lines 60 / branches 65 / functions 70 ratchet）；后续抽出的模块各自设 per-module 门槛（见上）。

## 已知缺口（下一批要补）

1. **完整 SkillCatalog**：installer 与 registry 仍是两套扫描；P5-lite 已修 `load_skill` 分页、失败不写 stub、安装重试、冲突决策与 load report。
2. **`name-2` 端到端**：冲突决策的 alias 分支有单测，但两个真实 adapter 产出同 source/name/version 触发实际落盘别名的路径尚未端到端覆盖。
3. **多实例协议（P2）**：kind 分型、status/chat 不唤醒、chat 不进 prompt、on-message 冷却、滚动小时 turn/token 上限（跨实例共享 ledger）、自动回执/CC、group_report、finalize 只催一次、ask 去重均已做并有集成测试。**低成本 loop 闸门已补**：member 被 result 叫醒不自动 ACK（断 member↔member result 乒乓）、ask 每 turn 最多 4 次 / 同 target 2 次、3 成员 soak（A + B + lead）。**P0 对抗已完成**（基线 `43fac16`）：契约文档、真实 group 夹具、真实 inbox→autonomyTick→queryLoop 路径、发送失败可重试修复；mutation 验证 guard 改坏会让 6 个测试 + 8 条 soak 失败，ask 预算改坏会让 2 个测试失败。**完整 thread depth（traceId/parentId/depth + trace 级预算/扇出上限）和桌面端折叠 UI 仍未做**（桌面端按核心-only 不接）；ask 去重仍是 2 分钟精确匹配窗口，不是链深限制。
4. **迁移回滚边界**：并发 apply 和常规 `--rollback` 已测；若迁移前 target 已有同 id、或迁移后又在 session 里编辑过该 id，rollback 仍会按 tombstone 视为迁移产物删除——需要更细的“迁移 manifest”才能区分。
5. **blocked 状态模型**：`finish_task(blocked)` 写事件/清 plan；auto-verify 两次失败取消 step。目前没有持久的 `blocked` todo/task 状态；state 里仍是 `cancelled`/`failed`，展示依赖事件与摘要。
6. **真机缓存 A/B**：前缀缓存命中率是手工探针，不在 CI；用固定任务集 + 显式 `thinking` 单独跑。
7. **死代码清理已完成**：`ContextAssembler` / `KeywordRetriever` 及其 spec 测试已删除（保留 `MemoryRetriever` 接口）；`prompt-budget` 已接入动态块。后续若做 embedding，应实现新的语义 retriever，而不是恢复旧的关键词二次排序。
8. **P6 观测/CI**：telemetry 仍是进程内计数器 + 每实例 `metrics.json` 快照；`/api/metrics` 是本机 dataHome 的跨实例聚合，不是跨设备时序库/Prometheus。`/debug` 只有本地 Bearer API。CI 自 v1.24.3 起为 Windows + Linux 双 job（Linux 不跑 coverage；Windows 路径断言已平台感知）；真机长跑/真实缓存 A/B 不在 CI，soak 是脚本化 provider + 真实磁盘 transcript/inbox，不解释为模型质量。
9. **continue 启动端到端**：目标解析/live 保护和 `applyRunState` 有单测，但 `orbloop continue` 完整拉起 pinned session 的 CLI 端到端仍靠手工；需要 fake provider 的启动 smoke。
10. **resume/continue 语义**：`resume` 是 fork 到新 session，`continue` 是复用旧 session；两者会长期并存，需在命令帮助里保持区分。
11. **单 session 硬上限**：`maxSessionSizeBytes` 目前只触发 checkpoint 保留与 oversized 告警；**不截断活跃 transcript、不做 segment 轮转**（已评估：会牵动 file-index watermark / clear_history `.bak` / archive / fork / `continue` 语义，等真实长会话出现再做）。回放侧已由 4MB 尾部窗口兜底；P1 已补截断边界、行首保留、resume orphan 自清理与 task-tree 截断标记。
12. **GC 并发/恢复边界**：P1 已覆盖坏心跳保守保护、foreign/链接目标不跟删、trash 冲突不覆盖、二次幂等、future mtime、run-state 非隐式 pin、trash TTL 从移入时间计算。仍保留：没有全局 GC 锁（并发靠原子 rename + warning）、没有 CLI restore（`.trash/<sid>-<ts>` 人工移回）、无 paused-workflow pin（paused 状态本就不持久化）；metrics `pruneStaleMetrics` 只删 `metrics.json`、不碰 inbox。
13. **`repl` 单体/重构**：Phase 1–6 全部完成：`runtime/prompt.ts`（469 行）、`runtime/post-turn.ts`（118 行）、`runtime/model-call.ts`（197 行）、`runtime/tool-batch.ts`（~299 行）、`runtime/state.ts`（240 行）、`cli/slash/*`（547 行，7 个域/分发文件）已抽出；`repl.ts` **3814 → 2904 行**、`queryLoop` **982 → 398 行**；**全部 63 个顶层 `let` 行/50+ 变量 + 3 个可变 const 单例**迁入 `RuntimeState`（当前顶层 `let` **0** 行）；turn-local finish/verify 收进显式 `TurnState`；`slash()` 只保留 parse + dispatch。覆盖率 `repl.ts` 60.95% line / 69.42% branch / 62.4% funcs；全量 78.48% / 75.04% / 75.04%；`repl.ts` 仍只做趋势。**Phase 5c 已完成**：state 拆为 Conversation(8)/LoopControl(8)/Permission(3)/Accounting(14)/RuntimeIdentity(4) 域 + 46 字段 typed `services`；`any` 字段 36→1（`engineSink` 回调）、`undefined as any` 22→0；`ReadyRuntimeState` 契约 + 单点 boundary cast；334 repl/49 slash/13 test 引用改 `runtimeState.services.*`。v1.6.0 另完成 dead-code 清理（6 文件/701 行、45 value export、120 type export；`npm run dead:check` 0，现已改为 CI blocking）、caution 默认 confirm 策略与 pinned-DNS egress。**v1.7.0 Phase 7**：错误分类/恢复/退避抽到 `runtime/model-recovery.ts`（107 行，queryLoop 452→398），secret-file deny 策略（`.env`/key/credentials 默认拒绝，`allowSecretReads`/env opt-in，读仍脱敏）。v1.8.0：`runtime/state.ts` 改为纯 factory/types（移除 `runtimeState`/`resetRuntimeState` 导出，330 行）；live instance 由 `repl.ts` composition root 持有，seam 提供 `state()`/`resetRuntimeState()`；5 条 N/A skip 清零（0 skip）。v1.9.0 P0 hotfix：WeChat 改为只读 headless（allowlist + signal/timeout/budgets；bash/write/rm 等不注册且执行前复核）；`BashSandbox` 增补 Windows/PowerShell/cmd、凭据移动、base64/下载→shell、EncodedCommand 等危险模式；`abort-signal` 测试改 `requestSeen` 同步（5× abort + 2× 全量通过）；`groups.writeGroup` 改为 retry+throw（修复静默写失败导致的偶发组策略回退）。（历史记录：v1.15.0 起 WeChat 已共享 runtime；v1.25.3/v1.25.4 起为独立只读入口 `npm run wechat`，CLI 不内联；当前实现见上文 WeChat 条目）；分类器仍是 denylist（无全局 classifier=null fail-closed，OS 沙箱才是真正边界）；repl 仍持有一个进程级 live instance（完整 per-instance DI 未做）；seam reset helper 仍保留。v1.10.0 完成 `withFileLock` fail-closed/owner token、费用上限（pricing/fallback、turn/session/day、持久化）、`toolAliases`/`bash.enabled`+`timeoutMs`/workspace cwd、`contextMerge` 死配置删除；v1.11.0 完成 durable rewind（transcript boundary/truncate/resume + legacy 警告 + 文件不恢复警告）。v1.12.0 强化：MemoryStorage 写/墓碑失败改为抛错（不再静默）；indexer 移除 ESM 内 require；ToolExecutor 对 classifier=null 的 bash 集中 fail-closed；新增 empty-catch AST ratchet（`npm run audit:catches`，CI blocking）。v1.13.0：`util/error-report.ts`（reportError/recentErrorReports，ENOENT 忽略，quiet env）；archive 20、session-gc 6、project-indexer 7、memory/storage 8 共 41 个空 catch 改为上报；空 catch 数 238→198，ratchet 基线降为 198。v1.14.0：wave 3 再接入 138 个空 catch（全部非 repl 模块 + 11 个 repl 持久化相关 catch），保留 6 个明确 benign（shell-harness reg 探测、file-lock 清理/legacy 解析）；空 catch 数 198→66（repl 59、file-lock 5、shell-harness 1、error-report 自身 1），ratchet 基线降为 66。v1.15.0：WeChat 接入共享 runtime（bootstrap.handle.query；独立 headless-loop 删除）；只读 allowlist 由 `security/headless-policy.ts` 在 mkTools + ToolExecutor 双重强制，作为共享 runtime 内的 headless 策略。v1.16.0：共享 `security/redact.ts` 扩展 PEM/AWS/GitHub/Slack/Google/Stripe/npm/JWT/Basic/URL creds/JSON 密钥键脱敏，read/grep/bash 共用；filesystem 死重复块删除；mutation redaction 目标同步更新。v1.17.0：第一优先验证收口——真实 bootstrap+SSE stub WeChat E2E（发现并修 indexer ESM require / git stderr / embedded 提示）；权限组合审计修复 `allowAutonomousDangerous` 从未生效 + bypass 可自动放行自主危险工具，`allowAutonomousCreate` 标注 reserved/no-op，worker dangerous 工具排除测试；rewind 截断前保存全量 transcript 备份（保留最新 5 份，`/rewind`/engine 返回路径）。**稳定收口点**：未发现待处理 P0/P1。v1.18.0：快照路径守卫 hoist（本机 475 文件 216–235ms→16–22ms/次；symlink/junction 仍不跟随；修复 bashCwd=selected workspace 而非 process.cwd）；精确写意图 gate（npm test/tsc --noEmit/git status 等跳过；build/解释器/git checkout/重定向扫描）；`security/command-actions.ts` argv 动作表把递归删除按 paths.ts 分区：workspace/allowed=caution，home/outside/system/敏感/未解析=dangerous，支持 wrappers/cd/find/xargs，正则仅作兜底不降级。单次后置 mtime 扫描（C）暂缓：先复测 hoist 后耗时，避免 mtime-preserving 盲区。v1.19.0：快照剩余开销——`commandSnapshotMode` 已知输出命令 0 扫描、opaque 写命令单次异步 mtime 后置扫描、mtime-preserving/unparsed 异步前后 diff；`snapshotDirTreeAsync` 并行 lstat 本机 ~20–26ms 且不阻塞事件循环。JIT secret 落盘复用 + `permissions/jit-secret`/`tokens.jsonl`/engine `config.yaml`/`.env` 0o600（`writePrivateFile`）。CI：覆盖率门禁已移到 PR（Windows job 跑 `test:coverage`），新增 ubuntu-latest job 并修复 POSIX bash 进程组 kill / inbox 同毫秒排序 / Windows 路径分区。v1.20.0：结构重构（行为不变）——autonomy 提取 `runtime/autonomy.ts`（显式 deps、repl shim）；engine API + EngineHandle 纯移动到 `engine/api.ts`（api→repl 单向，repl 只 import type EngineHandle）；`session/persist.ts` 接管叶子/ meta/ usage/ saveSessionState/applyRunState（state 注入，repl 保留同签名 wrapper 与渲染）；repl 2931→2211 行。v1.20.1：清理 24 个文件共 58 处无用 import；移除由此暴露的 5 个死 export（`stopConfigWatching`、`sendMarkdown`、`LlmErrorKind`/`ProviderConfig` 去 export、`ToolOverride`）；新增 blocking `npm run audit:imports`（Windows+Linux CI）。v1.21.0：engine-api 10 条 + persist 6 条直接测试（覆盖率 engine/api 99.04%、persist 100%），修 `engineSetWorkspace('')` 误解析 cwd；JIT validate/list/revoke 刷新共享 token store，revoke 加 file-lock + 刷新 + fail-closed，one-shot 仍进程内；Windows private-files 用 icacls 去继承并仅授权当前用户+SYSTEM+Admins。v1.22.0：`engine/api.ts` 去掉对 repl 的运行时 import，改由 repl 调 `configureEngineApi` 注入 state + 保存/ctx/沙箱闭包；`effectiveCoordCtxWin`→`runtime/coord-window.ts`、`createBashSandboxFor`→`runtime/bash-sandbox-factory.ts`，repl 保留无参 wrapper；新增模块门禁（46 total）。v1.23.0：MCP 输出/描述净化 + peer inbox UNTRUSTED 边界；`repl.ts` 上 ratchet 门禁（lines 60/65/70，实际 66.30/74.32/86.23）；日桶移到全局 `cost/daily-usd.json` + 文件锁（并发 4 进程测试）；`engine.ts` 子进程覆盖率（NODE_V8_COVERAGE 绝对化 + 优雅退出，77.88/42.17/70.58）；`rm/chmod/mkdir` 写意图修正 + before/after 删除 diff（op=delete）；README/refactor-plan 数字与 CI 描述刷新；49 gates。v1.24.3：WeChat one-way latch + canonical 策略单一来源；reportError 去重 + 非 git resume 静默；`audit:any` AST 基线 464/61 文件 + CI；tests 546、覆盖 83.20/75.61/83.88。v1.24.2：MCP 分页按最终格式化输出（含 wrapper/告警/footer）做 8KB 预算，修复近上限 MCP 结果被工具层头尾截断的边界；539 tests、83.18/75.49/84.03。v1.24.1：review 四项不变量修复——只读 latch 不可逆；`sanitizeExternal` 拆分全量检测/显式预算，MCP 8KB + `orbloop:mcp_read_result` 分页；mv/rename/git 可删除操作 before-after + delete 事件；daily-usd 隔离+bak/seed 自愈、cap fail-closed、seed 对账；tests 539、65 gates、覆盖 83.17/75.46/84.03、空 catch 1、`:any` 315。v1.24.0：打磨/停止新增周期——README 顶部安全边界 + 非生产实验清单 + `ORBLOOP_READ_ONLY=1` 硬只读工具集（schema+ToolExecutor 双门禁）；ACL whoami 绝对路径；README 默认步数/超时改为实际值；repo URL 对齐；mcp/wechat/skills/recipes 加低基线 gates（总 64）与 MCP stdio 接线测试；`repl.ts` 2217→1906（抽 `tui/render`、`tools/output`、`security/permission-ask`、`runtime/tool-handlers`、`session/control`）；空 catch 65→1；src `: any` 362→314（prompt 33→3、tool-batch 29→3、repl 73→68）；READM/CHANGELOG 用户化。剩余 `repl` 空 catch 为 0（仅 error-report 自保 1）、classifier 解析/OS 边界、RuntimeState DI、TLS pinning、WeChat 写能力为 deferred/按需再做。安全审计修复与未闭环项见 [docs/security-audit-2026-12-20.md](../docs/security-audit-2026-12-20.md)、[docs/dead-code-baseline-2026-12-20.md](../docs/dead-code-baseline-2026-12-20.md)。
14. **配置/文件工具残余**：`/switch` 已加 30m 空闲 TTL（`ORBLOOP_SWITCH_TTL_MS`）并移除 env 写入 API；`read`/`edit`/`write`（含 append）已统一 8MB 上限；`read`/`edit`/`write` 对 >8MB 直接拒绝，未做流式 offset/大文件分块；`bypass` 仅跳过 permission prompt，硬门禁仍依赖原路径（已由 bootstrap E2E + 系统路径/危险 bash 测试钉住）；coverage 已有 per-module gates + nightly artifact，仍无 PR 全局阈值。
15. **P2 metrics 加固**：`/api/metrics` 对畸形 `updatedAt`/异常字段的健壮性、跨设备/时序存储仍未做；`pruneStaleMetrics` 与实例启动的竞态未测。
16. **Desktop MVP 残余（v1.25.0 明确非目标/缺口）**：write/edit/rm 的 pre-image 基线只在内存、重启即丢，不支持 bash 的非 git 改动 diff，也不支持文件 restore/undo；一次只跑一个 engine 子进程/会话（切换会重启并重放 transcript，运行中禁止切换）；Electron GUI/托盘/系统通知只有手工 hidden-window smoke，不进 CI（CI 只跑 Node bridge/server）；无打包/签名/自动更新；不提供设置、KB/群组/工作流编辑器或云端/多用户。`continue` pinned-session 的桌面验证见 `desktop/tests/desktop.test.mjs`（resume 仍是 fork 到新 id）。
17. **WeChat 独立只读入口（v1.25.3/1.25.4）**：WeChat 只通过 `npm run wechat` 运行（CLI 不再内联自动启动）；独立 shared-runtime/只读 latch、独立 session；与 CLI 共享 data home/内存/技能，但不共享实时会话或写工具。v1.25.4：必需 WECHAT_TOKEN/CORP_ID/ENCODING_AES_KEY（fail-closed，无默认 key）；GET/POST 校验签名 + 5 分钟时间窗，同签名重放去重；默认只绑 127.0.0.1（`WECHAT_BIND_HOST` 显式放开）；自动 Cloudflare tunnel 可选（`ORBLOOP_WECHAT_TUNNEL=0` 关闭）。残余：`wechat/server.ts` 分支覆盖 62.13%（file-send/markdown/error 分支待补），`api-client.ts` 只做 import 覆盖、未打真实企微 API；5 分钟内**不同**签名/密文的新回调仍可查询（只读工具）；公网回调仍建议放在容器/VM。
18. **Desktop workspace/session 边界（v1.25.5）**：`--workspace`/`ORBLOOP_DESKTOP_WORKSPACE` 成为 engine child cwd；desktop 模式下 cwd 优先于 `security.workspaceRoot`；启动/无 child 切换都拒绝 root/home/system/空路径；`workspace_set` 已移除；session 按 `meta.workDir` 隔离，其他工作区不会列出/不能 `continue`/switch（`resume` 仍开新 session；旧版本/缺 `workDir` 按 unscoped 处理，无自动迁移）；`session_delete` 仍可按 id 跨工作区删除（非恢复操作，UI 隐藏）；同路径且 child 已死不会自动重启；切换不持久化，`switching` 锁拒绝并发 query/session 变更；`.env`/项目 config 从选定 workspace（或 launcher env）读取，repo 根 `.env` 不自动继承；Electron GUI 仍手工 smoke。

## 隔离与安全

- 会 spawn 子进程的用例统一走 `helpers/isolated-env.ts`：剥掉宿主 `ORBLOOP_*`、`WECHAT_*` 和真实 API key，数据目录钉到临时目录。
- 起 engine 时注入无效哨兵 `DEEPSEEK_API_KEY`：`bootstrap()` 能过，真实调用会失败，不消耗额度；需要真实模型的脚本必须显式把 key 传回去。
- 子进程 cwd 必须是临时目录：`repl.ts` 会从 cwd 的 `.env` 补变量，cwd 在仓库根会把开发者本机配置（含真实 key）带进来。
- 两个 `smoke-*` 默认拒绝运行；`smoke-multi` 还会操作真实仓库 git，非必要不要跑。

## 目录与命名

- 文件**保持平铺**：`run-all.ts` 只发现一层，平铺让 import 路径和 runner 都简单；分组靠文件名前缀 + 本文表格，不做物理目录拆分。
- 命名：`<area>-<invariant>.test.ts`；基准 `bench-*`；真机脚本 `smoke-*`（不带 `.test`，不会进自动套件）。
- `subtasks-security.test.ts` 取代了历史名 `p1.test.ts`（P1 是历史阶段，不是当前 P1 前缀工作）。
- `helpers/` 由 tests2 自带，不从 `tests/helpers/` 复制：`isolated-env.ts`/`tsx-spawn.ts` 管子进程隔离，`group-harness.ts` 管真实 group/inbox 夹具与 seam 状态重置。
