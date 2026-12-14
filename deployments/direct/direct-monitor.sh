#!/usr/bin/env bash
# 直连版（deployments/direct/）纯只读巡检 + Telegram Bot 告警脚本。
# 规则：
# - 绝不执行 systemctl start/restart/reload，绝不修改任何 unit 文件；
# - 凭据仅从本机未入库 env 文件读取，告警正文只发脱敏状态摘要，绝不附带凭据或聊天正文；
# - 同一次故障仅告警一次，服务恢复 active 后自动清状态并发送恢复通知。
set -u

ENV_FILE="${DIRECT_MONITOR_ENV:-$HOME/.config/wechat-muse-bridge/direct-monitor.env}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

TG_BOT_TOKEN="${TG_BOT_TOKEN:-}"
TG_CHAT_ID="${TG_CHAT_ID:-}"
TG_API_BASE="${TG_API_BASE:-https://api.telegram.org}"
MONITOR_PROFILES="${MONITOR_PROFILES:-default family family2}"
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
BRIDGE_BASE_DIR="${BRIDGE_BASE_DIR:-$HOME/wechat-muse-bridge/bridge}"
STATE_DIR="${MONITOR_STATE_DIR:-$HOME/.local/state/wechat-muse-bridge-monitor}"

if [[ -z "$TG_BOT_TOKEN" || -z "$TG_CHAT_ID" ]]; then
  echo "direct-monitor: missing TG_BOT_TOKEN or TG_CHAT_ID (env file: $ENV_FILE)" >&2
  exit 1
fi

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

send_tg() {
  local text="$1"
  curl -fsS --max-time 15 -X POST \
    "${TG_API_BASE%/}/bot${TG_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TG_CHAT_ID}" \
    --data-urlencode "text=${text}" >/dev/null
}

profile_unit() {
  local p="$1"
  if [[ "$p" == "default" ]]; then
    echo "${DEFAULT_UNIT_NAME:-wechat-muse-bridge.service}"
  else
    echo "wechat-muse-bridge-${p}.service"
  fi
}

profile_log() {
  local p="$1"
  if [[ "$p" == "default" ]]; then
    echo "${BRIDGE_BASE_DIR}/logs/bridge.log"
  else
    echo "${BRIDGE_BASE_DIR}/profiles/${p}/logs/bridge.log"
  fi
}

detect_fuse_hint() {
  local unit="$1" log_file="$2"
  local j_out="" l_out=""
  j_out="$(journalctl -u "$unit" -n 30 --no-pager 2>/dev/null || true)"
  if [[ -f "$log_file" ]]; then
    l_out="$(tail -n 80 "$log_file" 2>/dev/null || true)"
  fi
  if printf '%s\n%s\n' "$j_out" "$l_out" | grep -qiE 'start-limit|StartLimit|auth error: .* -> 401|Muse 连接预热失败'; then
    echo "（疑似 401 预热熔断或 StartLimit 停机，请手动查日志与 cookies 状态）"
  else
    echo ""
  fi
}

rc=0
now_str="$(date '+%Y-%m-%d %H:%M:%S %Z')"

for p in $MONITOR_PROFILES; do
  unit="$(profile_unit "$p")"
  if [[ ! -f "${SYSTEMD_UNIT_DIR}/${unit}" ]]; then
    continue
  fi

  state="$(systemctl is-active "$unit" 2>/dev/null || true)"
  [[ -n "$state" ]] || state="unknown"
  alert_file="${STATE_DIR}/${p}.alerted"

  if [[ "$state" == "active" ]]; then
    if [[ -f "$alert_file" ]]; then
      msg="[wechat-bridge] 恢复：${unit} (profile=${p}) 已恢复 active（${now_str}）。"
      if send_tg "$msg"; then
        rm -f "$alert_file"
      else
        rc=1
      fi
    fi
  else
    if [[ ! -f "$alert_file" ]]; then
      log_file="$(profile_log "$p")"
      hint="$(detect_fuse_hint "$unit" "$log_file")"
      msg="[wechat-bridge] 告警：${unit} (profile=${p}) 当前状态=${state}${hint}（${now_str}）。只读巡检未自动重启。"
      if send_tg "$msg"; then
        printf '%s state=%s\n' "$now_str" "$state" > "$alert_file"
        chmod 600 "$alert_file" 2>/dev/null || true
      else
        rc=1
      fi
    fi
  fi
done

exit "$rc"
