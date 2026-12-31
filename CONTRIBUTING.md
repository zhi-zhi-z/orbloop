# Contributing / 参与贡献

感谢愿意改进 OrbLoop。这个仓库是**本地可信工具，不是沙箱**；参与前请先读 [SECURITY.md](SECURITY.md) 与 [README 安全边界](README.md#安全边界先读--security-boundary--read-first)。

## 当前范围（v1.25.x）

- **产品新功能冻结**：不新增工具、通道、provider、自动化/工作流/编辑器、云端或多用户能力。优先 bug、安全、文档、测试和既有桌面面（`desktop/`）的修复。
- 较大的新功能或跨模块重构请先开 Issue 讨论；不要直接提交一个大规模新子系统。
- 桌面 MVP 的明确非目标/缺口见 [desktop/README.md](desktop/README.md) 与 [docs/desktop-mvp-plan.md](docs/desktop-mvp-plan.md)。

## 开发环境

- Node.js **22+**（Windows / Linux CI；仓库优先支持 Windows，Linux 有跨平台 job）。
- 安装依赖：

  ```bash
  npm ci
  cp .env.example .env    # 填入你自己的 key；绝不要提交 .env
  ```

  `npm install` / `npm ci` 会安装 Electron（约 160MB，仅桌面原生壳需要）。只跑 CLI、web 桌面或测试时可设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`；`npm run desktop` 不依赖 Electron 二进制。
- 本地数据默认写到 `~/.orbloop`（或 `ORBLOOP_DATA_HOME`）；测试使用临时目录和确定性 provider，不调用真实模型。

## 本地验证

```bash
npm run typecheck
npm run audit:imports      # 0 unused imports
npm run audit:catches      # empty-catch ratchet（基线 1）
npm run audit:any          # explicit-any 基线（只降不升；新增需说明）
npm run audit:prod         # npm audit --omit=dev --audit-level=high
npm run dead:check         # knip
npm run test:legacy
npm run test:tests2
npm run test:desktop       # Node 侧 bridge/server；不需要 Electron GUI
npm run test:coverage      # tests2 + per-module gates
npm run test:mutation
npm run test:soak
```

- 只跑某个文件：`node .\node_modules\tsx\dist\cli.mjs --test .\tests2\your.test.ts`（Linux 用 `./node_modules/.bin/tsx` 亦可）。
- `tests2` 必须确定性、离线、使用 `helpers/isolated-env.ts` 的临时 home/workspace；不要用真实 API key、真实会话目录或网络。
- `test:mutation` 会临时修改源码再恢复，不要并发运行；`test:soak` 默认 120 轮 + 20 group cycles，CI 用 60+20，nightly 用 500+50。
- 改动影响测试数量、覆盖率、gates 或依赖审计时，同步更新 `README.md`、`tests2/README.md`、`CHANGELOG.md` 和 `docs/security-audit-2026-12-20.md` 中对应数字。新增受保护模块时在 `scripts/check-coverage.mjs` 加 gate。
- 不要把 `test:coverage` 的 c8 多子进程合并覆盖误当成单模块 standalone 覆盖；两者差异要在文档说明。

## 代码约定

- 先读 `src/` 的分层与既有模式；不要重复实现已有工具/权限/持久化路径。
- 安全门禁是 fail-closed：权限模式/caution/explicitOnly、只读 latch、路径/egress、MCP 输出净化、secret 脱敏、每日费用上限。改这些路径必须补安全回归测试和文档；mutation 校验也必须继续通过。
- 外部输入（尤其 WeChat）不得接回 CLI 的可写 queryLoop：WeChat 只能通过独立只读入口 `npm run wechat`（`src/wechat-bot.ts` → `createWechatSharedRuntime`，bootstrap 前锁只读）运行；CLI/desktop 不内联启动它。
- 遵循现有审计：不新增空 `catch`（要么处理，要么 `reportError`）；不新增显式 `any`（用具体类型或 `unknown`）；不留未使用 import/export；不得用 `innerHTML` 渲染模型/工具/服务器内容。
- 桌面协议保持**增量兼容**：现有 JSONL 事件/命令不要破坏；`desktop/` 只驱动 `src/engine.ts`，不要在 renderer 导入 `repl.ts` 或复制 agent loop。改动 `desktop/` 时同时验证 `npm run test:desktop`，如改了 Electron 主进程/托盘/通知，请手工做一次桌面烟测（GUI 不在 CI 中）。
- 中文/English 均可；代码注释、错误信息和文档保持一致。

## 提交 PR

1. 从最新 `main` 开分支；保持变更聚焦，尽量一 PR 一件事。
2. 正文必须有一节写实际跑过的命令与结果（没跑写原因），其余按需；模板见 `.github/PULL_REQUEST_TEMPLATE.md`，CI 只校验这一节的形状。
3. 不要提交：`.env`/`.env.*`、`.orbloop/sessions/`、`.claude/`、`.trae/`、`node_modules/`、`coverage/`、个人路径/截图中的密钥、真实 transcript。`.gitignore` 只是第一道防线，提交前请自行检查 `git diff --cached`。
4. 安全问题不要走私开 Issue/PR；按 [SECURITY.md](SECURITY.md) 通过 GitHub Security Advisories 私下报告。普通 bug 请用 Issue 表单。
5. 提交即表示你同意以仓库的 [MIT License](LICENSE) 发布你的贡献。

> 关联 issue：PR 正文写 `Fixes #N`（要关闭）或 `Refs #N`（只关联），GitHub 在合入默认分支时自动关闭；仓库约定**同时**把 `Fixes #N` / `Refs #…` 写进 squash 提交的正文尾注，这样 `git log` 里也能直接看到关联（正文里的关键词只活在 PR 页面上）。

`pr-body` 检查（[.github/workflows/pr-body.yml](.github/workflows/pr-body.yml)，脚本 `scripts/check-pr-body.mjs`）只看正文形状，规则与处置：

- **会红**：同仓库分支的 PR 缺 `## Verification` / 段内为空 / 段内没有命令或链接 → job 红（不是 required check，红了也不挡合并，等维护者决定是否设成 required）。
- **不会红**：fork PR 与来源未知的 PR 只在该 job 里写 `::warning` 并留一条提醒评论，属于 **advisory**（fork 的 token 只读，评论可能发不出去，也不影响结果）。
- **兜底**：维护者（有写权限）给单个 PR 打 `pr-body-skip` 标签即跳过检查，job summary 会写明「已跳过」。
- **怎么修**：补一节 `## Verification` 写实际跑过的命令和结果即可；改正文（`edited`）或 push 都会自动重跑。


## 需要帮助

- 使用/安装问题：先看 [README Quick Start](README.md#quick-start)、[desktop/README.md](desktop/README.md) 和 [tests2/README.md](tests2/README.md)。
- 安全边界与已知缺口：[docs/security-audit-2026-12-20.md](docs/security-audit-2026-12-20.md)。
- 行为准则：请保持尊重、就事论事；不要发布仇恨、骚扰或他人的隐私/凭据。维护者可关闭违规内容。

## 稳定性验收（测试/CI 改动）

- 重复运行才算通过：修复 flaky 测试时先修根因（子进程/临时目录/端口/计时器/模块图），**不允许**用 skip、放宽断言或降低 coverage gate 过关；门禁只能随干净基线向上 ratchet。
- 验收步骤、连续运行次数、first-attempt CI 要求、覆盖率 floor 与证据记录见 [docs/stability-acceptance-2026-12-26.md](docs/stability-acceptance-2026-12-26.md)。
- 临时 `.ts` child 若位于包外，必须用 `.mts`/`type:module` 保持 ESM 单一模块图；`npm run test:coverage` 的 raw CJS/ESM guard 会直接拒绝 CJS wrapper 变体。
- 子进程测试用 `tests2/helpers/test-cleanup.ts`（等待退出 + EPERM 重试）；不要留未清理的 timer/端口监听/子进程。
