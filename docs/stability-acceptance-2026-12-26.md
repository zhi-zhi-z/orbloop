# 稳定性验收标准 — 2026-12-26（v1.25.5）

> 目标：这次不是“再修一个 bug”，而是把 **测试/覆盖率/CI/文档** 从“靠重跑和降低门槛维持绿色”拉回到可重复、可解释、可验收的状态。  
> 原则：**不把降低门槛当修复；不接受 rerun-until-green；所有数字从同一最终提交的验收运行里取。**

## 1. 范围与基线

- 基线提交：`9e7e935`（PR #21 合并后 main；v1.25.4 + #19/#20/#21）。
- 目标发布：**v1.25.5**（稳定性 patch；不新增用户功能）。
- 本轮已合并：PR #21（desktop selected workspace + switch）。合并后 main 无其他未合并分支/PR。
- 稳定性 pass 的 PR 以 `fix/stability-audit` 分支提交，最终通过 ruleset 的 PR + required checks 合入。

## 2. 发现的问题（根因，不是“跑挂了重跑”）

| # | 现象 | 根因 | 处置 |
|---|---|---|---|
| S1 | `tests2/desktop-protocol`、`wechat-entrypoint` 偶发 `EPERM` 删除临时目录，测试本身已通过 | `child.kill()` 只结束 tsx CLI 包装进程，真正 node 子进程仍占着 cwd/临时目录；清理前未等待退出、Windows 无重试 | `spawnTsx` 直接 `node + tsx loader`（单进程，无包装层）；`stopChild` 等待退出；`cleanupTempDir` 带 EPERM 重试；desktop tests 同样处理 |
| S2 | 每轮 coverage 多约 60 秒，CI test job 变慢 | `wechat-entrypoint` fail-closed 测试的 60s `setTimeout` 在子进程正常退出后没有 `clearTimeout`，Node 事件循环被活活拖住 | 清除 timer（并统一用 `stopChild`） |
| S3 | `file-lock.ts` / `error-report.ts` 覆盖偶尔骤降（前者 ~57% vs ~89%，后者 42.1/92.72/50 vs 86.31/94.64/60），导致门禁随机红 | **不是 worker 丢失**：`file-lock.test.ts` 在仓库外临时目录写 `child.ts`/`holder.ts`（无 `"type":"module"`），tsx 把这些临时模块及其传递 import 的 `file-lock.ts`/`error-report.ts` 编成 **CJS**；ESM 测试运行也产生同一 file URL 的另一份 source map。c8 对同一 URL 合并两个不兼容变体，**last raw report 的 source-map 取胜**，文件名/PID 顺序随机决定结果。 | 临时 child/holder 改为 `.mts` + `file://` URL import（Windows ESM 不能用 `D:/...` bare specifier），彻底只有 ESM 一份 source map；去掉 tsx 包装层（见 S1）只是减少进程，不是本根因的修复。随后用连续 5 次 coverage 验证并**恢复原始门槛**（file-lock 60/55/70；error-report 80/75/55） |
| S4 | 测试清理失败会掩盖真实结果 | 清理 `rmSync` 无重试且抛错覆盖原测试结果 | 清理 helper 重试后若仍失败只告警（留下 `[test-cleanup]` 可观测），不把通过用例翻成 flake；验收标准禁止出现该告警 |
| S5 | 历史 CI 红/绿不一致（包含环境/端口/时序类） | 见验收步骤：复现、归类、修复；无法复现的必须给出证据与触发条件，不假装已修 | 见 §4、§5 |

## 3. 验收标准（Exit Criteria，全部必须满足）

### A. 审计与代码
- [ ] 代码审计（recent diff + 相关安全面）P1/P2 findings 全部修复并有回归测试；P3 要么修复，要么在验收文档里写清 **状态/为何暂留/触发条件/下一步**。
- [ ] 已合并 PR #21；无 open PR、无未合并远程分支；main 与本地同步。
- [ ] `npm run typecheck`、`audit:imports`、`dead:check`、`audit:catches`（≤1）、`audit:any`（≤464/61）、`audit:prod`（0）、full `npm audit`（0）全部通过。
- [ ] 解释器/临时目录/进程清理不泄漏：测试结束后无残留 node 子进程/临时目录（抽查 + 清理 helper 无告警）。

### B. 可重复性（本地，Windows；Node 24）
- [ ] `npm run test:coverage` **连续 5 次**：每次 exit 0；`tests` 数 ≥ 验收基线；`fail 0`、`skipped 0`；67 gates 全 PASS；**无** `EPERM`、`test-cleanup` 告警、`FAIL src/`、`Coverage gate failures`。记录每次耗时与整体 coverage。
- [ ] `npm run test:desktop` **连续 3 次**：每次全 PASS（当前 8 条）；无清理告警。
- [ ] 重点 flake 目标重复：`file-lock.test.ts` ×20、`desktop-protocol.test.ts` ×10、`wechat-entrypoint.test.ts` ×10、`wechat-shared-e2e.test.ts` ×3、`group-workspace.test.ts` ×3、`engine-protocol-e2e.test.ts` ×3；全部 exit 0。
- [ ] `test:legacy`（15/15）、`test:mutation`（11/11）、`test:soak`（120 turns + 20 group cycles）通过。
- [ ] 覆盖率 floor **恢复并上调**：`file-lock.ts` ≥ 90/60/90，`error-report.ts` ≥ 95/90/95（原为 60/55/70 与 80/75/55；v1.25.4 的 40/70/45 兜底值不再是基线）；同时 raw c8 guard 无 CJS/ESM 变体。记录实际值。
- [ ] 最终 README/tests2 的 tests 数量、coverage、gates、desktop 数量来自同一次最终验收运行，且一致。

### C. GitHub CI（first attempt，不接受 rerun 后成功冒充）
- [ ] 稳定性 PR 的 required checks（`test` + `linux`）首次通过。
- [ ] main push run 首次通过；对 main 额外 `workflow_dispatch` 运行 `tests` **2 次**均首次通过（同一提交）。
- [ ] 发布 tag `v1.25.5` 的 `tests` push run 首次通过。
- [ ] `soak` workflow 在 main 上手动触发 1 次首次通过（nightly 模式，500 turns/50 cycles 或按 workflow 默认）。
- [ ] 任何首次失败都记录 run ID、失败原因、修复/重跑原因；重跑通过不算验收通过。

### D. 文档与发布
- [ ] `README.md`、`tests2/README.md`、`CHANGELOG.md`、`docs/security-audit-2026-12-20.md`、`docs/desktop-mvp-plan.md`、`desktop/README.md`、`CONTRIBUTING.md`、`.env.example` 等与代码一致（版本、计数、coverage、scripts、env、desktop workspace 语义、npm 发布边界）。
- [ ] README/文档链接 0 broken；本文档 §5 有实测记录与剩余风险。
- [ ] 发布 **v1.25.5**：version/package-lock/CHANGELOG、tag、Release notes；`npm run test:desktop` 与 CI 记录写入验收记录。

## 4. 验收步骤（每轮按顺序执行）

1. **合分支 / 冻结基线**：合并所有 open PR；同步 main；确认无未合并分支；记录基线 commit。
2. **审计**：diff/安全/文档并行审计；把 findings 按 P1/P2/P3 分类，决定本批修/缓/接受的触发条件。
3. **修不稳定**：按根因修 harness（tsx 直连、清理、timer、时钟/端口）；先让目标测试重复运行稳定，**不先动门禁**。
4. **修审计 P1/P2**：代码修复 + 回归测试；随 PR 评审。
5. **本地验收**：按 §3 B 逐项执行；把每次运行结果写入 §5；任何一项失败 → 停，定位、修复，再从第 3 步重跑，不允许靠重跑或降门槛过关。
6. **文档同步**：用最终验收数据更新所有数字与语义；重跑 link check；更新验收记录。
7. **PR / CI**：开 PR；等 `test`+`linux` 首次绿；squash merge；同步 main。
8. **发布验证**：打 tag `v1.25.5` → Release；watch main/tag/nightly 首次绿；把 run ID 写入 §5。
9. **收尾**：检查无 open PR/临时进程/临时目录；给出“本轮完成 / 取舍与后续 / 下一轮建议”。

## 5. 实测记录（最终提交：v1.25.5 tag `32e324e` / PR #22；本证据更新在其后）

> 数字在最终验收运行完成后填写；本节是验收证据，不是预测。

| 项目 | 结果 | 证据 |
|---|---|---|
| `npm run typecheck` | PASS（src + tests 两个 tsconfig） | local 2026-12-26 |
| audits（imports/dead/catches/any/prod/full audit） | imports 0；dead clean；catches 1；any **463/61**（−1 并锁定）；prod 0；full audit 0 | `audit:any --update-baseline`；`scripts/any-baseline.json` |
| `test:coverage` ×5 | **5/5 PASS**；每次 600/600 pass、0 fail、0 skip、67 gates PASS、raw CJS guard clean、无 cleanup 告警；耗时 38/39/44/41/39s；覆盖 84.66/75.81–75.83/85.66 | `coverage/coverage-summary.json` + run 1–5 摘要（workspace `p243-cov-*`，验收后不随仓提交） |
| `test:desktop` ×3 | **3/3 PASS**；每次 10/10、0 fail、无 cleanup 告警；18/18/19s | `p244-desktop-*` 日志（本地验收） |
| flake 目标重复 | file-lock 20/20（52s）；desktop-protocol 10/10；wechat-entrypoint 10/10；wechat-shared-e2e 3/3；group-workspace 3/3；engine-protocol-e2e 3/3 | `p245-stress-*` 日志（本地验收） |
| legacy / mutation / soak | legacy **15/15**；mutation **11/11 killed**；soak 120 turns + 20 group cycles（loop 12 checks + group 14 checks）PASS（10s） | `p246-*` 本地验收日志 |
| coverage floors（file-lock / error-report） | **恢复并上调**：`file-lock.ts` 95.9/68.18/100 ≥ **90/60/90**；`error-report.ts` 100/96/100 ≥ **95/90/95**；raw CJS/ESM guard 0 | 5× coverage 的 `coverage-summary.json` 与 `check-coverage.mjs` 输出 |
| PR checks / main CI / 2×dispatch / tag / nightly | PR #22：`test` + `linux` **首次**通过（51929601797 / 51929610141）。main push `32e324e`：首次被我们自己并发发出的 `workflow_dispatch` 按 concurrency group **取消**（51929835524 attempt 1，非测试失败）→ attempt 2 **success**。tag `v1.25.5`：**首次** success（51929866041）。nightly（500 turns + 50 cycles）：**首次** success（51929875967）。额外 `workflow_dispatch`：51929889319、51930199369 两次 **success**（顺序执行）；另一次 51929880207 被同一 concurrency group 取消（并发调度操作，不是 flake）。 | https://github.com/zhi-zhi-z/orbloop/actions/runs/51929601797 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51929610141 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51929835524 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51929866041 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51929875967 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51929889319 · https://github.com/zhi-zhi-z/orbloop/actions/runs/51930199369 |
| 文档 link check / 最终测试计数 | 14 个 md 文件，0 broken；tests2 600；desktop 10；npm pack 188 文件（docs 包含、desktop/tests 排除） | 本地验收 |

**验收结论**：本地稳定/覆盖率矩阵全部通过；CI 的 PR、tag v1.25.5、nightly、额外 2 次 workflow_dispatch 均首次通过。唯一两次非绿是 **我们自己并发触发的 concurrency-group 取消**（main push 与一次额外 dispatch），不是测试/覆盖率失败；顺序重跑与后续顺序 dispatch 均成功，已在表中如实记录而非当作 first-attempt 绿。v1.25.5 已发布。

## 6. 剩余风险（accepted / deferred，含触发条件）

- **c8/tsx 覆盖率收集**：本轮已定位为 ESM/CJS 双 source-map 变体竞争（不是 worker 丢失）；临时 child 全部 ESM 后仍可能受 c8 外部实现影响；若 5 次验收出现覆盖异常，继续查收集链路而不是降门槛；验收失败即不发布。
- **c8 双变体问题的最终判断**：已连续 5 次通过，floor 已恢复并上调；raw CJS/ESM guard 现在会让任何旧式 temp `.ts` child 立刻失败。触发条件：升级 tsx/c8 或新增临时 child 时 raw guard 报警；届时修 fixture/loader，不放宽 gate。
- **Cloudflare/WeChat/外部通道**：稳定性 pass 不改变只读边界；公网暴露仍建议容器/VM。WeChat server 剩余 file-send/markdown/error 分支覆盖仍 deferred（真实 API 回调缺失时 mock 收益低）。
- **desktop Electron GUI**：CI 只跑 Node bridge/server， Electron 外壳仍手工 smoke；不把“Node tests 全绿”宣称成 GUI 全自动验证。
- **npm 发布**：发布/tarball 文档链接范围、npm registry 可见性，按 docs audit 的剩余项在 CHANGELOG/README 范围内处理或明确标为未发布；不假装 `npm i -g orbloop` 已可用。
- **accepted/deferred 的 workspace 语义**：`session_delete` 仍可按 id 跨工作区删除（非恢复操作；UI 已隐藏其他工作区 session）；旧版本 `meta.workDir` 指向旧包根的会话被隐藏、无自动迁移（`resume` 可新开会话）；缺 `meta.workDir` 按 unscoped；`resume` 跨工作区仍允许；同路径且 child 已死不自动重启；workspace 选择不持久化。触发条件：真实用户报告旧会话丢失/需要跨工作区恢复时，再做显式迁移或恢复 UI，而不是静默改语义。
- **npm 发布状态**：`npm view orbloop` 仍是 404（本轮只做 publish readiness）；README 已把 `npm i -g` 标为以 registry 实际上架为准，并给出源码/本地 link 路径。

## 7. 变更纪律（本轮自我约束）

- 不用 `--force` 推 main；不绕过 ruleset；不把 tag/release 当“先发再说”。
- 不把失败测试改宽松、不 skip、不删测试来过关；不新增 explicit `any` / 空 catch。
- 所有“稳定”结论必须能由命令重复得到；文档中的数字必须能从记录里对得上。
