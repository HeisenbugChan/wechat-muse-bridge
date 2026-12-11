# VM + 隧道 + 看门狗部署（已冻结，2026-11-20 版）

这是 2026-12-07 11:35 冷切换到 直连版 之前跑的版本，留档用，不要在新机器上按这套部署。

## 当时为什么是这套

临时 VM 会被替换，`/etc/systemd/system` 下的 unit 文件会丢；出口代理对 `muse.ai` / `hatch.metaaivm.com` 的 CONNECT 返回 403 `policy_denied`，微信直连又报 SSL 错误。所以才有三件套：隧道 + 包装脚本 + 看门狗。

## 文件

- `muse-vps-tunnel.service`：SSH `-D 127.0.0.1:11080` 动态转发，`<VPS_HOST>` / `<SSH_PORT>` 是占位符，部署时再换真实值；只用密钥认证，`StrictHostKeyChecking=yes`
- `muse-cli-via-vps.sh`：包装脚本，只给 muse-cli 子进程设 `socks5h://127.0.0.1:11080` 六个代理变量；必须用 `socks5h`（远端 DNS），`socks5` 会在本地解析失败；从仓库取回后先 `chmod +x`
- `bridge-tunnel-dropin-10-tunnel.conf`：桥服务加 `After` / `Wants=muse-vps-tunnel.service`，保证隧道先起
- `wechat-muse-bridge.service` / `wechat-muse-bridge-family.service`：当时在 VM 上实际跑的 unit，`User=root`，`Restart=always`，带 `hatch-egress-proxy:3128` 代理变量（微信 iLink 走原出口代理，muse-cli 走隧道）
- `wechat-muse-bridge-watchdog.sh`：看门狗 v2.4 备份；每 30 分钟跑一次，补回丢失的 unit 文件并拉起服务；10 分钟内预热 401 去重后 ≥3 次即熔断停手并微信告警。调度不在仓库里：部署时把脚本复制到 $HOME、chmod +x，自己加 cron，例如 `*/30 * * * * /home/YOUR_SERVICE_USER/wechat-muse-bridge-watchdog.sh`

## 退役

2026-12-07 迁移时看门狗 cron 已停用，旧 VM 上的脚本本体换成了直接 `exit 0` 的存根，旧桥三服务已停。没有这套的回滚计划就不要动 直连版上的桥；真要回滚，先停 直连版的桥，再把存根换回本目录这份脚本、删 `restart-halted`、重新启用 cron。
