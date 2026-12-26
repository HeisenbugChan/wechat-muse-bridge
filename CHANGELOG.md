# 更新记录

## 1.4.0 — 2026-12-26

零唤醒认证保活、401 熔断自愈、4 层巡检告警、用户可见失败反馈与远端入站附件分块同步。

- **HTTP-only 零唤醒认证保活与 401 熔断自愈**：`muse-cli/gateway.py` 新增 `keepalive_auth()` 与脱敏状态文件 `auth-health.json`（权限 `600`，零明文 Cookie），通过 `POST /api/auth/check` 直接维持滑动会话轮换，完全不建立 WebSocket、不唤醒休眠云端 VM；多桥共享同一份 `cookies.txt` 时经独立锁 `auth-keepalive.lock` 与 `min_interval`（默认 12h）协同节流；遇 `401` 立即熔断（0 空刷请求），重新写入新 `cookies.txt` 后自动清缓存、解除熔断并验活恢复（免重启服务）；修复多进程并发轮换竞态，旧 Cookie 触发 `AuthError` 时自动重读磁盘新 Cookie 重试且不污染新 Cookie 健康状态。
- **专用保活辅助脚本与内置保活调度**：新增 `bridge/muse-auth-keepalive.py`（支持 `--min-interval`、`--force`、`--status` 与清晰退出码）；`bridge/bridge.js` 新增内置协同认证保活调度器（默认每小时检查、12h 协同保活），同步更新 `scripts/deploy.sh` 与 `bridge/config.example.json`。
- **4 层直连巡检告警（终结“服务 active 但早已 401/掉线”盲区）**：升级 `deployments/direct/direct-monitor.sh`（严格保持纯只读，绝不自动重启服务），覆盖：① `systemd is-active` 存活（支持 `DEFAULT_UNIT_NAME`）；② 12h 零唤醒 HTTP-only 认证保活；③ 服务 `active` 状态下发现 Muse `401` 仍可在 5 分钟内发 Telegram 告警，换 Cookie 后自动发恢复通知；④ 读取 `bridge.js` 写入的 `state/wechat-health.json`，微信会话 `errcode=-14` 过期同样 5 分钟内告警并支持恢复通知。
- **消除任务失败“已读不回”黑洞与底层修复**：`bridge/bridge.js` 在 `ensureSessionUnarchived`、`getMaxSeq`、`muse-cli send` 与 `waitForReply` 失败时均向用户发送明确提示（区分 401 登录过期与瞬时故障，不再静默返回）；`waitForReply` 遇 401 立即中止且修复每轮轮询遗留 180s `setTimeout` 的定时器泄漏；修复 `PROFILE` 识别将 `family2` 误记为 `family` 的问题；合并远端入站附件路径映射与 `bridge/muse-fs-push.py` 512KB 分块上传能力并补齐全部测试兼容守卫。
- **全量测试补齐**：新增 `tests/test_gateway_keepalive.py` 与 `tests/v140-resilience.test.mjs`，9 项 Python 单测 + 86 项 Node 测试与隐私守卫全部通过。

## 1.3.1 — 2026-12-12

Muse 云端 VM 休眠冷唤醒自愈与跨机器缺失附件自动拉取。

- **Muse 云端 VM 休眠冷唤醒与退避延长**：`ensureSessionUnarchived` 与 `getMaxSeq` 在首次遇到 `502/503/504` 或网络瞬断时自动调用一次 `muse-cli wake` 唤醒休眠 VM，并将解归档退避窗口由 `1.5s → 3s` 扩展为 `3s → 6s → 10s → 15s`（约 34s 冷启动窗口；`getMaxSeq` 扩展为 `3s → 6s → 10s`）；遇到 `401` 仍立即失败，0 重试、0 唤醒。
- **跨机器缺失附件自动拉取**：新增 `pullRemoteFileFromMuse()` —— 当 Muse 回复声称 `生成文件：...`（经 `isPathInTaskDir` 校验位于任务目录内）但桥端 VPS 本地缺失时，自动通过 `muse-cli raw fs.read` 按相对于 `HOME` 的路径以 2MB 分块拉回本地（上限 20MB，原子落盘 `0600`）并上传发往微信；仅当远端 VM 上也不存在时维持缺文件提示与 `failed` 终态。
- **单测补齐**：新增 `tests/v131-wake-and-pull.test.mjs`，覆盖 34s 休眠唤醒恢复、401 快速失败、`fs.read` 分块二进制完整性、越界/超限拦截以及缺文件兜底回归。

## 1.3.0 — 2026-12-11

静默自动换会话、长期记忆卡交接与手动 `/新对话` 指令。

- **按 Profile 独立配置与时区安全门禁**：`bridge.js` 新增默认关闭的 `auto_rotate_session`、`rotate_turn_threshold`（150 轮）、`rotate_window_start_hour`/`end_hour`（`03:00–05:00`）、`rotate_timezone`（默认 `Asia/Shanghai`，避免 EST/UTC 宿主机时区偏差）、`rotate_idle_hours`（4 小时）与提醒守卫阈值（15 分钟内无待发提醒）。
- **四重静默条件与任务级互斥锁**：在 `tasks.db` 新增 `bridge_meta` 记录 `session_rotated_at` 与 `last_rotate_attempt_day`；仅统计上次换会话后 `status='sent'` 且 `command_kind IS NULL` 的真实 Muse 对话轮次；通过任务级并发锁 `withSessionLock` 串行化换会话与正常任务，避免新消息撞车旧会话；自动模式全程零气泡、零 typing，单日失败一次即冷却至次日凌晨再试。
- **五步无感交接与安全底线**：显式传入 `oldSessionId` / `newSessionId`（不依赖全局配置隐式切换）→ 合并保留此前长期偏好提炼 ≤8 条记忆卡并原子写入 `state/memory-card.md`（权限 `600`，不入库不进日志）→ `muse-cli session-start` 建新会话并静默注入验活 → 原子更新磁盘 `config.json` 与进程内存 `config.weixin_session_id`（免重启即刻生效）→ 尽力归档旧会话。任一步失败立即中止保留旧会话，`reminders` / `todos` / `file_index` / `user_prefs` 表不受影响。
- **手动 `/新对话` 指令**：全 profile 可用，支持 `/新对话`（合并延续长期记忆卡）与 `/新对话 清空`（纯净新建不带旧记忆），触发输入态与首尾简短提示。
- **测试与文档**：新增 `tests/v130-session-rotate.test.mjs`，同步更新 `bridge/config.example.json`、`docs/DAILY_TOOLS.md`、`docs/DEPLOY.md` 与 `docs/ROADMAP.md`。

## 1.2.0 — 2026-12-11

直连版只读告警补强、解归档容错、降冷启开销（方案 A）与回复体感优化。

- **直连版只读巡检 + Telegram 告警**：新增 `deployments/direct/direct-monitor.sh` 与 `direct-monitor.env.example`（纯只读 `systemctl is-active`，绝不自动重启或改 unit；告警与恢复通知统一带 `[wechat-bridge]` 前缀并做本地去重，恢复后自动清状态发恢复通知）。
- **`scripts/deploy.sh` 探活对齐**：`bridge.pid` 校验升级为与 `bridge.js` 一致的 `Tgid` + `cmdline` 三道关，防止线程号撞车误拒部署。
- **解归档瞬时 502/503/504 重试与方案 A 降冷启**：`bridge.js` 仅针对解归档链路增加最多 2 次短退避重试（`1.5s → 3s`，401 立即失败不重试，归档函数保持交由 10 分钟兜底）；精简归档状态二次复核与同一活跃窗口重复查询；`muse-cli/gateway.py` 增加 `vm_id`（300s）/ `access_token`（180s）短 TTL 缓存（权限 `600`，遇 `401/404/502` 立即清缓存回源重试，且写回轮换 Cookie 后自动刷新缓存指纹，确保持续触发 `api/auth/check`）。
- **`cliReply` 快路径与渐进轮询**：利用 `muse-cli send --wait 30` 已返回的 `reply` 对象（校验 `seq > baseline`、结束标记、剥离非空与文件自洽后）跳过冗余 `waitForReply` 冷启；常规轮询改为渐进间隔 `1.5s → 2s → 3s → 4s`。
- **微信原生“正在输入…”与温和排版清洗**：接入内置 SDK 的 `WeixinConfigManager` + `sendTyping`（收消息即刻触发并续期、终态取消），`ProgressNotifier` 首条文字气泡在输入态生效时推迟至 60s；`cleanReplyForWechat` 仅在非 `markdown` 偏好下将 `[文字](https://...)` 转为 `文字 (https://...)` 并剥离 `#` / `**` / `~~`（保护代码块、完整 URL，严禁清洗单 `_` 与单 `*`）。
- **附件缺漏告警与进度/文案打磨**：回复声称 `生成文件：` 但桥端本地找不到文件时记录 `WARN` 并向用户明确提示“未同步到桥端本地，未能发出”（任务标 `failed`，不再静默删路径假装送达）；取得 Muse 回复后立即停止 `ProgressNotifier` 避免出图前夕误弹进度气泡；当任务带有文字正文时省略附件前的固定“文件已生成。”冗余文案。
- **测试与 CI**：新增 `tests/v120-optimizations.test.mjs` 与 `tests/test_gateway_cache.py` 并纳入 GitHub Actions CI。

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
