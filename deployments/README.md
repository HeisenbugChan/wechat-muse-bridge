# 部署方式：二选一

桥的共享代码在仓库根目录（`bridge/bridge.js`、`muse-cli/gateway.py`），部署方式按机器分两个目录，二者只差部署层，代码是同一份。

| | `deployments/direct/`（当前生产） | `deployments/vm-tunnel/`（已冻结） |
|---|---|---|
| 机器 | 自有 VPS，稳定不换机 | 临时 VM，会被替换、`/etc` 会丢 |
| muse-cli 出口 | 直连 muse.ai，无隧道、无代理变量 | SSH 隧道 `127.0.0.1:11080`（SOCKS5H），只给 muse-cli 子进程设代理 |
| 看门狗 | 没有，靠 systemd `Restart=on-failure` | 有，每 30 分钟巡检，补 unit 并拉起 |
| 桥服务用户 | 普通用户（模板里是 `YOUR_SERVICE_USER`） | root |
| 语音转写 | 不装 faster-whisper，只用微信自带转写 | faster-whisper（tiny 模型） |

选法：现在用的就是 直连版；VM 版 2026-12-07 11:35 冷切换后退役，只留档。两个目录都不含 `config.json`、`cookies.txt`、`*.db`、私钥——这些永远不进仓库。

注意：仓库根目录还留着 VM 时代的那几个文件（`muse-vps-tunnel.service`、`bridge/muse-cli-via-vps.sh`、`bridge-tunnel-dropin-10-tunnel.conf`、`wechat-muse-bridge.service` 模板），是历史遗留，与 `deployments/vm-tunnel/` 里是同一份内容。以后清理根目录旧文件时再删，删之前先改掉 `docs/DEPLOY.md` 里指向根目录的路径。
