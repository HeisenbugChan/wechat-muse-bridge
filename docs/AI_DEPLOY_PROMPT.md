# AI 部署提示词

下面是部署提示词全文，直接发给部署用的 AI 即可。不要改写，不要只发一半。

---

你是部署工程师。请按这个仓库把微信×Muse桥部署到一台 Linux 机器上。按顺序读完再动手，不要凭印象部署，不要跳过阅读：skills/wechat-muse-bridge/SKILL.md、deployments/README.md、docs/DEPLOY.md、muse-cli/README.md、bridge/config.example.json、docs/ACCEPTANCE.md。

0. 先摸清情况，再选路线
- 机器：uname -a、发行版和版本、Node 版本（要求 22.13+）、Python 3 版本、有没有 systemd、当前用户、$HOME、free -m、df -h。
- 网络：muse.ai 直连通不通、微信 iLink 直连通不通、出口有没有代理、有没有 403/policy_denied。
- 桥只出站（微信长轮询 + Muse 网关），不用开入站端口。
- 关键问题，先问用户再定，不要自己猜：
  1. 有没有一台稳定不换机的自有 VPS 能跑桥？
  2. 桥跑在哪里，是 VPS 还是现在的临时 VM？
  3. 全新装还是升级已有桥？
  4. 要不要语音、视频转写？
  根据回答按 deployments/README.md 二选一；升级走第 6 节，不要按全新装走。

A 路线：有自有 VPS 能跑桥（deployments/direct/）
- 桥放 VPS 上，muse-cli 直连 muse.ai；不要隧道、不要包装脚本、不要自动拉起看门狗。
- 建议按 `deployments/direct/README.md` 配置只读巡检 `direct-monitor.sh` + Telegram 告警（不自动重启、只读查 `is-active`，401 熔断时 `[wechat-bridge]` 告警并去重）；若未配该只读巡检，401 连败触发 systemd 熔断后会静默停机。
- unit 从 deployments/direct/ 取，YOUR_SERVICE_USER 换成实际用户名，MemoryMax、CPUQuota、Restart=on-failure 照模板来，不要改成 Restart=always。
- 不装 faster-whisper（见第 3 节语音）。

B 路线：没有自有 VPS 能跑桥，桥只能跑在临时 VM 上（deployments/vm-tunnel/）
- 看门狗是必装的：VM 会换机，/etc/systemd/system 下的 unit 会丢。把 deployments/vm-tunnel/wechat-muse-bridge-watchdog.sh 复制到 $HOME，chmod +x，用 cron 每 30 分钟跑一次，例如：
  `*/30 * * * * /home/YOUR_SERVICE_USER/wechat-muse-bridge-watchdog.sh`
  看门狗补回丢失的 unit 并拉起服务；10 分钟内预热 401 去重后 ≥3 次会熔断停手并微信告警，熔断后不要擅自恢复。
- unit 从 deployments/vm-tunnel/ 取，Restart=always；muse_cli_path 指包装脚本还是直接指 muse-cli，取决于下面隧道装不装。
- 隧道是选装的，不是必装的：只有 muse.ai 出口被拦（403/policy_denied）时才需要，而且隧道本身要一台能 SSH 的服务器做出口。没有这种服务器就先不装隧道，按默认出口跑 muse-cli status；通就不用隧道，不通就停下来问用户，不要自己编一个出口。装隧道时主机指纹要先核对，不要为了省事关掉 StrictHostKeyChecking。
- 微信 iLink 走 VM 原出口代理不动，只分流 muse-cli。

1. 通用安装
- 克隆 https://github.com/HeisenbugChan/wechat-muse-bridge-public，按 docs/DEPLOY.md 装依赖，跑 scripts/deploy.sh <profile> 建运行目录；已有运行中的桥必须先停掉再动，deploy.sh 自己会拒绝带消费者安装。
- 每个 profile 只能有一个消费者；多账号用 scripts/add-account.sh <名字> 建独立 profile（独立对话、独立目录、独立微信扫码），但各 profile 共用同一份 Muse 登录态和计费，换登录态影响所有 profile。
- 部署前在 bridge/ 跑 npm test，测试不过先修好再装。

2. 网关补丁
- 先确认 muse-cli 已装好、已登录：跑 muse-cli status，通不过就停下来问用户，不要往下装；仓库里没有 muse-cli 的安装步骤。
- 找到已装好的 muse-cli 的 venv（不要写死路径），把 muse-cli/gateway.py 覆盖到它的 site-packages/muse_cli/gateway.py，覆盖前先备份，覆盖后 py_compile 检查，再跑 muse-cli status 验证；它会把轮换出的 hatch_sess 和 hatch_native_auth_device 自动写回 cookies.txt。

3. 语音转写（默认微信自带，faster-whisper 是选装）
- 默认用微信服务端转写：语音消息优先用微信提供的转写文本，不装任何东西就能用。
- faster-whisper 只是回退和补充：微信没给转写、或要转视频音轨时才需要；装见 docs/DEPLOY.md，还要 ffmpeg 和模型缓存；内存小于 1G 的机器不要装。不装时缺失就安全降级：那条语音如实报“转写不可用”，不要编造转写内容。
- 不要把 faster-whisper 写成必装。

4. 配置和扫码
- 从 bridge/config.example.json 复制 config.json，填 muse_cli_path（直连版直接指 venv 的 muse-cli；VM 版装了隧道才指包装脚本，否则直接指 muse-cli）、weixin_session_id（muse-cli session-start 新建的对话编号，每个 profile 独立，绝不共用）、ilink_user_id（扫码登录后从日志取）。
- 新建 profile 时 ilink_user_id 先填 `<...>` 或 `YOUR_...` 形式的占位符，不要自创 `PENDING_xxx` 之类的值——qr-login.mjs 只认 `YOUR_`、`REPLACE_`、`<` 开头当占位符，其他值会被当成已绑定用户，扫码对不上就拒绝保存。
- 扫码：node scripts/qr-login.mjs --profile <名字>，二维码 5 分钟过期；主号用主号微信扫，家人 profile 用家人本人微信扫；已有绑定不能被其他扫码者静默覆盖，扫码者和已绑定 userId 对不上要拒绝覆盖。绝不把默认微信的 state 复制给家人 profile。

5. 服务和验收
- 从选定的部署目录取 unit，YOUR_SERVICE_USER 换成实际用户名，cp 到 /etc/systemd/system/，daemon-reload 后 enable --now；没有 systemd 的机器不要硬套，先停下来说清楚用什么保活。
- 验收按 docs/ACCEPTANCE.md：日志出现“Muse 连接预热成功”；在微信里发唯一标记要求原样回复，不要机械前缀；要两个附件且能在微信里打开；跑 bash scripts/verify.sh <profile> <标记> 核对部署哈希、单消费者和逐段逐附件回执；家人 profile 分开测。只看服务 active 和数据库 sent 不算通过；systemd active 不等于桥能收发。

6. 升级和回滚（只在升级已有桥时走）
- 按 docs/UPGRADE.md：先停消费者（默认和家人 profile 都停，确认没有前台手动启动的 bridge.js）；用 sqlite3 .backup 备份 tasks.db，不要直接 cp（WAL 模式会备坏）；备份 bridge.js（带时间戳）；覆盖 gateway.py 前先把 venv 里原文件备份到同一备份目录，回滚时手动拷回，再 py_compile 加 muse-cli status 验证（rollback.sh 只恢复 bridge.js）；node --check 加 sha256sum 核对哈希；再跑 scripts/deploy.sh；启动后用新标记跑 verify.sh。
- 回滚用 bash scripts/rollback.sh <profile>，只认本 profile 备份目录里的文件。

7. 排错
- 先读 skills/wechat-muse-bridge/SKILL.md 的排查节和 docs/FAQ.md、docs/DAILY_TOOLS.md：服务继承的代理要核对，NODE_USE_ENV_PROXY 不会自动提供代理值；systemd active 不等于能收发，按单 PID、预热成功、实际微信回复三样核对；不要只按往日故障模式断言平台封锁，报本轮脱敏错误加 shell/service 对照。

8. 部署完向用户汇报
- 选了哪条路线、为什么这么选；装了什么、没装什么（隧道装没装、faster-whisper 装没装、看门狗装没装）；验证结果；还缺什么、有什么已知缺口。

红线
- 绝不把 cookies.txt、config.json、*.db、私钥提交进仓库；文档和 unit 里只写 YOUR_SERVICE_USER / <VPS_HOST> / <SSH_PORT> 占位符，不写真实 IP、端口、账号、cookie 值。
- 见到 401 不要重启、不要回滚、不要重导，先做浏览器有效性对照实验，再报给用户等决定。
- 10 分钟内预热 401 ≥3 次触发熔断后不要擅自恢复，等用户决定。
- 没实测过的结论不要写成已解决；只写实测到的日期和结果。
- 遇到仓库里没写的环境问题先停下来报给用户，不要自己换一条路线硬上。
