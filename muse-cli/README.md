# muse-cli 补丁：gateway.py（自动保存轮换的 hatch_sess）

本目录的 `gateway.py` 是 muse-cli 包内 `muse_cli/gateway.py` 的
修改版（2026-11-30 上线的 v2.3），与已部署文件内容一致。
两版部署（`deployments/direct/` 与 `deployments/vm-tunnel/`）
共用同一份 v2.3。

## v2.3 改了什么（相对 11-20 版）

- 白名单多了 `hatch_native_auth_device`：`api/auth/check` 回包里
  轮换出的这个字段也会随 `hatch_sess` 一起写回 `cookies.txt`
  （`datr` 仍只记日志、不写回）。这是 11-30 18:06 打上的唯一
  新变量，也是 12 月 cookie 活过 7 天那次实测里唯一变过的东西。
- 轮换可观测（2.1/2.2）：`rotation.log` 只在回包带白名单字段、
  首次出现非白名单字段、或响应头解析出错时记一行 JSON；
  `rotation-state.json` 记录 `saved` 次数等状态，最多每分钟
  刷新一次。日志里只记字段名、指纹前 12 位、`Max-Age` /
  `Expires`，绝不记 cookie 值。
- 其余仍是 11-20 的做法：文件锁 + 临时文件 + 原子替换，
  只换白名单字段的值，保存失败不影响本次调用。

## 实测（截至 2026-12-10，别当成保证）

- 人工导入基准 2026-11-30 16:41 CST；12-07 18:30 跨过 7 天窗口、
  12-08 09:30 活到第 8 天、12-10 检查活到第 10 天，三桥 active，
  12 月 8 日以来无新 401。
- 轮换不等于续命：回包 `Max-Age=2592000` 不能当到期日依据；
  30 天那份到期会不会再轮换仍未验证。预警锚点必须是人工导入
  时间，绝不能用 `rotation-state.json` 的 `last_saved_ts`。

## 改了什么

在 `fetch_access_token` / `fetch_session_info` / `fetch_hatch_token`
收到 200 回包后，调用新增的 `_persist_rotated_cookie()`：

- 白名单包含 `hatch_sess` 与 `hatch_native_auth_device`（`datr` 等其他字段仅记日志、不写回），取每个白名单字段最后一条有效头（`Max-Age > 0` 优先，其次未过期的 `Expires`；`Max-Age <= 0` 视为删除指令，不会被 `Expires` 救回）。实测 `api/auth/check` 会返回先一条 `Max-Age=0` 清旧值、再一条 `Max-Age=2592000` 即 30 天的新值；`api/session` 只回 `hatch_vml`，`api/hatch/token` 只回 `hatch_gw`，那两处会跳过写回。
- 写回前对所有待更新字段做 CAS 校验（与本进程启动时读到的磁盘原值一致才写，避免半新半旧组合）；新值与当前值不同才写。写回时用 `cookies.txt.lock` 文件锁（`fcntl.flock`，最长等 10 秒）+ 同目录临时文件 + chmod 600 + fsync + `os.replace` 原子替换，只换白名单字段的值，其余 cookie 的顺序与值不动；JSON 格式的 cookie 文件不改写。
- 保存失败绝不抛异常，不影响本次调用（只是这次没续上）。
- 绝不打印 cookie 值，只在 stderr 写一行
  `muse-cli: rotated <field> saved (max-age=...)`（如 `hatch_sess`、`hatch_native_auth_device`），同时在 `rotation.log` 记录字段名与 12 位 SHA-256 指纹。
- cookie 文件路径取 `MUSE_CLI_COOKIES_FILE` 环境变量（仅供测试），
  否则读 `~/.config/muse-cli/config.json` 的 `cookies_file`，
  默认 `~/.config/muse-cli/cookies.txt`。

## 部署

```sh
cp <venv>/lib/python3.12/site-packages/muse_cli/gateway.py \
   ~/.config/muse-cli/gateway.py.bak-YYYYMMDD   # 先备份
cp muse-cli/gateway.py \
   <venv>/lib/python3.12/site-packages/muse_cli/gateway.py
python3 -m py_compile <venv>/lib/python3.12/site-packages/muse_cli/gateway.py
```

然后跑 `muse-cli status` 验证，再重启桥服务看预热日志。
直连版直接跑 venv 的 `muse-cli`；VM 版经
`deployments/vm-tunnel/muse-cli-via-vps.sh`（走隧道）。

## 实测（2026-11-20）

- 副本测试：单次轮换保存成功、5 个并发进程同时写文件仍完整
  （12 个 cookie、单个 `hatch_sess`、权限 600、无残留临时文件）、
  保存路径不可写时调用仍正常返回 token。
- 上线后首次 `muse-cli status` 即轮换保存，`cookies.txt`
  5188 → 5199 字节，权限 600；两桥重启预热成功（主桥 4.6s、
  家人号 4.3s），微信实测收发正常。
- 浏览器导出的 token 约 7 天有效，轮换后的 token 为 30 天，
  到期约 2026-12-20。**未验证：30 天那份老了会不会再轮换**
  （见 [../CHANGELOG.md](../CHANGELOG.md) 的后续观察项）。
