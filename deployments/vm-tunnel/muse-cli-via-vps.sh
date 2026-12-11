#!/bin/bash
# muse-cli via VPS tunnel: only this child process uses the SOCKS5H proxy.
# The bridge process (WeChat iLink) keeps using hatch-egress-proxy:3128.
#
# 用法：bridge/config.json 与 profiles/family/config.json 里把
# muse_cli_path 改成此脚本的绝对路径即可，bridge.js 与桥的 unit
# 本体不用动。隧道由 muse-vps-tunnel.service 提供（127.0.0.1:11080）。
# 必须用 socks5h（远端 DNS），socks5（本地 DNS）会在本机解析失败。
set -u
export HTTP_PROXY="socks5h://127.0.0.1:11080"
export HTTPS_PROXY="socks5h://127.0.0.1:11080"
export ALL_PROXY="socks5h://127.0.0.1:11080"
export http_proxy="socks5h://127.0.0.1:11080"
export https_proxy="socks5h://127.0.0.1:11080"
export all_proxy="socks5h://127.0.0.1:11080"
# NO_PROXY / no_proxy inherited unchanged from the bridge unit.
exec "$HOME/muse-cli-venv/bin/muse-cli" "$@"
