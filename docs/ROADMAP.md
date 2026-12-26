# 版本规划（Roadmap）

本项目定位为稳定、可控、可审计的个人与家庭微信 × Muse 桥接工具，采用语义化版本（SemVer：`主版本.次版本.修订号`）按里程碑发版，不追求高频更新，所有变更均以**先报方案、测试通过、可手动回滚**为前提。

## 版本路线

### v1.1.0 — 架构整理、隐私脱敏与双路线确立（已发布）

- **隐私与仓库清理**：移除测试样本与注释中的真实任务/提醒痕迹，清理根目录重复的遗留部署文件，合并单一 `CHANGELOG.md`，归位历史验收快照 `docs/ACCEPTANCE_v1.0.0.md`。
- **双部署路线并行支持**：确立 `deployments/direct/`（自有 Linux / VPS 直连）与 `deployments/vm-tunnel/`（Muse 自带临时 VM + 看门狗）两条官方并行路线，同步修复看门狗源文件路径与 `faster-whisper` 选装校验。
- **质量与工程化防线**：修复测试上下文与 CI 构建，新增 Python 网关语法检查与自动化隐私守卫测试（`tests/privacy-guard.test.mjs`）；补齐 Issue/PR 模板、Release 自动分类与浅/深色双适配文档视觉。
- **同步核心运行能力**：正式随 `v1.1.0` 节点发布自动归档隐藏、Tgid 三道关单实例探活、`muse-cli/gateway.py` v2.3 轮换持久化与 AI 部署提示词。

### v1.2.0 — 直连版运维补强、容错与回复体验优化（已发布）

- **自有机器直连版只读告警**：在 `deployments/direct/` 增加 `direct-monitor.sh` + `direct-monitor.env.example` 只读巡检脚本（`[wechat-bridge]` 前缀 Telegram 告警、去重与恢复通知，绝不自动重启或改 Unit）。
- **解归档瞬时故障重试**：为 `bridge/bridge.js` 中幂等的解归档调用补充 1–2 次短退避重试（仅针对 HTTP 502/503/504，遇到 401 立即失败不重试）；归档失败继续保持原“交给 10 分钟兜底”策略。
- **部署脚本探活对齐**：将 `scripts/deploy.sh` 的 PID 文件检查升级至与 `bridge.js` 一致的 Tgid + cmdline 三道关校验，避免残留 PID 撞上线程 TID 误拒部署。
- **回复速度与交互体验优化**：落地 `cliReply` 快路径（带 `seq > baseline` / 空标记 / 文件异常回退）、方案 A 精简归档查询 + `gateway.py` 短 TTL 缓存（含旋转指纹同步与 401/404/502 清缓存重试）、微信原生 `sendTyping`（输入态生效时首条进度气泡推迟至 60s）、渐进轮询（`1.5s→2s→3s→4s`）及非 `markdown` 偏好温和清洗（保护 URL/代码块/单 `_`/单 `*`）。
- **登录态观察结论**：持续通过 `api/auth/check` 短 TTL 窗口维持 `gateway.py` v2.3 轮换与长期观察记录更新。

### v1.3.0 — 静默自动换会话、记忆卡交接与 `/新对话`（已发布）

- **家人号静默自动换会话 + 记忆卡交接（已发布，并于 `v1.3.1` 补齐休眠唤醒与远端附件自动拉取）**：按 profile 在 `config.json` 独立开关（`auto_rotate_session`，默认关，推荐给 `family` / `family2` 开启；全 profile 支持手动 `/新对话` 与 `/新对话 清空` 指令）；当四重静默条件（`rotate_timezone` 下 `03:00–05:00`、累计真实轮次 ≥ `150`、空闲 ≥ `4` 小时、无运行中任务且未来 15 分钟内无待发提醒）全部满足且当日未冷却时，加任务级互斥锁并显式指定旧/新会话号完成“合并提炼 ≤8 条偏好落盘 `state/memory-card.md`（600）→ `session-start` 建新会话并静默注入 → 磁盘与内存同步原子切换 `weixin_session_id` → 归档旧会话”；任一步失败立即中止并保留旧会话，本地 `tasks.db` 的提醒、待办、文件索引与个人偏好不受影响。
- 补齐视频清晰人声在微信端的完整端到端验收记录（留待后续补测）。
- 根据长期使用统计评估是否调整默认 Muse 单次调用超时与任务总超时配置。

### v1.4.0 — 零唤醒认证保活、401 熔断自愈、4 层巡检与远端入站同步（已发布）

- **空闲期零唤醒认证保活与自愈**：`muse-cli/gateway.py` 与 `bridge/muse-auth-keepalive.py` 通过 `POST /api/auth/check` 实现跨进程协同保活（0 VM 唤醒、默认 12h 节流、`auth-health.json` 脱敏可观测、401 熔断不空刷、替换 `cookies.txt` 自动恢复、跨进程轮换竞态磁盘重载重试）。
- **4 层纵深巡检与用户体验闭环**：`deployments/direct/direct-monitor.sh` 升级覆盖 systemd 存活、HTTP-only 保活、Muse 401 告警/恢复与微信 `errcode=-14` 告警/恢复；`bridge/bridge.js` 补齐所有前置失败路径的用户明确反馈（消除静默黑洞）、修复 `waitForReply` 401 快速失败与定时器泄漏、修复多 profile 标签识别，并整合远端入站附件 512KB 分块同步（`bridge/muse-fs-push.py`）。

## 明确不做（Non-Goals）

为保持项目边界清晰、代码可长期单人维护，以下方向明确不在计划内：

- **不做多模型抽象或通用 Bot 框架**：后端明确绑定完整 Muse（共享记忆、文件与工具），不抽象成通用多厂商对话框架。
- **不做自动更新**：所有升级与回滚保持显式人工确认与备份记录，避免后台静默变更线上环境。
- **不接入非官方微信注入/逆向协议**：仅使用官方 ClawBot 通道，避免引入高封号风险。
- **不做无必要的大规模代码拆分**：在核心模块稳定运行的前提下，避免为风格偏好强行拆解引入回归风险。

## 发版约定

每次正式 Release 同步完成四件事：

1. 更新 `bridge/package.json`（及 `bridge/package-lock.json`）版本号与根目录 `CHANGELOG.md`。
2. 确认 GitHub Actions 全绿（Node 22 / 24 构建、全量单测、隐私守卫、Python 语法检查）。
3. 推送语义化 Git Tag（如 `v1.1.0`）。
4. 发布结构化 Release Notes，明确列出本次更新、双路线兼容性、升级/回滚要点与已验证范围（严格区分代码回归与手机实测）。
