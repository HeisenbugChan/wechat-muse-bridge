# muse-cli 补丁：gateway.py（自动保存轮换的 hatch_sess）

本目录的 `gateway.py` 是 muse-cli 包内 `muse_cli/gateway.py` 的
修改版（2026-11-20 上线），与已部署文件内容一致。

## 改了什么

在 `fetch_access_token` / `fetch_session_info` / `fetch_hatch_token`
收到 200 回包后，调用新增的 `_persist_rotated_cookie()`：

- 只认 `hatch_sess` 这一项，取最后一条 `Max-Age > 0` 的
  Set-Cookie（实测只有 `api/auth/check` 会回它：先一条
  `Max-Age=0` 清旧值，再一条 `Max-Age=2592000` 即 30 天的新值；
  `api/session` 只回 `hatch_vml`，`api/hatch/token` 只回 `hatch_gw`，
  那两处是 no-op）。
- 新值与当前值不同才写；写回时用 `cookies.txt.lock` 文件锁
  （`fcntl.flock`，最长等 10 秒）+ 同目录临时文件 + chmod 600 +
  fsync + `os.replace` 原子替换，只换 `hatch_sess` 这一项的值，
  其余 cookie 的顺序与值不动；JSON 格式的 cookie 文件不改写。
- 保存失败绝不抛异常，不影响本次调用（只是这次没续上）。
- 绝不打印 cookie 值，只在 stderr 写一行
  `muse-cli: rotated hatch_sess saved (max-age=2592000)`。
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

然后跑 `muse-cli status`（经 `bridge/muse-cli-via-vps.sh`）验证，
再重启两个桥服务看预热日志。

## 实测（2026-11-20）

- 副本测试：单次轮换保存成功、5 个并发进程同时写文件仍完整
  （12 个 cookie、单个 `hatch_sess`、权限 600、无残留临时文件）、
  保存路径不可写时调用仍正常返回 token。
- 上线后首次 `muse-cli status` 即轮换保存，`cookies.txt`
  5188 → 5199 字节，权限 600；两桥重启预热成功（主桥 4.6s、
  家人号 4.3s），微信实测收发正常。
- 浏览器导出的 token 约 7 天有效，轮换后的 token 为 30 天，
  到期约 2026-12-20。**未验证：30 天那份老了会不会再轮换**
  （见 docs/CHANGELOG.md 的后续观察项）。
