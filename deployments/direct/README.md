# 直连部署（当前生产，2026-12-07 起）

## 环境

- 自有 VPS；Node 22.13+；Python 3.11+ venv 里的 muse-cli
- 不装 faster-whisper（微信语音走微信自带转写，缺失时安全降级）；ffmpeg 可装可不装，只用于视频抽帧/音轨
- 桥以普通用户运行，模板里的 `YOUR_SERVICE_USER` 换成实际用户名，`muse_cli_path` 直接指 venv 的 `muse-cli`，不经过任何包装脚本

## 文件

- `wechat-muse-bridge.service`：主号；`wechat-muse-bridge-family.service`：家人 1；`wechat-muse-bridge-family2.service`：家人 2
- 三个 unit 结构相同，只是 `WorkingDirectory` / `ExecStart` 指向各自 profile 下的 `bridge.js` 副本（三个副本内容一致），`Description` 不同
- 关键字段：`Restart=on-failure`，`RestartSec=10`，`StartLimitIntervalSec=600` / `StartLimitBurst=3`（600 秒内失败 3 次即停，不无限重试），`MemoryMax=250M`，`CPUQuota=40%`
- 没有隧道服务、没有 drop-in、没有看门狗、没有 cron 巡检；`config.json`、`cookies.txt`、`tasks.db`、`state/` 不在仓库里，部署时从运行中的机器取

## 安装

```sh
# 把 YOUR_SERVICE_USER 换成实际用户名
sudo cp deployments/direct/wechat-muse-bridge*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wechat-muse-bridge.service wechat-muse-bridge-family.service
# family2 只有配了第二个家人才启
systemctl is-active wechat-muse-bridge.service wechat-muse-bridge-family.service
```

装好后看预热日志：`Muse 连接预热成功` 即正常。`config.json` 里 `muse_cli_path` 必须直接指 venv 的 muse-cli，不要指旧版的包装脚本。

## 已知缺口

直连版上没有任何巡检或告警：401 连败触发 systemd 熔断后会静默停机，只有查日志才知道。这是已知状态，不是不小心漏了——真要补，应该是 直连版上新写一个轻量检查，而不是把 VM 版看门狗搬回来。

## Cookie 实测（写到 2026-12-10 为止，别当成保证）

- 人工导入基准：2026-11-30 16:41 CST；gateway.py v2.3（多了 `hatch_native_auth_device` 同步）是唯一新变量
- 2026-12-07 18:30 跨过 7 天窗口、12-08 09:30 活到第 8 天、12-10 检查活到第 10 天，三桥 active，12 月 8 日以来无新 401
- 轮换不等于续命：回包 `Max-Age=2592000` 不能当到期日依据；30 天那份到期会不会再轮换仍未验证，见 [../../CHANGELOG.md](../../CHANGELOG.md)
