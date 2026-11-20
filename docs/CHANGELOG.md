# 变更记录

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
