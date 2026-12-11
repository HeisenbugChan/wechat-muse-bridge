# 更新记录

## 1.1.0 — 2026-12-11

架构整理、彻底脱敏、双部署路线并行确立与工程化防线升级。

- **两条官方并行部署路线**：确立 `deployments/direct/`（自有机器直连版）与 `deployments/vm-tunnel/`（Muse 自带机器版）并行支持；移除根目录 4 个重复旧文件（`wechat-muse-bridge.service`、`muse-vps-tunnel.service`、`bridge-tunnel-dropin-10-tunnel.conf`、`bridge/muse-cli-via-vps.sh`），将 `faster-whisper-wrapper.py` 归入 `deployments/vm-tunnel/`，并修复看门狗脚本源路径与条件重建逻辑。
- **单一变更记录与文档收口**：合并原有双份更新记录为根目录唯一 `CHANGELOG.md`；将原 `FINAL-REPORT.md` 归位为 `docs/ACCEPTANCE_v1.0.0.md` 历史验收快照；新增版本规划 [docs/ROADMAP.md](docs/ROADMAP.md)；同步修正 `muse-cli/README.md` 与 `gateway.py` v2.3 的白名单描述。
- **CI 修复与质量防线**：修复 `tests/delivery.test.mjs` 与 `tests/taskdir-prompt.test.mjs` 的 `runMuseCli` 上下文注入，将测试辅助文件归入 `tests/helpers/`；新增隐私守卫回归测试 `tests/privacy-guard.test.mjs`；`.github/workflows/ci.yml` 增加 `muse-cli/gateway.py` Python 语法检查；清理测试与历史中的非占位样本。
- **仓库视觉与协作模板**：更新双主题适配 SVG 架构图/路线图/交互示意与新版 `README.md`，补齐 Issue / PR 模板与 `.github/release.yml` 自动分类配置。

## 2026-12-11 — 占位符规则、回退测试与部署文档整理

- 新增 `docs/AI_DEPLOY_PROMPT.md`（两条部署路线、语音默认微信自带、看门狗 cron、升级回滚、排错、红线），`docs/DEPLOY.md` 增加部署方式二选一、unit 选择与语音默认说明，`deployments/vm-tunnel/README.md` 补看门狗 cron 调度示例。
- `ilink_user_id` 新建时仅识别 `<...>` / `YOUR_...` / `REPLACE_...` 占位符；新增 `tests/reply-fallback.test.mjs`（6 项全过，覆盖结束标记拆成独立气泡时的兜底拼接）；`scripts/deploy.sh` 末行改指 `deployments/`；`docs/UPGRADE.md` 与提示词补 `gateway.py` 覆盖前备份与手动回滚步骤；提示词 A 路线注明直连版无巡检、401 熔断静默停机风险；`docs/FAQ.md` 语音转写默认微信自带。

## 2026-12-07 — 新增自有机器直连路线与生产代码同步

- 将部署拆分为 `deployments/direct/`（自有机器直连版：普通用户运行、`Restart=on-failure`、`StartLimitIntervalSec=600` / `StartLimitBurst=3`、`MemoryMax=250M`、`CPUQuota=40%`）与 `deployments/vm-tunnel/`（Muse 自带机器版：看门狗、隧道与本地转写按需配合），两版共用根目录 `bridge/bridge.js` 与 `muse-cli/gateway.py`。
- 共享运行代码同步：包含空标记兜底、自动归档隐藏、进程内 `muse-cli` 调用串行化、`isPidAlive` 的 `Tgid` 三道关线程号防误判修复，以及 `muse-cli/gateway.py` v2.3（`hatch_sess` 与 `hatch_native_auth_device` 白名单原子轮换写回、`rotation.log` 与 `rotation-state.json` 脱敏可观测）。
- Cookie 观察口径（截至 2026-12-10）：2026-11-30 16:41 CST 人工导入基准在 `gateway.py` v2.3 下已连续存活 10 天且 12-08 以来无新 401；回包 `Max-Age=2592000` 仍不作为到期保证，30 天到期续期行为仍在观察。

## 2026-11-20 — 出口分流方案与 Cookie 自动轮换保存

- 为出口代理拦截 `muse.ai` 的临时 VM 环境提供分流方案：通过 `deployments/vm-tunnel/` 中的 `muse-vps-tunnel.service`（SSH `-D 127.0.0.1:11080` SOCKS5H）、`muse-cli-via-vps.sh` 与 `bridge-tunnel-dropin-10-tunnel.conf` 只对 `muse-cli` 子进程走远端 DNS 隧道，微信 iLink 流量保持原有出口代理。
- `muse-cli/gateway.py` 新增 `_persist_rotated_cookie()`：使用 `cookies.txt.lock` 文件锁与原子替换回写轮换字段，保持 `600` 权限且不打印明文 Cookie。

## 1.0.0 — 2026-10-12

首次整理公开发布，从脱敏后的源码建立独立公开历史。

- 包含微信与 Muse 消息及附件桥接、独立 profile、部署/升级/回滚脚本与运维 skill。
- 包含资料找回、提醒和待办、长任务进度、失败任务重试、个人偏好。
- 保留附件暂时不可用时的有限重试、任务目录校验、逐段和逐附件回执、超时及未知结果保护。
- 整理安装、家人连接、日常使用、排错、贡献和安全说明；提供脱敏验收摘要。
- 项目自有材料采用 PolyForm Noncommercial 1.0.0；内置 SDK 及其本地修改保留 MIT。

`1.0.0` 发布时的历史验证范围与限制见 [v1.0.0 验收快照](docs/ACCEPTANCE_v1.0.0.md)。
