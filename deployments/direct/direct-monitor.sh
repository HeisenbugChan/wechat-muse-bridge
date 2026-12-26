#!/usr/bin/env bash
# 直连版（deployments/direct/）4 层只读巡检 + 无唤醒认证保活 + Telegram Bot 告警脚本。
# 规则：
# - 绝不执行 systemctl start/restart/reload，绝不修改任何 unit 文件；
# - 凭据仅从本机未入库 env 文件读取，告警正文只发脱敏状态摘要，绝不附带凭据或聊天正文；
# - 4 层检查：
#   1) systemd unit is-active 状态（与既有逻辑一致）；
#   2) HTTP-only Muse 认证保活（POST /api/auth/check，0 VM 唤醒，12h 跨进程节流，401 熔断，换 cookie 后自动验活恢复）；
#   3) Muse Cookie 401 失效告警与自动恢复通知（服务 active 时也能 5 分钟内发现）；
#   4) 微信会话过期（state/wechat-health.json 的 errcode=-14）告警与恢复通知；
# - 同一次故障仅告警一次，恢复后自动清状态并发送恢复通知。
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
AUTH_KEEPALIVE_ENABLED="${AUTH_KEEPALIVE_ENABLED:-1}"
AUTH_KEEPALIVE_MIN_INTERVAL_S="${AUTH_KEEPALIVE_MIN_INTERVAL_S:-43200}"
AUTH_KEEPALIVE_SCRIPT="${AUTH_KEEPALIVE_SCRIPT:-${BRIDGE_BASE_DIR}/muse-auth-keepalive.py}"
MUSE_CONFIG_DIR="${MUSE_CONFIG_DIR:-$HOME/.config/muse-cli}"
MUSE_PYTHON_BIN="${MUSE_PYTHON_BIN:-}"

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

profile_dir() {
  local p="$1"
  if [[ "$p" == "default" ]]; then
    echo "${BRIDGE_BASE_DIR}"
  else
    echo "${BRIDGE_BASE_DIR}/profiles/${p}"
  fi
}

profile_log() {
  local p="$1"
  echo "$(profile_dir "$p")/logs/bridge.log"
}

profile_wechat_health() {
  local p="$1"
  echo "$(profile_dir "$p")/state/wechat-health.json"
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

resolve_muse_python() {
  if [[ -n "$MUSE_PYTHON_BIN" && -x "$MUSE_PYTHON_BIN" ]]; then
    echo "$MUSE_PYTHON_BIN"
    return 0
  fi
  local cfg_file="${BRIDGE_BASE_DIR}/config.json"
  if [[ -f "$cfg_file" ]] && command -v python3 >/dev/null 2>&1; then
    local found=""
    found="$(python3 - "$cfg_file" 2>/dev/null <<'PY'
import json, os, sys
try:
    cfg = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    if cfg.get("python_bin") and os.path.isfile(cfg["python_bin"]):
        print(cfg["python_bin"])
        raise SystemExit(0)
    cli = cfg.get("muse_cli_path") or ""
    for d in filter(None, [os.path.dirname(cli), os.path.dirname(os.path.realpath(cli)) if cli and os.path.exists(cli) else ""]):
        for name in ("python", "python3"):
            cand = os.path.join(d, name)
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                print(cand)
                raise SystemExit(0)
except Exception:
    pass
PY
)"
    if [[ -n "$found" && -x "$found" ]]; then
      echo "$found"
      return 0
    fi
  fi
  if [[ -x "$HOME/muse-cli-venv/bin/python" ]]; then
    echo "$HOME/muse-cli-venv/bin/python"
    return 0
  fi
  command -v python3 2>/dev/null || true
}

read_json_status_field() {
  local file="$1"
  [[ -f "$file" ]] || return 1
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" 2>/dev/null <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    print(d.get("status") or "")
except Exception:
    pass
PY
  else
    grep -oE '"status"[[:space:]]*:[[:space:]]*"[^"]+"' "$file" 2>/dev/null | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/'
  fi
}

rc=0
now_str="$(date '+%Y-%m-%d %H:%M:%S %Z')"
monitor_label="${MONITOR_LABEL:-${DEFAULT_UNIT_NAME:-$(whoami 2>/dev/null || echo host)}}"

# ---------------------------------------------------------------------------
# Layer 1 + Layer 4: systemd 服务存活 + 微信会话过期 (errcode=-14) 检查
# ---------------------------------------------------------------------------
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

  # Layer 4: 微信会话过期检查（仅当 state/wechat-health.json 存在时触发）
  wx_health_file="$(profile_wechat_health "$p")"
  wx_alert_file="${STATE_DIR}/${p}.wechat-expired.alerted"
  if [[ -f "$wx_health_file" ]]; then
    wx_status="$(read_json_status_field "$wx_health_file" || true)"
    if [[ "$wx_status" == "session_expired" ]]; then
      if [[ ! -f "$wx_alert_file" ]]; then
        msg="[wechat-bridge] 告警：${unit} (profile=${p}) 微信登录态已过期 (errcode=-14)，服务虽仍在运行但已暂停收发，请重新扫码登录（${now_str}）。"
        if send_tg "$msg"; then
          printf '%s status=session_expired\n' "$now_str" > "$wx_alert_file"
          chmod 600 "$wx_alert_file" 2>/dev/null || true
        else
          rc=1
        fi
      fi
    elif [[ "$wx_status" == "ok" && -f "$wx_alert_file" ]]; then
      msg="[wechat-bridge] 恢复：${unit} (profile=${p}) 微信登录态已恢复正常（${now_str}）。"
      if send_tg "$msg"; then
        rm -f "$wx_alert_file"
      else
        rc=1
      fi
    fi
  fi
done

# ---------------------------------------------------------------------------
# Layer 2 + Layer 3: HTTP-only Muse 认证保活（0 VM 唤醒）+ 401 失效/恢复告警
# ---------------------------------------------------------------------------
cookies_file="${MUSE_CLI_COOKIES_FILE:-${MUSE_CONFIG_DIR}/cookies.txt}"
auth_alert_file="${STATE_DIR}/muse-auth.alerted"

if [[ "$AUTH_KEEPALIVE_ENABLED" == "1" && -f "$AUTH_KEEPALIVE_SCRIPT" && -f "$cookies_file" ]]; then
  py_bin="$(resolve_muse_python)"
  if [[ -n "$py_bin" ]]; then
    ka_out=""
    ka_rc=0
    ka_out="$("$py_bin" "$AUTH_KEEPALIVE_SCRIPT" \
      --min-interval "$AUTH_KEEPALIVE_MIN_INTERVAL_S" \
      --cookies-file "$cookies_file" \
      --caller monitor 2>/dev/null)" || ka_rc=$?

    if [[ "$ka_rc" -eq 2 ]]; then
      if [[ ! -f "$auth_alert_file" ]]; then
        msg="[wechat-bridge] 告警：${monitor_label} Muse Cookie 已失效 (401)，保活已熔断等待重导 cookies.txt；写入新 cookie 后 5 分钟内自动验活恢复（无需重启服务）（${now_str}）。"
        if send_tg "$msg"; then
          printf '%s status=auth_expired\n' "$now_str" > "$auth_alert_file"
          chmod 600 "$auth_alert_file" 2>/dev/null || true
        else
          rc=1
        fi
      fi
    elif [[ "$ka_rc" -eq 0 ]]; then
      if [[ -f "$auth_alert_file" ]]; then
        msg="[wechat-bridge] 恢复：${monitor_label} Muse Cookie 验活通过，认证已恢复正常（${now_str}）。"
        if send_tg "$msg"; then
          rm -f "$auth_alert_file"
        else
          rc=1
        fi
      fi
    else
      echo "direct-monitor: auth keepalive transient error (rc=${ka_rc}): ${ka_out}" >&2
    fi
  fi
fi

exit "$rc"
