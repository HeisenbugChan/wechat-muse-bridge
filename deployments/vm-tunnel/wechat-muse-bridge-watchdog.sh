#!/usr/bin/env bash
# wechat-muse-bridge 看门狗：VM 被替换后 /etc/systemd/system 会丢失，
# 此脚本补回 unit 文件并确保服务处于 active。
# 覆盖主桥 wechat-muse-bridge 与家人 profile wechat-muse-bridge-family。
# 由看门狗 cron worker 每 30 分钟执行一次（2026-10-30 起为省额度由 15 分钟改为 30 分钟）。
set -u
UNIT_SRC="$HOME/wechat-muse-bridge/deployments/vm-tunnel/wechat-muse-bridge.service"
UNIT_DST="/etc/systemd/system/wechat-muse-bridge.service"
FAMILY_UNIT_SRC="$HOME/wechat-muse-bridge/deployments/vm-tunnel/wechat-muse-bridge-family.service"
FAMILY_UNIT_DST="/etc/systemd/system/wechat-muse-bridge-family.service"
LOG="$HOME/wechat-muse-bridge/bridge/logs/watchdog.log"
# 人工停机标记：服务在 10 分钟内拉起失败 ≥3 次时（如 Muse cookie 401 反复失败），
# 看门狗 worker 或本脚本 2.4 熔断逻辑置位此文件。此后脚本仍补回 unit 文件/shim 并做进程数检查，
# 但不再自动拉起服务（避免无效拉起死循环刷 401）。
# cookie 刷新后删除该文件，自动拉起即恢复。
HALT_FILE="$HOME/wechat-muse-bridge/bridge/logs/restart-halted"
MAIN_LOG="$HOME/wechat-muse-bridge/bridge/logs/bridge.log"
FAMILY_LOG="$HOME/wechat-muse-bridge/bridge/profiles/family/logs/bridge.log"
# 2.4 熔断参数：10 分钟内预热 401 去重后 ≥3 次即停手并微信告警。
FUSE_WINDOW_S=600
FUSE_THRESHOLD=3
ALERTED_FILE="$HOME/wechat-muse-bridge/bridge/logs/restart-halted-alerted"
ALERT_TEXT_FILE="$HOME/wechat-muse-bridge/bridge/logs/restart-halted-alert.txt"
PUSH_SCRIPT="$HOME/wechat-muse-bridge/bridge/wechat-push.mjs"
NODE_BIN="$(command -v node || echo /usr/bin/node)"

note() { echo "$(date -u +%FT%TZ) $1" >> "$LOG"; }

# 2.4：统计最近 FUSE_WINDOW_S 秒内预热 401 的去重秒数。
# 日志是两行一组：带 UTC 时间戳的“预热失败”行，紧跟一行无时间戳的
# “auth error: api/session -> 401...”；只认这组才算一次预热 401，
# 预热失败但下一行不是 401（如网络错）不计入。
# 主桥+家人共用同一份 cookies，本来就会同秒齐炸，所以按秒去重——
# 同一秒无论几条都只算 1 次。窗口用 epoch 秒比较，不拼字符串。
warmup_401_seconds() {
  awk '
    /Muse 连接预热失败/ { ts=$1; pending=ts; next }
    pending && /auth error: .* -> 401/ { print pending; pending=""; next }
    { pending="" }
  ' "$MAIN_LOG" "$FAMILY_LOG" 2>/dev/null | while read -r ts; do date -d "$ts" +%s 2>/dev/null; done | sort -u | awk -v cutoff="$(($(date +%s) - FUSE_WINDOW_S))" '$1 >= cutoff' | wc -l
}

# 2.4：发送熔断告警。只在 wechat-push.mjs 退出码为 0 时写 alerted 标记；
# 推送失败（网络抖动、UNKNOWN/FAILED）不写标记，下轮继续重试，不会静默锁死。
# count=0 时（halt 由 cron worker 置位、窗口内已无 401）发通用文案，不编次数。
send_fuse_alert() {
  local count="$1" detail
  if [[ "$count" -ge 1 ]]; then
    detail="10 分钟内预热 401 共 ${count} 次（主桥+家人同秒去重后），自动拉起已暂停。"
  else
    detail="自动拉起已暂停（预热 401 熔断），请检查后恢复。"
  fi
  {
    echo "[微信桥告警] Muse 预热 401 熔断"
    echo "$detail"
    echo "时间：$(date '+%Y-%m-%d %H:%M %Z')"
    echo "请重新导出 Muse 会话 cookie 装入后，删除 restart-halted 文件恢复自动拉起。"
  } > "$ALERT_TEXT_FILE"
  if "$NODE_BIN" "$PUSH_SCRIPT" bridge401 "$ALERT_TEXT_FILE" >> "$LOG" 2>&1; then
    date -u +%FT%TZ > "$ALERTED_FILE"
    note "INFO: 401 熔断告警已推送微信"
  else
    note "WARN: 401 熔断告警推送失败，下轮重试"
  fi
}

if [[ ! -f "$UNIT_DST" ]]; then
  cp "$UNIT_SRC" "$UNIT_DST" 2>/dev/null || { note "WARN: 无法写入 $UNIT_DST"; exit 0; }
  systemctl daemon-reload 2>/dev/null
  note "INFO: unit 文件已补回（VM 可能被替换过）"
fi

if [[ -f "$HALT_FILE" ]]; then
  HALTED=1
  note "INFO: 自动拉起已暂停（$(head -1 "$HALT_FILE" 2>/dev/null)）；删除 $HALT_FILE 后恢复"
else
  HALTED=0
fi

# 2.4：halt 已解除（用户删了 restart-halted）时清掉旧的 alerted 标记，
# 下次熔断才能重新告警；否则标记会把以后的告警永久静默掉。
if [[ ! -f "$HALT_FILE" && -f "$ALERTED_FILE" ]]; then
  rm -f "$ALERTED_FILE"
fi

# 2.4 熔断检查（置于自动拉起之前）：未停手时判断窗口内预热 401；
# 一旦熔断，本轮不再自动拉起，并立即微信告警。
if [[ "$HALTED" == 0 ]]; then
  FUSE_COUNT=$(warmup_401_seconds)
  if [[ "$FUSE_COUNT" -ge "$FUSE_THRESHOLD" ]]; then
    echo "$(date -u +%FT%TZ) 10 分钟内预热 401 去重后 ${FUSE_COUNT} 次，熔断停手" > "$HALT_FILE"
    HALTED=1
    note "WARN: 10 分钟内预热 401 去重后 ${FUSE_COUNT} 次，熔断：自动拉起已暂停"
    send_fuse_alert "$FUSE_COUNT"
  fi
elif [[ ! -f "$ALERTED_FILE" ]]; then
  # 已停手但从未告警成功（上轮推送失败，或 halt 由 cron worker 置位）：补发一次。
  send_fuse_alert "$(warmup_401_seconds)"
fi

# VPS 隧道：muse-cli 经 127.0.0.1:11080 走 VPS 出口，两桥预热都依赖它。
# VM 替换会清空 /etc/systemd/system 下的 tunnel unit 与两桥的 tunnel drop-in，
# 不补回会导致预热连不上 muse.ai、两桥反复拉起失败。必须先于两桥恢复。
TUNNEL_UNIT_SRC="$HOME/wechat-muse-bridge/deployments/vm-tunnel/muse-vps-tunnel.service"
TUNNEL_UNIT_DST="/etc/systemd/system/muse-vps-tunnel.service"
DROPIN_SRC="$HOME/wechat-muse-bridge/deployments/vm-tunnel/bridge-tunnel-dropin-10-tunnel.conf"
if [[ ! -f "$TUNNEL_UNIT_DST" ]]; then
  if cp "$TUNNEL_UNIT_SRC" "$TUNNEL_UNIT_DST" 2>/dev/null; then
    systemctl daemon-reload 2>/dev/null
    note "INFO: tunnel unit 文件已补回（VM 可能被替换过）"
  else
    note "WARN: 无法写入 $TUNNEL_UNIT_DST"
  fi
fi
for svc in wechat-muse-bridge wechat-muse-bridge-family; do
  dropin_dir="/etc/systemd/system/$svc.service.d"
  if [[ ! -f "$dropin_dir/10-tunnel.conf" ]]; then
    mkdir -p "$dropin_dir" 2>/dev/null
    if cp "$DROPIN_SRC" "$dropin_dir/10-tunnel.conf" 2>/dev/null; then
      systemctl daemon-reload 2>/dev/null
      note "INFO: $svc tunnel drop-in 已补回（VM 可能被替换过）"
    else
      note "WARN: 无法写入 $dropin_dir/10-tunnel.conf"
    fi
  fi
done
if ! systemctl is-active --quiet muse-vps-tunnel 2>/dev/null; then
  if systemctl start muse-vps-tunnel 2>/dev/null; then
    note "INFO: tunnel 服务已拉起"
    sleep 2
  else
    note "WARN: tunnel 服务拉起失败"
  fi
fi

if [[ "$HALTED" == 0 ]] && ! systemctl is-active --quiet wechat-muse-bridge 2>/dev/null; then
  if systemctl start wechat-muse-bridge 2>/dev/null; then
    note "INFO: 服务已拉起"
  else
    note "WARN: 服务拉起失败"
  fi
fi

# 家人 profile：与主桥同理，VM 替换后补回 unit 并拉起。
if [[ ! -f "$FAMILY_UNIT_DST" ]]; then
  if cp "$FAMILY_UNIT_SRC" "$FAMILY_UNIT_DST" 2>/dev/null; then
    systemctl daemon-reload 2>/dev/null
    note "INFO: family unit 文件已补回（VM 可能被替换过）"
  else
    note "WARN: 无法写入 $FAMILY_UNIT_DST"
  fi
fi

if [[ "$HALTED" == 0 ]] && ! systemctl is-active --quiet wechat-muse-bridge-family 2>/dev/null; then
  if systemctl start wechat-muse-bridge-family 2>/dev/null; then
    note "INFO: family 服务已拉起"
  else
    note "WARN: family 服务拉起失败"
  fi
fi

# faster-whisper CLI 入口：VM 替换会清空 /usr/local/bin（非持久目录），
# 而实现脚本与模型都在 home 目录下持久保存，这里仅在对应 venv python 存在时补回入口 shim。
# bridge.js 用 bare-name "faster-whisper" 调用，依赖 PATH 解析。
FW_BIN="/usr/local/bin/faster-whisper"
FW_PY="$HOME/faster-whisper-venv/bin/python"
FW_WRAPPER="$HOME/wechat-muse-bridge/deployments/vm-tunnel/faster-whisper-wrapper.py"
if [[ ! -x "$FW_BIN" && -x "$FW_PY" && -f "$FW_WRAPPER" ]]; then
  cat > "$FW_BIN" 2>/dev/null << SHIM
#!/bin/sh
# Shim: faster-whisper CLI for WeChat bridge (entry point).
# Real implementation lives in the repo (persistent across VM replacements):
#   $FW_WRAPPER
# Runs under the dedicated venv python which has faster_whisper installed.
exec "$FW_PY" "$FW_WRAPPER" "\$@"
SHIM
  chmod 755 "$FW_BIN" 2>/dev/null
  if [[ -x "$FW_BIN" ]]; then
    note "INFO: faster-whisper CLI 入口已补回（VM 可能被替换过）"
  else
    note "WARN: faster-whisper CLI 入口补回失败"
  fi
fi

# 单进程 sanity：超过 1 个则告警（不自动杀，按验收要求先停查日志）
n=$(pgrep -c -f "[n]ode $HOME/wechat-muse-bridge/bridge/bridge.js" 2>/dev/null) || n=0
if [[ "$n" -gt 1 ]]; then
  note "WARN: bridge.js 进程数=$n（期望 1），请人工检查"
fi
nf=$(pgrep -c -f "[n]ode $HOME/wechat-muse-bridge/bridge/profiles/family/bridge.js" 2>/dev/null) || nf=0
if [[ "$nf" -gt 1 ]]; then
  note "WARN: family bridge.js 进程数=$nf（期望 1），请人工检查"
fi
exit 0
