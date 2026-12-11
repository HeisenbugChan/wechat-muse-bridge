# 变更记录

## 2026-12-11 — AI 部署提示词与文档更新

- 新增 `docs/AI_DEPLOY_PROMPT.md`：给部署用的 AI 的提示词，先读 SKILL.md 再摸清机器、按 deployments/README.md 二选一（A 路线自有 VPS 直连、B 路线临时 VM + 看门狗必装、隧道选装）、语音默认微信自带、faster-whisper 选装、升级回滚与排错入口、红线；不写死具体机器，不写 cookie 导入提醒（muse-cli status 是兜底关口）。
- `docs/DEPLOY.md` 加部署方式二选一、unit 从选定部署目录取、语音默认说明；`deployments/vm-tunnel/README.md` 补看门狗 cron 调度例子；README 同步公开库的“响应速度实测”一节，并删掉系统版本硬编码。
- `ilink_user_id` 新建时只认 `<...>` / `YOUR_...` 占位符（qr-login.mjs 的规则，自创 `PENDING_xxx` 会被当成已绑定用户、扫码被拒，12-10 family2 实测）；新增 `tests/reply-fallback.test.mjs`（10-13，6 项全过，标记拆成独立气泡时的兜底）；`scripts/deploy.sh` 最后一行改指 `deployments/`，不再指根目录旧 unit；UPGRADE.md 与提示词补 gateway.py 覆盖前备份、回滚手动拷回（rollback.sh 只恢复 bridge.js）；提示词 A 路线补一句 直连版无巡检、401 熔断静默停机无人通知；FAQ 视频转写一节补默认微信自带转写。

## 2026-12-07 — 迁移到自有 VPS 直连；两版部署分目录保留

背景：临时 VM 会被替换、`/etc` 会丢，靠隧道 + 看门狗续命；12-07 11:35–11:36 冷切换到自有 VPS后，桥以普通用户直连 muse.ai 跑，隧道和看门狗都不再需要。本次把两版部署分目录留在同一仓库（见 `deployments/README.md`）：`deployments/direct/` 是当前生产，`deployments/vm-tunnel/` 是 2026-11-20 的 VM 版留档；共享代码 `bridge/bridge.js` 与 `muse-cli/gateway.py` 仍在根目录，两版共用。

### 1. 直连版（当前生产）

- 直连 muse.ai，无隧道、无包装脚本、无 drop-in；三个 unit（主号、家人、家人 2）均为 `Restart=on-failure`，`StartLimitIntervalSec=600` / `StartLimitBurst=3`，`MemoryMax=250M`，`CPUQuota=40%`；模板里的用户名是 `YOUR_SERVICE_USER` 占位符。
- 不装 faster-whisper，微信语音走微信自带转写；Node 22.13+，Python 3.11+ venv。
- 已知缺口：直连版上无任何巡检或告警，401 连败触发 systemd 熔断后会静默停机，只有查日志才知道。
- 验证（2026-12-07 11:35）：主桥预热 4.1s、家人桥 3.8s，两桥 active、无 401；12-10 检查三桥 active，12 月 8 日以来无新 401。

### 2. 共享代码同步到生产版

- `bridge/bridge.js`：从 GitHub 上 10-11 的旧版同步到 11-30 的生产版，含空标记兜底（10-13）、自动归档（10-20）、muse-cli 调用串行化与轮换日志捡回、isPidAlive 的 Tgid 判定修复（11-12）。
- `muse-cli/gateway.py`：从 11-20 版升到 v2.3，见 `muse-cli/README.md`；两版部署共用同一份 v2.3。

### 3. Cookie 实测（截至 2026-12-10，别当成保证）

- 人工导入基准 2026-11-30 16:41 CST；v2.3 多了 `hatch_native_auth_device` 同步，是唯一新变量。
- 12-07 18:30 跨过 7 天窗口、12-08 09:30 活到第 8 天、12-10 检查活到第 10 天。轮换不等于续命，回包 `Max-Age=2592000` 不能当到期日依据；30 天那份到期会不会再轮换仍未验证。
- 12-18 的轮换观察 cron 已在 12-07 停用（正文还是 VM/隧道写法），长期预警周期待定，锚点仍是人工导入时间。

### 安全说明

- 本次仍不提交 `cookies.txt`、私钥、`config.json`、`*.db`；直连版的 unit 模板里只有 `YOUR_SERVICE_USER` 占位符，无真实 IP、端口、cookie 值。
- 仓库根目录还留着 VM 时代的隧道文件，是历史遗留，与 `deployments/vm-tunnel/` 是同一份内容，以后清理时再删。

## 2026-11-20 — 网络分流修复与 cookie 自动保存

背景：2026-11-13 桥因 cookie 过期（401）停摆；11-20 重新导出
cookie 并装入后，桥仍起不来——出口代理对 `muse.ai` /
`hatch.metaaivm.com` 的 CONNECT 返回 403 `policy_denied`，
与 cookie 本身无关；直连又解析不到 `muse.ai`，微信直连则报
SSL 错误。本次修复分两件，都已上线并经微信实测验证。

### 1. 网络分流修复：解决原出口代理 403 拦截问题

- 微信 iLink 流量（`ilinkai.weixin.qq.com`）保持原出口代理
  `hatch-egress-proxy:3128`，不动。
- 只把 muse-cli（`muse.ai` / `hatch.metaaivm.com`）的流量分流到
  自有 VPS：新增 `muse-vps-tunnel.service`（SSH `-D 127.0.0.1:11080`
  动态转发，enabled，随系统启动；源文件见仓库根目录），
  新增包装脚本 `bridge/muse-cli-via-vps.sh`（只给 muse-cli 子进程
  设 `socks5h://127.0.0.1:11080` 六个代理变量，`NO_PROXY` 原样继承），
  两个桥 profile 的 `config.json` 各改一行 `muse_cli_path` 指向该脚本。
- 两个桥服务各加一个 drop-in（`bridge-tunnel-dropin-10-tunnel.conf`，
  仅 `After` / `Wants=muse-vps-tunnel.service`），保证隧道先起。
  `bridge.js` 与桥的 unit 本体均未改动。
- 关键细节：必须用 `socks5h`（远端 DNS）；`socks5`（本地 DNS）
  在本机解析会失败。从仓库取回后先 `chmod +x
  bridge/muse-cli-via-vps.sh`（快照推送不保留可执行位）。回滚约 2 分钟：把两处 `config.json` 的
  `muse_cli_path` 改回原值并重启桥服务即可。
- 验证（2026-11-20 11:08）：隧道与主桥、家人号三服务均为 active；
  `muse-cli status` 正常（vm_id 与部署前一致）；主桥预热 4.6s、
  家人号 4.3s；用户微信实测收发正常。

### 2. Cookie 自动保存与延期

- `muse-cli/gateway.py` 新增 `_persist_rotated_cookie()`（见
  `muse-cli/README.md`）：`api/auth/check` 回包里轮换出的新
  `hatch_sess`（`Max-Age=2592000`，即 30 天有效期）通过文件锁
  （`cookies.txt.lock`）+ 临时文件 + `os.replace` 原子替换自动写回
  `cookies.txt`，权限 600，只换这一项的值，其余 cookie 不动；
  保存失败不影响本次调用；绝不打印 cookie 值。
- 效果：浏览器导出的 token 约 7 天有效，自动轮换后变为 30 天。
  上线后首次 `muse-cli status` 即轮换保存，`cookies.txt`
  5188 → 5199 字节；两桥重启预热成功，微信收发正常。
- 原 `gateway.py` 备份在 `~/.config/muse-cli/gateway.py.bak-20261120`。

### 3. 后续观察项

- **2026-12-18 上午 9 点**观察一次：30 天 token 到期约 2026-12-20，
  届时查 `api/auth/check` 是否对这份 token 再次轮换续期。
  实测已知：浏览器发的那份会轮换，用轮换出的新值再调则不再回
  Set-Cookie——30 天那份老了会不会再轮换仍未验证。
  若未轮换，须在 12-20 前手动重导一次 cookie，不要等到 401。
- 家人侧主动推送仍需家人先发一条消息刷新 `context_token`
  （与 `hatch_sess` 是两套不同的凭证，见 2026-11-20 记录），
  刷新后再由用户确认是否重推。

### 安全说明

- `cookies.txt`、私钥、`.env`、`config.json`、`*.db` 永远不进仓库
  （见 `.gitignore`；本次新增 `cookies.txt.lock` 也已排除）。
- 仓库中的隧道 unit 用 `<VPS_HOST>` / `<SSH_PORT>` 占位符，
  部署时再换成实际值；SSH 只用密钥认证且开启严格主机密钥检查。
