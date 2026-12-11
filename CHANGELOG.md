# 更新记录

## 2026-12-11 — 部署分目录与 AI 部署提示词

- 两版部署分目录保留：`deployments/direct/` 是当前生产（自有 VPS 直连，无隧道、无看门狗），`deployments/vm-tunnel/` 是 2026-11-20 的 VM 版留档；共享代码同步到生产版 `bridge/bridge.js`（11-30 版）与 `muse-cli/gateway.py` v2.3。
- 新增 `docs/AI_DEPLOY_PROMPT.md`（两条部署路线、语音默认微信自带、看门狗 cron、升级回滚、排错、红线），`docs/DEPLOY.md` 加部署方式二选一。详细变更见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

## 1.0.0 — 2026-10-12

首次整理公开发布。公开仓库从脱敏后的源码建立独立历史，原私有开发历史保留。

- 包含微信与 Muse 消息及附件桥接、独立 profile、部署/升级/回滚脚本与运维 skill。
- 包含资料找回、提醒和待办、长任务进度、失败任务重试、个人偏好。
- 保留附件暂时不可用时的有限重试、任务目录校验、逐段和逐附件回执、超时及未知结果保护。
- 整理安装、家人连接、日常使用、排错、贡献和安全说明；提供脱敏验收摘要。
- 项目自有材料采用 PolyForm Noncommercial 1.0.0；内置 SDK 及其本地修改保留 MIT。

公开整理不改变已同步版本的桥接运行代码。验证范围及待完成项见
[公开验收摘要](FINAL-REPORT.md)。
