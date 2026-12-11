<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg" />
  <img alt="微信 × Muse 桥接 | WeChat Muse Bridge" src="assets/hero-light.svg" width="100%" />
</picture>

<br />
<br />

[![构建与测试](https://github.com/HeisenbugChan/wechat-muse-bridge-public/actions/workflows/ci.yml/badge.svg)](https://github.com/HeisenbugChan/wechat-muse-bridge-public/actions/workflows/ci.yml)
[![版本发布](https://img.shields.io/github/v/release/HeisenbugChan/wechat-muse-bridge-public?display_name=tag&color=5E6AD2)](https://github.com/HeisenbugChan/wechat-muse-bridge-public/releases)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-%E2%89%A522.13-07C160)](docs/DEPLOY.md)
[![部署路线](https://img.shields.io/badge/Deploy-Direct_%7C_Muse_VM-6B7280)](deployments/README.md)
[![非商业许可](https://img.shields.io/badge/License-PolyForm_Noncommercial-2563eb)](LICENSE)

<p>
  <a href="#核心定位">核心定位</a> ·
  <a href="#两条官方部署路线">部署路线</a> ·
  <a href="#交互示意与能力一览">交互与能力</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/ROADMAP.md">版本规划</a> ·
  <a href="#文档与运维入口">文档索引</a>
</p>

</div>

---

## 核心定位

**WeChat Muse Bridge** 把你已登录的完整 **Muse 助手** 接入微信官方 ClawBot 通道——不只是转发给裸模型，而是把 Muse 的长期记忆、文件处理与工具能力直接延伸到手机微信。

| 设计特点 | 说明 |
| --- | --- |
| **完整 Muse 后端** | 与 Muse 主窗口共享记忆与工作区能力，可读写 Excel / Word / PPTX / PDF 并作为**真实微信附件**回传，正文不暴露服务器路径。 |
| **微信官方通道** | 扫码接入 ClawBot 会话，零注入、不碰非官方协议；支持文字、图片、微信语音、短视频与文件附件。 |
| **双路线并行部署** | 一套共享代码，同时支持**使用自己的机器（自有 Linux / VPS 直连）**与**使用 Muse 自带机器（临时 VM + 看门狗）**。 |
| **家人隔离与自动归档** | 支持多账号独立 Profile（独立扫码、独立对话、独立 SQLite 与目录）；平时自动归档隐藏，来消息自动解归档收发。 |

> **AI 辅助部署**：仓库内置完整 [AI 部署提示词](docs/AI_DEPLOY_PROMPT.md) 与 [运维 Skill](skills/wechat-muse-bridge/SKILL.md)，支持先检测环境、询问路线后再按规范执行部署。

---

## 两条官方部署路线

两条路线共用完全一致的核心代码（`bridge/bridge.js` 与 `muse-cli/gateway.py`），仅部署与保活层不同，详见 [deployments/README.md](deployments/README.md)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/deploy-modes-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/deploy-modes-light.svg" />
    <img alt="两条官方并行部署路线" src="assets/deploy-modes-light.svg" width="100%" />
  </picture>
</p>

| 维度 | 方案 A · 使用自己的机器 (`deployments/direct/`) | 方案 B · 使用 Muse 自带机器 (`deployments/vm-tunnel/`) |
| --- | --- | --- |
| **适用环境** | 自有稳定常驻 Linux 主机 / VPS | Muse 自带临时 VM（可能换机并重置 `/etc`） |
| **网络出口** | 直连 Muse 与微信，无隧道、无代理包装脚本 | 默认走 VM 出口；遇 403 拦截时按需选装 SSH SOCKS5H 隧道 |
| **保活与熔断** | 普通用户 systemd `Restart=on-failure` + 10 分钟 3 次熔断 | **看门狗必装**（自动补回 Unit 并拉起，401 连败熔断停手） |
| **语音转写** | 默认使用微信自带转写（免装本地模型） | 默认使用微信自带转写；视频音轨等场景按需选装 `faster-whisper` |

---

## 交互示意与能力一览

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/interaction-demo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/interaction-demo-light.svg" />
    <img alt="脱敏交互效果示意" src="assets/interaction-demo-light.svg" width="100%" />
  </picture>
</p>

> 上图为脱敏模拟示意，展示请求方式与交付形态；实际处理质量与耗时取决于 Muse 环境与网络条件。

| 能力 | 输入方式 | 处理方式与交付边界 |
| --- | --- | --- |
| **文件读写与回传** | 发 Excel / Word / PDF / PPTX，或直接要求生成新文件 | 交给 Muse 处理或生成，按真实微信附件回传；严格校验任务目录路径，防任意文件外泄 |
| **图片与扫描件** | 发照片、报错截图、扫描 PDF | 交给 Muse 图像工具理解与整理；已有中文扫描件样本通过，不作通用 OCR 承诺 |
| **语音与视频** | 发微信语音或短视频 | 语音优先用微信自带转写；视频固定抽 3 帧（前 120 秒内）并尝试音轨转写（清晰人声端到端验收待补） |
| **本地日常工具** | 固定文字命令（秒级响应，不占 Muse 对话） | 本地 SQLite 实现定时提醒（30s 调度）、待办管理、资料找回重发、回复偏好与长任务进度提示 |
| **多账号家人连接** | 为每位成员独立扫码绑定 Profile | 独立对话、数据库与媒体目录；**注意：共用同一 Muse 账号仍共享账号权限与费用**，详见 [多账号配置](docs/MULTI_ACCOUNT.md) |

<details>
<summary><strong>展开查看常用微信命令速查</strong>（完整列表见 <a href="docs/DAILY_TOOLS.md">docs/DAILY_TOOLS.md</a>）</summary>

```text
# 资料找回（按本连接文件索引）
最近文件
找文件 报告
再发文件 1

# 定时提醒（按北京时间解析，支持主动推送）
提醒我10分钟后 开会
提醒我 明天上午9点 提交周报
提醒列表
取消提醒 1

# 待办与失败重试
待办 买牛奶
待办列表
完成 1
重试最近失败任务

# 回复偏好（按账号隔离保存）
偏好 简短 / 偏好 详细 / 偏好 列表 / 偏好 纯文本 / 偏好查看 / 偏好 索引关
```

</details>

<details>
<summary><strong>展开查看历史 50 条任务响应速度样本</strong>（中位数 22.5 秒 · 平均 39.2 秒）</summary>

统计整理于 **2026-10-12（北京时间）**，来自实际部署保留日志（2026-10-10 06:35 至 2026-10-12 00:08），按任务 ID 去重并与数据库 `sent` 终态交叉核对：

| 指标 | 实测值 |
| --- | ---: |
| 有效普通任务样本 | 50 条（49 条纯文字 + 1 条附件） |
| 中位数耗时 | **22.5 秒** |
| 平均耗时 | **39.2 秒** |
| P90 耗时 | **85.9 秒** |
| 最快 / 最慢 | 11.4 秒 / 247.4 秒 |

- **计时口径**：从开始执行普通 Muse 任务到微信发送接口返回；不含媒体下载、排队与手机端送达耗时，也未混入本地秒级命令。
- **数据边界**：属于特定时段的历史样本，不代表所有网络或复杂文件任务的统一基准。

</details>

---

## 系统架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg" />
    <img alt="系统全景架构" src="assets/architecture-light.svg" width="100%" />
  </picture>
</p>

- **单实例与状态机**：每个 Profile 运行独立 `bridge.js` 进程，通过 `kill(0)` + `/proc/<pid>/status` 的 `Tgid` + `cmdline` 三道关防止线程号误判；每条消息写入独立 `tasks.db`，逐段、逐附件记录真实回执，发送结果不明确时标为 `unknown`、绝不盲目重发。
- **自动归档机制**：为适配归档会话只读限制，桥平时将目标会话保持归档隐藏，收到消息自动解归档收发，任务终态空闲 60 秒后重新归档，并配 10 分钟空闲兜底检查。
- **登录态原子轮换**：`muse-cli/gateway.py`（v2.3）通过文件锁与原子替换回写白名单轮换字段，凭据文件保持 `600` 权限，轮换日志仅记录字段名、有效期与 12 位指纹摘要，永不落盘明文 Cookie。

---

## 快速开始

### 前置条件

- 可常驻运行的 Linux 环境（自有机器或 Muse 自带 VM），具备 **Node.js ≥ 22.13**、`npm` 与 **Python 3**
- 已登录且可正常执行 `muse-cli status` 的 Muse 环境
- 可扫码绑定 ClawBot 的微信账号（`ffmpeg`、`faster-whisper`、`LibreOffice` 均按需选装）

### 安装步骤

```bash
git clone https://github.com/HeisenbugChan/wechat-muse-bridge-public.git
cd wechat-muse-bridge-public
export REPO="$(pwd)"
bash scripts/deploy.sh default
```

随后按 [安装指南](docs/DEPLOY.md) 完成 4 步收尾：

1. **补丁与会话**：备份并应用 `muse-cli/gateway.py` 补丁，创建本连接独占的 Muse 对话编号。
2. **写入配置**：填写 `$HOME/wechat-muse-bridge/bridge/config.json`（新建时 `ilink_user_id` 保留 `<...>` 或 `YOUR_...` 占位符）。
3. **扫码并启服务**：运行 `node scripts/qr-login.mjs --profile default`，根据所选路线从 `deployments/direct/` 或 `deployments/vm-tunnel/` 安装并启动 systemd 服务。
4. **手机实收验收**：按 [验收指南](docs/ACCEPTANCE.md) 在手机上实测文字回复、可打开的文件附件与 1 分钟到时提醒（服务 `active` 或数据库 `sent` 不能替代手机实收）。

> 已有线上部署升级前，请先阅读 [升级与回滚](docs/UPGRADE.md) 完成停服与一致性备份。

---

## 已验证范围与文档入口

<details>
<summary><strong>展开查看当前已验证范围与限制</strong>（历史验收快照见 <a href="docs/ACCEPTANCE_v1.0.0.md">docs/ACCEPTANCE_v1.0.0.md</a>）</summary>

| 范围 | 当前证据与限制 |
| --- | --- |
| 文字收发与文件回传 | 多套独立部署实测通过，用户确认真实附件可打开且正文不暴露内部路径 |
| 定时提醒 | 实测确认设置回复与 1 分钟到时主动送达（受微信 24 小时上下文窗口限制） |
| Office 与文本 PDF | 已有 Excel / Word / PPTX / 文本 PDF 样本通过，未在每次同步后全格式重测 |
| 扫描 PDF 与视频画面 | 已有中文扫描件与 3 帧视频画面样本通过，不代表任意清晰度或连续动作理解 |
| 视频清晰人声 | 本地转写已检查，微信端到端清晰人声验收仍待完成 |
| 自动化回归与隐私守卫 | GitHub Actions 在 Node 22 / 24 自动执行构建、全量回归测试、隐私守卫与 Python 语法检查 |

</details>

### 文档与运维入口

| 目的 | 入口 |
| --- | --- |
| 选择自有机器或 Muse 自带机器路线 | [部署方式二选一](deployments/README.md) · [AI 部署提示词](docs/AI_DEPLOY_PROMPT.md) |
| 从零安装与可选工具配置 | [安装指南](docs/DEPLOY.md) · [muse-cli 网关补丁说明](muse-cli/README.md) |
| 给家人新增独立微信连接 | [多账号配置](docs/MULTI_ACCOUNT.md) |
| 查看日常命令与使用限制 | [日常工具](docs/DAILY_TOOLS.md) |
| 升级、备份、回滚与排错 | [升级与回滚](docs/UPGRADE.md) · [常见问题](docs/FAQ.md) |
| 手机端真实验收与历史快照 | [验收指南](docs/ACCEPTANCE.md) · [v1.0.0 验收快照](docs/ACCEPTANCE_v1.0.0.md) |
| 查看版本演进与迭代计划 | [更新记录](CHANGELOG.md) · [版本规划](docs/ROADMAP.md) · [Releases](https://github.com/HeisenbugChan/wechat-muse-bridge-public/releases) |
| 交给支持 Skill 的助手运维 | [运维 Skill](skills/wechat-muse-bridge/SKILL.md) |
| 贡献代码与报告安全问题 | [贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) |

---

## 仓库结构与本地验证

```text
.
├── .github/        CI 工作流、Issue/PR 模板与 Release 分类配置
├── assets/         浅/深色双适配架构图、部署路线图与交互示意 SVG
├── bridge/         桥接主程序 (bridge.js)、配置模板与内置 weixin-agent-sdk
├── deployments/    两条官方并行部署路线：direct/（自有机器）与 vm-tunnel/（Muse 自带机器）
├── docs/           部署、多账号、日常工具、升级回滚、验收、路线图与 AI 部署提示词
├── muse-cli/       Muse 命令行网关补丁 (gateway.py v2.3) 与说明
├── scripts/        部署、扫码登录、新增账号、验收与回滚脚本
├── skills/         可复用的桥接运维 Skill
└── tests/          自动化回归测试、隐私守卫测试与 mock 辅助模块
```

```bash
cd bridge && npm ci && npm run build && npm test
python3 -m py_compile ../muse-cli/gateway.py
```

---

## 许可与第三方声明

- 项目自有代码、脚本、测试、文档与视觉资产采用 [PolyForm Noncommercial 1.0.0](LICENSE) 非商业许可（允许个人及其他非商业用途，商业用途需另行授权；不属于 OSI 定义的开源许可）。
- 内置 `weixin-agent-sdk` 及其本地修改保留 [MIT 许可](bridge/vendor/weixin-agent-sdk/LICENSE) 与原作者声明。完整依赖边界见 [NOTICE](NOTICE) 与 [第三方声明](THIRD_PARTY_NOTICES.md)。
- 真实配置、Cookie、微信登录态、任务数据库、私人附件与日志严禁提交到仓库，详见 [安全与隐私](SECURITY.md)。
- 本项目为独立工具，与微信、Muse 及 SDK 原作者无官方隶属或背书关系。
