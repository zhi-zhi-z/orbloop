# tests2 —— 老 CLI 模块测试归档 + 缺口补齐

这个目录只在当前仓库内收集。例外说明：原先的 `ctx-gauge.test.ts` / `group-cloud.test.ts`
测的是 `desktop/` 渲染端的纯函数，而 `desktop/` 已确认属于**另一个仓库**，两个文件已从本仓库删除
（如曾提交过可从 git 历史找回）；桌面端请在 desktop 仓库补对应测试。

老 CLI 的测试并没有随重写被删掉：它们就是今天 `tests/` 里的那些文件，一直跟着模块演进。
`backup-pre-rewrite` 分支里的同名文件是它们的早期版本（`blackboard/inbox/file-lock/responder/loop/p1/smoke-multi`）。

> 12 条 `test.skip` 是其余快照特性（subtask-notice / scout / workflow.pitfalls）的参考规格；
> 本仓库没有这些特性，所以是显式的 N/A 跳过，不是被掩盖的失败。详见下方「已知情况」。

## 目录与模块对照

| 老 CLI 模块 | 测试文件 | 说明 |
|---|---|---|
| `context/compressor`（五级压缩） | `context-summarize.test.ts` | L1 截断/卸载、L5 摘要、digest |
| | `compression-trigger.test.ts` | 何时触发（75% 真实窗口） |
| | `compaction-summary.test.ts` | 摘要三道闸：封顶/硬截断/只留一条 |
| | `context-summary-replay.test.ts` | 摘要落盘回放、`SUMMARY_TAG` |
| | `history-budget.test.ts` | 历史裁剪预算 |
| | `loop.test.ts` | 真 ReAct 循环里的压缩 |
| `context/assembler` | `assembler.test.ts` | ⚠️ 原本**没有测试**，本次补写 |
| `memory/storage`（JSONL 三档） | `memory-storage.test.ts` | 更新/删除/重载合并 |
| | `context-summarize.test.ts` | 间接覆盖 working/longterm 落盘 |
| `memory/extractor` | `memory-extractor.test.ts` | ⚠️ 原本**没有测试**，本次补写 |
| `memory/retriever` | `memory-retriever.test.ts` | ⚠️ 原本**没有测试**，本次补写 |
| `orchestration/workflow-engine` | `workflow-engine.test.ts` | 顺序/并行 DAG/取消/钩子 |
| `orchestration/task-tree` | `task-tree.test.ts` | 转录重建任务树 + 实时覆盖 |
| `orchestration/subtasks`（DAG/任务树） | `subtasks.test.ts` | 子任务工具授权 |
| | `subtask-cancel.test.ts` | 取消后台子任务 |
| | `subtask-notice.test.ts` | 后台任务通知段 |
| | `p1.test.ts` | 子任务/注入守卫/工作区 |
| | `concurrency-sandbox.test.ts` | `withConcurrency` + bash 危险命令分级 |
| `coordination/groups` | `groups.test.ts` | 组注册表 |
| | `group-workspace.test.ts` | 组统一工作区（真引擎） |
| `coordination/blackboard` | `blackboard.test.ts` | 跨实例状态 |
| `coordination/inbox` | `inbox.test.ts` | 跨实例消息 |
| `coordination/file-lock` | `file-lock.test.ts` | 跨进程互斥 |
| `coordination/responder`（多实例） | `responder.test.ts` | 后台自动回复 |
| 多实例启动 | `port-fallback.test.ts` | EADDRINUSE 端口回退 |
| | `smoke-multi.ts` | ⚠️ 真机 3 实例冒烟（手工，需真实 key） |
| | `smoke-groups.ts` | ⚠️ 真机群组冒烟（手工，需真实 key） |

## 本次补写的两个基准

| 基准 | 文件 | 说明 |
|---|---|---|
| 压缩前后 token 比 | `bench-compression-token-ratio.test.ts` | 固定语料 18 轮 × 6000 字符工具输出，逐层测 L1–L5 |
| 固定任务集完成率 | `bench-fixed-task-completion.test.ts` | 6 个固定任务，走真 `queryLoop`（脚本化 provider） |

> 重要口径：完成率基准测的是**框架**能否把 6 类任务走完（工具数、收尾标记），
> 不是模型能力。模型质量需要接真实 provider 单独跑，这里不做，避免测试花钱/漂移。

基准的数字会打印在 `test:tests2` 的输出里，以当次运行结果为准（此前 README 里的固定百分比
来自另一份代码快照，不再作为口径）。

## 怎么跑

```bash
npm run test:tests2          # 全部自动用例（smoke-*.ts 不带 .test，不会被匹配）
npm test                     # tests/ + tests2/
npx tsx --test tests2/bench-compression-token-ratio.test.ts   # 单独跑某文件
npx tsx --test tests2/bench-fixed-task-completion.test.ts
```

`tests2/run-all.ts` 用绝对路径发现用例，不依赖 shell 的通配符展开（Windows 的 cmd/PowerShell
不会展开 `tests2/*.test.ts`）；每个文件仍由 Node 测试运行器放进独立子进程。

## 已知情况（2026-12-06 实测）

`npm run typecheck` 通过。`npm test` 连续 3 次结果一致：`tests/` **18/18 通过**；
`tests2` **265 条中 253 通过、12 跳过、0 失败**。

12 条跳过全部是 `test.skip` 的参考规格，对应本仓库**没有实现**的快照特性（N/A，不是隐藏失败）：

- `subtask-notice.test.ts`（7）：无 `src/orchestration/subtask-notice.ts`，本仓库在 `repl.ts` 内联拼装
- `subtasks.test.ts`（3）、`task-tree.test.ts`（1）：无 scout 人格 / `ouroboros:scout` 工具
- `workflow-engine.test.ts`（1）：`WorkflowDefinition.pitfalls` 未实现

已没有「已知未修」的失败项。跑基准/实测前若发现新的红，按真实失败处理，不要用 `test.skip` 掩盖。

## 隔离与安全

- 所有会 spawn 子进程的用例都走 `helpers/isolated-env.ts`：剥掉宿主的 `OUROBOROS_*`、`WECHAT_*`
  以及 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`，数据目录钉到临时目录。
- 起引擎时该 helper 会注入一个**无效哨兵** `DEEPSEEK_API_KEY`（`bootstrap()` 硬性要求它存在）：
  启动能过，真实调用会失败，不会消耗额度。需要真实模型的脚本必须显式把 key 传回去。
- 子进程的 cwd 必须是临时目录：`repl.ts` 启动时会从 cwd 的 `.env` 补变量，cwd 在仓库根会把
  开发者本机的配置（含真实 key）重新带进来。
- 两个 `smoke-*` 是手工脚本，会启动真 CLI 并调用真实模型；必须显式
  `OUROBOROS_ALLOW_REAL=1` 才运行。`smoke-multi` 还会操作真实仓库 git，非必要不要跑。
- `helpers/` 由 tests2 自带（不是从 `tests/helpers/` 复制；后者不存在）。
