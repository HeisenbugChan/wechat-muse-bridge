# 部署方式：二选一

桥的共享核心代码在仓库根目录（`bridge/bridge.js`、`muse-cli/gateway.py`），两条官方并行部署路线对应不同运行环境，二者只差部署与保活层：

| | 方案 A · `deployments/direct/`（自有机器直连版） | 方案 B · `deployments/vm-tunnel/`（Muse 自带机器版） |
|---|---|---|
| 适用场景 | 有自己的稳定常驻 Linux 主机 / VPS | 没有独立服务器，跑在 Muse 自带临时 VM（可能换机并重置 `/etc`） |
| muse-cli 出口 | 直连 muse.ai，无隧道、无代理变量 | 默认按网络情况直连；遇 403 拦截时选装 SSH 隧道 `127.0.0.1:11080`（SOCKS5H） |
| 看门狗 | 没有，靠 systemd `Restart=on-failure` + 熔断 | **必装**，定时巡检补回丢失的 unit 并拉起，401 连败熔断停手 |
| 桥服务用户 | 普通用户（模板里是 `YOUR_SERVICE_USER`） | 按所在 VM 实际服务用户配置（模板已脱敏为 `YOUR_SERVICE_USER`） |
| 语音转写 | 默认使用微信自带转写，不装本地模型 | 默认使用微信自带转写；视频音轨等场景按需选装 `faster-whisper` |

选法：有自己的常驻 Linux / VPS 优先选方案 A（`deployments/direct/`）；直接跑在 Muse 自带临时 VM 上选方案 B（`deployments/vm-tunnel/`）。两个目录都不含 `config.json`、`cookies.txt`、`*.db`、私钥——这些永远不进仓库。
