## Summary

<!-- 这个 PR 解决什么？关联 Issue：Fixes #... -->

## Change type

- [ ] Bug fix
- [ ] Security fix
- [ ] Documentation / tests / CI
- [ ] Desktop (existing desktop surface)
- [ ] Other (explain; new product features are currently frozen)

## Verification

<!-- 写出你实际跑过的命令和结果，而不是“应该没问题”。 -->

- [ ] `npm run typecheck`
- [ ] `npm run audit:imports`
- [ ] `npm run audit:catches`
- [ ] `npm run audit:any`
- [ ] `npm run audit:prod`
- [ ] `npm run dead:check`
- [ ] 相关测试（`test:legacy` / `test:tests2` / `test:desktop` / 指定测试文件）
- [ ] 如影响覆盖面：`npm run test:coverage`
- [ ] 如涉及安全门禁：`npm run test:mutation`
- [ ] 如涉及 `desktop/` Electron 主进程/托盘/通知：手工烟测说明

## Safety checklist

- [ ] 没有提交 `.env`/`.env.*`、密钥、真实 transcript、`.ouroboros/sessions/` 或本地编辑器元数据
- [ ] 没有削弱 fail-closed 权限、只读 latch、路径/egress、secret 脱敏、MCP 净化或费用上限；如有安全相关改动，已加回归测试
- [ ] 没有新增空 `catch` / 显式 `any` / 未使用 import/export；桌面渲染不使用 `innerHTML` 渲染不可信内容
- [ ] 协议/行为变化是增量兼容的；已更新 `CHANGELOG.md` 与相关文档中的测试/覆盖/审计数字
- [ ] 新功能已得到范围确认（v1.25.x 冻结）；未修改 `docs/desktop-mvp-plan.md` 的非目标边界

## Notes for reviewers

<!-- 风险、取舍、未覆盖的边界或后续事项 -->
