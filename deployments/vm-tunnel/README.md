# Muse 自带机器部署（方案 B · 临时 VM + 看门狗）

适合没有独立服务器、直接将桥接服务跑在 Muse 自带临时 VM 上的场景；与方案 A（`deployments/direct/`）共用完全一致的核心代码。

## 为什么需要这套部署层

临时 VM 可能被重建替换、`/etc/systemd/system` 下的 unit 文件会丢失；部分环境出口代理若对 `muse.ai` / `hatch.metaaivm.com` 的 CONNECT 返回 403 `policy_denied`，则需按需启用隧道分流。

## 文件说明

- `wechat-muse-bridge-watchdog.sh`：**必装**看门狗脚本（v2.4）。每 30 分钟巡检一次，补回丢失的 unit 文件并拉起服务；10 分钟内预热 401 去重后 ≥3 次即熔断停手并微信告警。部署时复制到 `$HOME`、`chmod +x` 并配置 cron，例如 `*/30 * * * * /home/YOUR_SERVICE_USER/wechat-muse-bridge-watchdog.sh`。
- `wechat-muse-bridge.service` / `wechat-muse-bridge-family.service`：临时 VM 路线使用的 unit 模板（使用前将 `YOUR_SERVICE_USER` 替换为实际运行用户，按环境需要决定是否保留代理变量）。
- `muse-vps-tunnel.service`（选装）：SSH `-D 127.0.0.1:11080` 动态转发，`<VPS_HOST>` / `<SSH_PORT>` 为占位符；仅用密钥认证且开启 `StrictHostKeyChecking=yes`。
- `muse-cli-via-vps.sh`（选装）：包装脚本，仅对 `muse-cli` 子进程设置 `socks5h://127.0.0.1:11080` 六个代理变量（必须使用 `socks5h` 远端解析 DNS）；从仓库取回后先 `chmod +x`。
- `bridge-tunnel-dropin-10-tunnel.conf`（选装）：为桥服务声明 `After` / `Wants=muse-vps-tunnel.service`，保证隧道先于桥启动。
- `faster-whisper-wrapper.py`（选装）：视频音轨或语音回退本地转写包装脚本（仅在需要时按 `docs/DEPLOY.md` 部署，看门狗仅在对应 venv python 存在时补回 `/usr/local/bin/faster-whisper` 入口）。

## 切换与回滚说明

如果后续从 Muse 自带机器迁移到自有机器直连版（方案 A），或仅停用旧 VM 看门狗，需同步停用外部 cron 并将旧机看门狗脚本替换为 `exit 0` 存根再写 `restart-halted`；若需切回本方案，先停用直连版桥服务，再同步最新 `cookies.txt` 与状态文件、恢复看门狗脚本并清理 `restart-halted` 后重新启用 cron。
