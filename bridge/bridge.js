#!/usr/bin/env node
/**
 * bridge.js — 微信 ↔ Muse 桥接主进程
 *
 * 设计文档: ~/workspace/wechat-muse-bridge/DESIGN.md (v4)
 *
 * 流程: iLink getUpdates 长轮询 → 原始 message_id(字符串)去重 → SQLite 状态机
 * → 子进程 muse-cli(参数数组) → history 自轮询等标记
 * → sendmessage(固定 client_id, 单次发送无自动重试)
 *
 * 单进程串行: 一条消息完整走完才处理下一条。单实例: pidfile 原子创建 + stale 检查。
 * 凭据永不进日志: token/context_token/cookie 只出现 <redacted>。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

const execFileAsync = promisify(execFile);

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(BRIDGE_DIR, "config.json");
const DB_PATH = path.join(BRIDGE_DIR, "tasks.db");
const PID_PATH = path.join(BRIDGE_DIR, "bridge.pid");
const LOG_DIR = path.join(BRIDGE_DIR, "logs");
const LOG_PATH = path.join(LOG_DIR, "bridge.log");
const STATE_DIR = path.join(BRIDGE_DIR, "state");
const MEMORY_CARD_PATH = path.join(STATE_DIR, "memory-card.md");
const WECHAT_HEALTH_PATH = path.join(STATE_DIR, "wechat-health.json");
function getProfileLabel() {
  const normalized = BRIDGE_DIR.replace(/\\/g, "/");
  const m = normalized.match(/\/profiles\/([^/]+)\/?$/);
  const raw = m ? m[1] : "default";
  return raw.replace(/[^a-zA-Z0-9_-]/g, "") || "default";
}
const PROFILE = (() => {
  const lbl = getProfileLabel();
  return lbl === "default" ? "main" : lbl;
})();
const OLD_BRIDGE_STATE = path.join(
  os.homedir(),
  "workspace",
  "wechat-bridge",
  "state",
);

// vendored SDK 的状态目录（SDK 经 OPENCLAW_STATE_DIR 解析）
process.env.OPENCLAW_STATE_DIR = path.join(BRIDGE_DIR, "state", "weixin");

const sdkApi = await import("./dist/api/api.js");
const sdkTypes = await import("./dist/api/types.js");
const sdkConfigCache = await import("./dist/api/config-cache.js");
const sdkSyncBuf = await import("./dist/storage/sync-buf.js");
const sdkSessionGuard = await import("./dist/api/session-guard.js");
const sdkAccounts = await import("./dist/auth/accounts.js");
const sdkInbound = await import("./dist/messaging/inbound.js");
const sdkMediaDownload = await import("./dist/media/media-download.js");
const sdkMediaUpload = await import("./dist/cdn/upload.js");
const sdkMediaSend = await import("./dist/messaging/send.js");
const silkWasm = await import("silk-wasm");

const { getUpdates, sendMessage, sendTyping } = sdkApi;
const { MessageItemType, MessageType, MessageState, TypingStatus } = sdkTypes;
const { WeixinConfigManager } = sdkConfigCache;
const {
  SESSION_EXPIRED_ERRCODE,
  pauseSession,
  isSessionPaused,
  getRemainingPauseMs,
} = sdkSessionGuard;

/**
 * 结束标记（每任务唯一，非空）。
 * 格式：任务<微信原始 message_id>回复完毕。（独立一行，置于最终回复末尾）
 * - 自然语言格式：实测 Muse 会过滤【】括号式系统标记，但会原样输出自然语言标记（含完整 19 位 ID）；
 * - 含任务唯一 ID：history 归因时只认领本任务的标记，
 *   结合 --thread 会话隔离与 seq > baseline 位置约束，避免认领迟到的旧回复；
 * - 19 位数字 ID 在正常对话中不会自然出现，误判率极低；
 * - message_id 持久化于 DB tasks 表，重启后可重构同一标记，恢复流程可用。
 */
function markerFor(taskId) {
  return `任务${taskId}回复完毕。`;
}
const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 附件媒体常量
// ---------------------------------------------------------------------------
const MEDIA_DIR = path.join(BRIDGE_DIR, "media");
const MEDIA_MAX_BYTES = 20 * 1024 * 1024; // 20MB
const MEDIA_DOWNLOAD_TIMEOUT_MS = 120000; // 120 秒
const MEDIA_TYPE_LABEL = { 2: "图片", 3: "语音", 4: "文件", 5: "视频" };
const LOCAL_HOME_DIR = path.resolve(
  typeof os?.homedir === "function" ? os.homedir() : (process.env.HOME || ""),
);
const MEDIA_REL_FROM_HOME = path.relative(LOCAL_HOME_DIR, path.resolve(MEDIA_DIR)).replace(/\\/g, "/");
const MUSE_FS_PUSH_SCRIPT = path.join(BRIDGE_DIR, "muse-fs-push.py");
const MUSE_AUTH_KEEPALIVE_SCRIPT = path.join(BRIDGE_DIR, "muse-auth-keepalive.py");

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`缺少 ${CONFIG_PATH}，请先创建（见 config.example.json）`);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
  for (const k of ["ilink_user_id", "weixin_session_id", "muse_cli_path"]) {
    if (!cfg[k] || typeof cfg[k] !== "string")
      throw new Error(`config.json 缺少必填项: ${k}`);
  }
  return {
    // 任务总超时 8 分钟：计时起点为 runTask 开始（t0），覆盖 runTaskInner 全流程
    // 各阶段子超时：CLI 60s、单次history 15s、等待回复 180s、媒体下载 120s（独立）
    task_total_timeout_ms: 480000,
    muse_timeout_ms: 180000,
    auto_archive: false, // 自动归档总开关（2026-10-20 派工单）：默认关，profile config 显式开启
    muse_poll_interval_ms: 4000,
    cli_reply_fastpath: true,
    typing_indicator: true,
    progress_first_delay_ms: 60000,
    auto_rotate_session: false, // 家人号夜间静默自动换会话开关（默认关，按 profile 开启）
    rotate_turn_threshold: 150, // 触发自动换会话的累计真实 Muse 对话轮次阈值
    rotate_window_start_hour: 3, // 凌晨窗口起始小时（含，按 rotate_timezone）
    rotate_window_end_hour: 5, // 凌晨窗口结束小时（不含，按 rotate_timezone）
    rotate_timezone: "Asia/Shanghai", // 避免宿主机 EST 时区偏差
    rotate_idle_hours: 4, // 距离最近收发消息最短空闲小时数
    rotate_check_interval_ms: 10 * 60 * 1000, // 自动换会话后台检查间隔（10 分钟）
    rotate_reminder_guard_ms: 15 * 60 * 1000, // 未来 15 分钟内有待发提醒时不触发
    rotate_extract_timeout_ms: 90000, // 记忆卡提炼/注入单步超时（90s）
    history_limit: 50,
    history_call_timeout_ms: 15000, // 单次 history 调用超时 15 秒，可取消
    auth_keepalive_enabled: true, // 空闲期 HTTP-only 认证保活（不唤醒 VM，防止静置过期）
    auth_keepalive_interval_ms: 12 * 3600 * 1000, // 共享 cookies.txt 最小保活间隔（12 小时）
    auth_keepalive_check_ms: 60 * 60 * 1000, // 后台检查周期（1 小时，未到间隔自动跳过）
    ...cfg,
  };
}

// ---------------------------------------------------------------------------
// 日志（脱敏 + 轮转）
// ---------------------------------------------------------------------------
const secrets = [];
function redact(s) {
  let out = String(s ?? "");
  for (const v of secrets) {
    if (v && v.length > 8 && out.includes(v))
      out = out.split(v).join("<redacted>");
  }
  return out;
}
function log(level, msg) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > LOG_ROTATE_BYTES) {
      fs.renameSync(LOG_PATH, LOG_PATH + ".1");
    }
  } catch {
    /* 文件不存在 */
  }
  const line = `${new Date().toISOString()} [${level}] ${redact(msg)}\n`;
  fs.appendFileSync(LOG_PATH, line);
  if (level === "ERROR") console.error(line.trim());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 数据库
// ---------------------------------------------------------------------------
let db;
function openDb() {
  const first = !fs.existsSync(DB_PATH);
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`CREATE TABLE IF NOT EXISTS tasks(
message_id TEXT PRIMARY KEY,
status TEXT NOT NULL,
client_id TEXT,
from_user_id TEXT,
text TEXT,
context_token TEXT,
muse_baseline_seq INTEGER,
muse_stream_sid TEXT,
spawned_at INTEGER,
reply_text TEXT,
error TEXT,
send_attempts INTEGER DEFAULT 0,
media_type INTEGER DEFAULT 0,
media_path TEXT,
media_info TEXT,
media_status TEXT,
send_receipt TEXT,
created_at INTEGER,
updated_at INTEGER
);`);
  // 已有库的迁移：补齐媒体字段和发送回执
  for (const [col, ddl] of [
    ["media_type", "INTEGER DEFAULT 0"],
    ["media_path", "TEXT"],
    ["media_info", "TEXT"],
    ["media_status", "TEXT"],
    ["send_receipt", "TEXT"],
    ["text_send_results", "TEXT"],
    ["file_send_results", "TEXT"],
    ["account_id", "TEXT"],
    ["command_kind", "TEXT"],
  ]) {
    try {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${ddl}`);
      log("INFO", `tasks 表新增列 ${col}`);
    } catch {
      /* 列已存在 */
    }
  }
  try {
    fs.chmodSync(DB_PATH, 0o600);
  } catch {
    /* best-effort */
  }
  if (first) log("INFO", "tasks.db 已创建 (WAL, 600)");

  // ===== 资料找回：文件索引表（修复6：加 original_task_id 用于归属验证） =====
  db.exec(`CREATE TABLE IF NOT EXISTS file_index(
id INTEGER PRIMARY KEY AUTOINCREMENT,
account_id TEXT NOT NULL,
sender_id TEXT NOT NULL,
short_id TEXT NOT NULL,
file_name TEXT NOT NULL,
file_path TEXT NOT NULL,
file_size INTEGER DEFAULT 0,
direction TEXT NOT NULL,
original_task_id TEXT,
created_at INTEGER NOT NULL,
UNIQUE(account_id, sender_id, short_id)
);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_file_index_lookup
ON file_index(account_id, sender_id, created_at DESC);`);
  // 迁移：已存在的表加 original_task_id 列
  try { db.exec(`ALTER TABLE file_index ADD COLUMN original_task_id TEXT`); } catch {}

  // ===== 提醒：修复2/3 的状态机 =====
  // status: pending -> sending -> sent | failed | unknown | waiting_context | cancelled
  db.exec(`CREATE TABLE IF NOT EXISTS reminders(
id INTEGER PRIMARY KEY AUTOINCREMENT,
account_id TEXT NOT NULL,
sender_id TEXT NOT NULL,
text TEXT NOT NULL,
remind_at INTEGER NOT NULL,
status TEXT NOT NULL DEFAULT 'pending',
context_token TEXT,
retry_count INTEGER DEFAULT 0,
next_attempt_at INTEGER,
created_at INTEGER NOT NULL,
sent_at INTEGER,
is_test INTEGER DEFAULT 0
);`);
  try { db.exec(`ALTER TABLE reminders ADD COLUMN next_attempt_at INTEGER`); } catch {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_due
ON reminders(status, remind_at, next_attempt_at);`);
  // 迁移：加 unknown_noticed 列（跟踪是否已发送过状态说明）
  try { db.exec(`ALTER TABLE reminders ADD COLUMN unknown_noticed INTEGER`); } catch {}

  db.exec(`CREATE TABLE IF NOT EXISTS todos(
id INTEGER PRIMARY KEY AUTOINCREMENT,
account_id TEXT NOT NULL,
sender_id TEXT NOT NULL,
text TEXT NOT NULL,
status TEXT NOT NULL DEFAULT 'pending',
created_at INTEGER NOT NULL,
completed_at INTEGER
);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_todos_lookup
ON todos(account_id, sender_id, status, created_at DESC);`);

  // ===== 个人偏好 =====
  db.exec(`CREATE TABLE IF NOT EXISTS user_prefs(
account_id TEXT NOT NULL,
sender_id TEXT NOT NULL,
brevity TEXT NOT NULL DEFAULT 'normal',
output_format TEXT,
index_retention INTEGER NOT NULL DEFAULT 1,
updated_at INTEGER NOT NULL,
PRIMARY KEY (account_id, sender_id)
);`);

  // ===== 最新 context_token 持久化（用于提醒主动发送） =====
  db.exec(`CREATE TABLE IF NOT EXISTS user_context(
account_id TEXT NOT NULL,
sender_id TEXT NOT NULL,
context_token TEXT NOT NULL,
updated_at INTEGER NOT NULL,
PRIMARY KEY (account_id, sender_id)
);`);

  // ===== 桥接运行元数据（如换会话时间戳与失败冷却日） =====
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_meta(
key TEXT PRIMARY KEY,
value TEXT NOT NULL,
updated_at INTEGER NOT NULL
);`);
}
const getTask = (id) =>
  db.prepare("SELECT * FROM tasks WHERE message_id =?").get(id);

function getBridgeMeta(key) {
  try {
    const row = db.prepare("SELECT value FROM bridge_meta WHERE key = ?").get(key);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function setBridgeMeta(key, value) {
  db.prepare(
    `INSERT INTO bridge_meta(key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, String(value), Date.now());
}

function deleteBridgeMeta(key) {
  db.prepare("DELETE FROM bridge_meta WHERE key = ?").run(key);
}

function countMuseTurnsSince(sinceMs = 0) {
  const row = db.prepare(
    `SELECT COUNT(*) AS c FROM tasks
     WHERE status = 'sent'
       AND (command_kind IS NULL OR command_kind = '')
       AND COALESCE(created_at, 0) > ?`,
  ).get(sinceMs);
  return row?.c ?? 0;
}

function getLastTaskActivityMs() {
  const row = db.prepare(
    "SELECT MAX(COALESCE(updated_at, created_at, 0)) AS ts FROM tasks",
  ).get();
  return row?.ts ?? 0;
}

function hasUpcomingReminders(nowMs = Date.now(), guardMs = 15 * 60 * 1000) {
  const row = db.prepare(
    `SELECT COUNT(*) AS c FROM reminders
     WHERE status IN ('pending', 'sending') AND remind_at <= ?`,
  ).get(nowMs + guardMs);
  return (row?.c ?? 0) > 0;
}

/* ===== 资料找回：文件索引（修复6：归属验证） ===== */

function nextFileShortId(accountId, senderId) {
  const row = db.prepare(
    `SELECT COUNT(*) as cnt FROM file_index WHERE account_id = ? AND sender_id = ?`
  ).get(accountId, senderId);
  return String((row?.cnt ?? 0) + 1);
}

function indexFile(accountId, senderId, fileName, filePath, direction, originalTaskId = null) {
  try {
    // ④修复：索引时也验证路径（防恶意路径入库）
    if (originalTaskId) {
      const verified = verifyFilePath(filePath, accountId, senderId, originalTaskId);
      if (!verified) {
        log("WARN", `文件索引拒绝：路径验证失败`);
        return null;
      }
      filePath = verified; // 使用验证后的真实路径
    } else {
      return null;
    }
    if (!shouldIndexFile(accountId, senderId)) return null;
    const existing = db.prepare(`SELECT short_id FROM file_index
      WHERE account_id = ? AND sender_id = ? AND file_path = ? AND original_task_id = ?`)
      .get(accountId, senderId, filePath, originalTaskId);
    if (existing) return existing.short_id;
    const stat = fs.statSync(filePath);
    const shortId = nextFileShortId(accountId, senderId);
    const now = Date.now();
    db.prepare(
      `INSERT INTO file_index(account_id, sender_id, short_id, file_name, file_path, file_size, direction, original_task_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(accountId, senderId, shortId, fileName, filePath, stat.size, direction, originalTaskId, now);
    return shortId;
  } catch (e) {
    log("WARN", `文件索引失败`);
    return null;
  }
}

function listRecentFiles(accountId, senderId, limit = 10) {
  return db.prepare(
    `SELECT short_id, file_name, file_size, direction, created_at
     FROM file_index WHERE account_id = ? AND sender_id = ?
     ORDER BY created_at DESC LIMIT ?`
  ).all(accountId, senderId, limit);
}

function searchFiles(accountId, senderId, keyword, limit = 10) {
  return db.prepare(
    `SELECT short_id, file_name, file_size, direction, created_at
     FROM file_index WHERE account_id = ? AND sender_id = ? AND file_name LIKE ?
     ORDER BY created_at DESC LIMIT ?`
  ).all(accountId, senderId, `%${keyword}%`, limit);
}

/**
 * 修复7：自然语言日期+类型匹配
 * "把昨天那份表格再发我" → 昨天 + 表格类扩展名
 */
function searchFilesByDateAndType(accountId, senderId, dateDesc, extensions, limit = 10) {
  // 解析日期描述 → 时间范围（北京时间）
  const now = Date.now();
  const beijingOffset = 8 * 3600000;
  const beijingNow = new Date(now + beijingOffset);
  let startTs, endTs;
  if (dateDesc === '昨天') {
    const y = new Date(beijingNow);
    y.setUTCHours(0, 0, 0, 0);
    y.setUTCDate(y.getUTCDate() - 1);
    startTs = y.getTime() - beijingOffset;
    endTs = startTs + 86400000;
  } else if (dateDesc === '今天') {
    const t = new Date(beijingNow);
    t.setUTCHours(0, 0, 0, 0);
    startTs = t.getTime() - beijingOffset;
    endTs = startTs + 86400000;
  } else {
    return [];
  }
  const extPattern = extensions.map(e => `%${e}`).join('|');
  // SQLite 不支持正则，用多个 LIKE
  const likes = extensions.map(() => `file_name LIKE ?`).join(' OR ');
  const params = [accountId, senderId, startTs, endTs, ...extensions.map(e => `%${e}`)];
  return db.prepare(
    `SELECT short_id, file_name, file_size, direction, created_at
     FROM file_index WHERE account_id = ? AND sender_id = ?
     AND created_at >= ? AND created_at < ? AND (${likes})
     ORDER BY created_at DESC LIMIT ?`
  ).all(...params, limit);
}

function getFileByShortId(accountId, senderId, shortId) {
  return db.prepare(
    `SELECT short_id, file_name, file_path, file_size, original_task_id
     FROM file_index WHERE account_id = ? AND sender_id = ? AND short_id = ?`
  ).get(accountId, senderId, shortId) ?? null;
}

/**
 * ④修复：发送时验证归属（严格版）
 * - originalTaskId 必须存在
 * - tasks 表中 account+sender 必须匹配
 * - realpath 必须在 MEDIA_DIR 内，且在原任务目录内
 * - 不可 catch 忽略，失败返回 null 并记录原因
 */
function verifyFilePath(filePath, accountId, senderId, originalTaskId = null) {
  // ④：originalTaskId 必须提供
  if (!originalTaskId) {
    log("WARN", `文件验证拒绝：缺少 originalTaskId`);
    return null;
  }
  const task = getTask(originalTaskId);
  if (!task) {
    log("WARN", `文件验证拒绝：原任务不存在`);
    return null;
  }
  // ④：账号+发送者必须匹配（从 task 的 from_user_id 验证）
  // 注意：accountId 通过调用方传入，这里验证 sender
  if (task.from_user_id !== senderId || task.account_id !== accountId) {
    log("WARN", `文件验证拒绝：发送者不匹配`);
    return null;
  }

  let real, mediaReal;
  try {
    real = fs.realpathSync(filePath);
    mediaReal = fs.realpathSync(MEDIA_DIR);
  } catch (e) {
    log("WARN", `文件验证拒绝：路径解析失败`);
    return null;
  }
  if (!real.startsWith(mediaReal + path.sep) && real !== mediaReal) {
    log("WARN", `文件验证拒绝：路径逃逸`);
    return null;
  }
  if (!fs.existsSync(real) || !fs.statSync(real).isFile()) {
    log("WARN", `文件验证拒绝：文件不存在`);
    return null;
  }
  // ④：验证在原任务目录内（即使无 media_path 也检查目录）
  try {
    const taskDir = path.join(MEDIA_DIR, originalTaskId);
    const taskDirReal = fs.realpathSync(taskDir);
    if (!taskDirReal.startsWith(mediaReal + path.sep)) return null;
    if (!real.startsWith(taskDirReal + path.sep)) {
      log("WARN", `文件验证拒绝：不在原任务目录内`);
      return null;
    }
  } catch {
    log("WARN", `文件验证拒绝：原任务目录不存在`);
    return null;
  }
  return real;
}

function formatFileList(files) {
  if (!files.length) return "没找到相关文件。";
  return files.map((f) => {
    const date = new Date(f.created_at).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const size = f.file_size > 1048576
      ? `${(f.file_size / 1048576).toFixed(1)}MB`
      : `${Math.ceil(f.file_size / 1024)}KB`;
    const dir = f.direction === 'inbound' ? '收到' : '发出';
    return `${f.short_id}. ${f.file_name}（${size}，${date}，${dir}）`;
  }).join('\n');
}

/**
 * 修复5：幂等 client_id（固定消息+用途，不用时间戳）
 * 命令崩溃恢复不重复执行
 */
async function sendTextDirect(account, to, contextToken, messageId, purpose, text) {
  const clientId = `${messageId}:${purpose}`;
  const result = await sendOnce(account, to, text, contextToken, clientId, messageId);
  db.prepare(`UPDATE tasks SET text_send_results = ?, send_receipt = ?, reply_text = ?, updated_at = ? WHERE message_id = ?`)
    .run(JSON.stringify([{clientId,status:result,purpose,at:Date.now()}]),
      `text:${result}`,text,Date.now(),messageId);
  return result; // 返回实际结果：sent/failed/unknown
}

/* ===== 提醒和待办（修复1/2/3） ===== */

/**
 * 修复1：时间解析（UTC 服务器正确）
 * - 相对时间：Date.now() + delta（不经过北京时间转换）
 * - 绝对时间：Date.UTC(...) - 8h
 * - 校验溢出，过去时间拒绝
 * - needClarify 时不落库，由调用方先澄清
 */
function parseReminderTime(input) {
  const now = Date.now();

  // 相对时间：X分钟后 / X小时后 → 直接 Date.now() + delta
  let m = input.match(/^(\d+)\s*分钟后$/);
  if (m) {
    const mins = parseInt(m[1]);
    if (mins <= 0 || mins > 10080) return null; // 超过7天拒绝
    return { timestamp: now + mins * 60000, needClarify: false };
  }
  m = input.match(/^(\d+)\s*小时后$/);
  if (m) {
    const hours = parseInt(m[1]);
    if (hours <= 0 || hours > 168) return null;
    return { timestamp: now + hours * 3600000, needClarify: false };
  }

  // 明天/今天 + 时间（北京时间）
  m = input.match(/^(明天|今天)\s*(上午|下午|晚上)?\s*(\d{1,2})\s*点(?:\s*(\d{1,2})\s*分?)?$/);
  if (m) {
    const isTomorrow = m[1] === '明天';
    let hour = parseInt(m[3]);
    const minute = m[4] ? parseInt(m[4]) : 0;
    if (hour > 23 || minute > 59) return null; // 溢出校验
    const period = m[2];
    if (period === '上午' && hour > 12) return null;
    if ((period === '下午' || period === '晚上') && hour === 0) return null;
    const ambiguous = (!period && hour >= 1 && hour <= 12) || (period && hour === 12);
    if ((period === '下午' || period === '晚上') && hour < 12) hour += 12;
    if (period === '上午' && hour === 12) hour = 0;

    // 修复1：needClarify 时返回标记，不自动改明天，由调用方澄清
    const needClarify = Boolean(ambiguous);

    // 计算北京时间的目标日期
    const beijingNow = new Date(now + 8 * 3600000);
    const year = beijingNow.getUTCFullYear();
    const month = beijingNow.getUTCMonth();
    let day = beijingNow.getUTCDate();
    if (isTomorrow) day += 1;

    // Date.UTC(...) - 8h 得到 UTC 时间戳
    const timestamp = Date.UTC(year, month, day, hour, minute, 0) - 8 * 3600000;

    // 过去时间拒绝（不自动改明天）
    if (timestamp <= now) {
      return { timestamp, needClarify: true, isPast: true };
    }
    return { timestamp, needClarify };
  }

  // 绝对时间：YYYY-MM-DD HH:mm（按北京时间）
  m = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
  if (m) {
    const y = parseInt(m[1]), mo = parseInt(m[2]), d = parseInt(m[3]);
    const h = parseInt(m[4]), mi = parseInt(m[5]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    // ⑦修复：Date.UTC 后反向校验，防止 2月30日 溢出成 3月
    const check = new Date(Date.UTC(y, mo - 1, d, h, mi, 0));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      return null; // 日期不存在（如2月30日）
    }
    const timestamp = check.getTime() - 8 * 3600000;
    if (timestamp <= now) return { timestamp, needClarify: false, isPast: true };
    return { timestamp, needClarify: false };
  }

  return null;
}

function createReminder(accountId, senderId, text, remindAt, contextToken, isTest = false) {
  const now = Date.now();
  const r = db.prepare(
    `INSERT INTO reminders(account_id, sender_id, text, remind_at, status, context_token, created_at, is_test)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).run(accountId, senderId, text, remindAt, contextToken, now, isTest ? 1 : 0);
  // 持久化最新 context_token
  saveUserContext(accountId, senderId, contextToken);
  return r.lastInsertRowid;
}

function createTodo(accountId, senderId, text) {
  const now = Date.now();
  const r = db.prepare(
    `INSERT INTO todos(account_id, sender_id, text, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`
  ).run(accountId, senderId, text, now);
  return r.lastInsertRowid;
}

function listReminders(accountId, senderId) {
  return db.prepare(
    `SELECT id, text, remind_at, status, is_test FROM reminders
     WHERE account_id = ? AND sender_id = ? AND status IN ('pending', 'waiting_context', 'unknown')
     ORDER BY remind_at ASC LIMIT 10`
  ).all(accountId, senderId);
}

function listTodos(accountId, senderId, includeDone = false) {
  const statusFilter = includeDone ? `status IN ('pending', 'done')` : `status = 'pending'`;
  return db.prepare(
    `SELECT id, text, created_at, status FROM todos
     WHERE account_id = ? AND sender_id = ? AND ${statusFilter}
     ORDER BY created_at DESC LIMIT 10`
  ).all(accountId, senderId);
}

function completeTodo(accountId, senderId, todoId) {
  const r = db.prepare(
    `UPDATE todos SET status = 'done', completed_at = ?
     WHERE account_id = ? AND sender_id = ? AND id = ? AND status = 'pending'`
  ).run(Date.now(), accountId, senderId, todoId);
  return r.changes > 0;
}

/** 修复10：待办取消命令 */
function cancelTodo(accountId, senderId, todoId) {
  const r = db.prepare(
    `UPDATE todos SET status = 'cancelled'
     WHERE account_id = ? AND sender_id = ? AND id = ? AND status = 'pending'`
  ).run(accountId, senderId, todoId);
  return r.changes > 0;
}

function cancelReminder(accountId, senderId, reminderId) {
  const r = db.prepare(
    `UPDATE reminders SET status = 'cancelled'
     WHERE account_id = ? AND sender_id = ? AND id = ? AND status IN ('pending', 'waiting_context', 'unknown')`
  ).run(accountId, senderId, reminderId);
  return r.changes > 0;
}

/** 持久化用户最新 context_token */
function saveUserContext(accountId, senderId, contextToken) {
  if (!contextToken) return;
  db.prepare(
    `INSERT INTO user_context(account_id, sender_id, context_token, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, sender_id) DO UPDATE SET context_token = ?, updated_at = ?`
  ).run(accountId, senderId, contextToken, Date.now(), contextToken, Date.now());
}

function getUserContext(accountId, senderId) {
  const row = db.prepare(
    `SELECT context_token FROM user_context WHERE account_id = ? AND sender_id = ?`
  ).get(accountId, senderId);
  return row?.context_token ?? null;
}

/**
 * 修复2：后台调度获取到期提醒（按 account 过滤，防重入）
 */
let reminderSchedulerRunning = false;
function getDueReminders(accountId) {
  const now = Date.now();
  return db.prepare(
    `SELECT * FROM reminders
     WHERE account_id = ? AND status = 'pending'
     AND remind_at <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     ORDER BY remind_at ASC LIMIT 5`
  ).all(accountId, now, now);
}

/**
 * 修复3：发送状态机
 * - sent: 成功
 * - failed: 明确拒绝，有 next_attempt_at 退避，重试耗尽 → waiting_context
 * - unknown: 独立状态，下次明确告知可能送达，不再自动发送
 */
function markReminderSent(reminderId) {
  db.prepare(`UPDATE reminders SET status = 'sent', sent_at = ? WHERE id = ?`)
    .run(Date.now(), reminderId);
}

function markReminderFailed(reminderId, isNetworkError) {
  const r = db.prepare(`SELECT retry_count FROM reminders WHERE id = ?`).get(reminderId);
  if (!r) return;
  if (isNetworkError) {
    // unknown 独立状态，不再自动发送
    db.prepare(`UPDATE reminders SET status = 'unknown' WHERE id = ?`).run(reminderId);
  } else {
    const newCount = (r.retry_count ?? 0) + 1;
    if (newCount >= 3) {
      // ①修复：重试耗尽 → waiting_context（从 sending 恢复）
      db.prepare(`UPDATE reminders SET status = 'waiting_context', retry_count = ? WHERE id = ?`)
        .run(newCount, reminderId);
    } else {
      // ①修复：明确失败恢复为 pending（带退避），不留在 sending
      const backoff = [60000, 300000, 900000][newCount - 1] ?? 900000;
      db.prepare(
        `UPDATE reminders SET status = 'pending', retry_count = ?, next_attempt_at = ? WHERE id = ?`
      ).run(newCount, Date.now() + backoff, reminderId);
    }
  }
}

function getOverdueReminders(accountId, senderId) {
  const now = Date.now();
  return db.prepare(
    `SELECT * FROM reminders
     WHERE account_id = ? AND sender_id = ?
     AND status IN ('pending', 'waiting_context')
     AND remind_at <= ?
     AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     ORDER BY remind_at ASC`
  ).all(accountId, senderId, now, now);
}

/**
 * 获取需要发送一次状态说明的 unknown 提醒
 * （单独跟踪，避免重复发送）
 */
function getUnknownRemindersNeedingNotice(accountId, senderId) {
  return db.prepare(
    `SELECT * FROM reminders
     WHERE account_id = ? AND sender_id = ?
     AND status = 'unknown' AND unknown_noticed IS NULL`
  ).all(accountId, senderId);
}

/** 启动时恢复：sending 中间态 → unknown（不盲重发） */
function recoverRemindersOnStartup() {
  const r = db.prepare(
    `UPDATE reminders SET status = 'unknown' WHERE status = 'sending'`
  ).run();
  if (r.changes > 0) log("INFO", `提醒恢复：${r.changes} 个 sending → unknown`);
}

/* ===== 个人偏好（修复4） ===== */

const VALID_BREVITY = ['brief', 'normal', 'detailed'];
const VALID_FORMATS = ['text', 'markdown', 'list'];

function getUserPrefs(accountId, senderId) {
  const row = db.prepare(
    `SELECT * FROM user_prefs WHERE account_id = ? AND sender_id = ?`
  ).get(accountId, senderId);
  if (row) return row;
  return { account_id: accountId, sender_id: senderId, brevity: 'normal', output_format: null, index_retention: 1 };
}

function setUserPref(accountId, senderId, key, value) {
  const now = Date.now();
  if (key === 'brevity') {
    if (!VALID_BREVITY.includes(value)) return false;
  } else if (key === 'output_format') {
    // 修复4：text 也是有效值，有实际提示效果
    if (value !== null && !VALID_FORMATS.includes(value)) return false;
  } else if (key === 'index_retention') {
    value = value ? 1 : 0;
  } else {
    return false;
  }
  db.prepare(
    `INSERT INTO user_prefs(account_id, sender_id, ${key}, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, sender_id) DO UPDATE SET ${key} = ?, updated_at = ?`
  ).run(accountId, senderId, value, now, value, now);
  return true;
}

function prefsToPromptFields(prefs) {
  const parts = [];
  if (prefs.brevity === 'brief') parts.push('回复风格：简短，直接给结论');
  else if (prefs.brevity === 'detailed') parts.push('回复风格：详细，多给背景和步骤');
  // 修复4：text 也有实际效果
  if (prefs.output_format === 'text') parts.push('输出格式：纯文本，不要用 Markdown 符号');
  else if (prefs.output_format === 'markdown') parts.push('输出格式：Markdown');
  else if (prefs.output_format === 'list') parts.push('输出格式：用列表分点');
  return parts.length ? `\n[用户偏好]\n${parts.join('\n')}` : '';
}

function shouldIndexFile(accountId, senderId) {
  const prefs = getUserPrefs(accountId, senderId);
  return prefs.index_retention === 1;
}

/* ===== 长任务进度通知（修复9） ===== */

class ProgressNotifier {
  constructor(account, to, contextToken, messageId) {
    this.account = account;
    this.to = to;
    this.contextToken = contextToken;
    this.messageId = messageId;
    this.timers = [];
    this.stopped = false;
    this.stageCount = 0;
    this.lastSentAt = 0;
  }
  start(firstDelayMs = 10000) {
    // 修复9：去掉"马上就好"无依据承诺，改用中性表述
    this.timers.push(setTimeout(() => this.notify('已收到，正在处理中，请稍候。'), firstDelayMs));
    this.timers.push(setTimeout(() => this.notify('仍在处理中，感谢耐心等待。'), 90000));
    this.timers.push(setTimeout(() => this.notify('处理时间较长，仍在继续，请稍等。'), 240000));
  }
  async notify(text) {
    if (this.stopped) return;
    const row = getTask(this.messageId);
    if (!row || ['replied','sent','failed','unknown','timeout'].includes(row.status)) return;
    // 修复9：节流 - 距上次不足30秒不发送
    const now = Date.now();
    if (now - this.lastSentAt < 30000 && this.stageCount > 0) return;
    this.stageCount++;
    this.lastSentAt = now;
    const clientId = `${this.messageId}:progress:${this.stageCount}`;
    try {
      // 修复9：检查真实发送结果
      const res = await sendOnce(this.account, this.to, text, this.contextToken, clientId, this.messageId);
      if (res === 'sent') {
        this.lastSentAt = now;
        log("INFO", `进度通知已发送 (${this.stageCount})`);
      } else {
        log("WARN", `进度通知发送结果: ${res}`);
      }
    } catch (e) {
      log("WARN", `进度通知异常: ${e.message}`);
    }
  }
  stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}

/* ===== 修复8：重试最近失败任务 ===== */

const retryInProgress = new Set(); // 防同一原任务并发重试

async function retryFailedTask(account, from, contextToken, newMessageId, originalTaskId) {
  // 防并发
  if (retryInProgress.has(originalTaskId)) {
    return { ok: false, reason: '该任务正在重试中，请稍候' };
  }
  const orig = getTask(originalTaskId);
  if (!orig) return { ok: false, reason: '没找到原任务' };
  // 归属检查
  if (orig.from_user_id !== from || orig.account_id !== account.accountId || orig.command_kind) return { ok: false, reason: '此任务无法安全重试，请重新描述需求或重传附件' };
  // 排除 unknown（避免意外重复）
  if (orig.status === 'unknown') {
    return { ok: false, reason: '原任务状态不明确，为避免重复发送，请重新描述需求' };
  }
  if (!['failed', 'timeout'].includes(orig.status)) {
    return { ok: false, reason: '只能重试失败或超时的任务' };
  }

  let mediaPaths = [], info = [];
  try {
    mediaPaths = orig.media_path ? JSON.parse(orig.media_path) : [];
    info = orig.media_info ? JSON.parse(orig.media_info) : [];
    if (!Array.isArray(mediaPaths) || !Array.isArray(info)) throw new Error('invalid media');
    if (orig.media_status === 'failed' || orig.media_status === 'pending' ||
        ((orig.media_type ?? 0) > 0 && (!mediaPaths.length || orig.media_status !== 'downloaded'))) {
      return {ok:false,reason:'原附件未下载完整，请重新发送附件。'};
    }
    if (mediaPaths.length && (info.length !== mediaPaths.length ||
        mediaPaths.some(p => !verifyFilePath(p,account.accountId,from,originalTaskId)))) {
      return {ok:false,reason:'原附件已不存在或无法验证，请重新发送附件。'};
    }
  } catch {return {ok:false,reason:'原附件无法验证，请重新发送附件。'};}
  retryInProgress.add(originalTaskId);
  let ready = false;
  try {
    const now = Date.now();
    const newPaths = [];
    if (mediaPaths.length) {
      const dir=path.join(MEDIA_DIR,newMessageId);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      for (let i=0;i<mediaPaths.length;i++) {
        const safe=verifyFilePath(mediaPaths[i],account.accountId,from,originalTaskId);
        if (!safe || fs.statSync(safe).size > MEDIA_MAX_BYTES) throw new Error('attachment unavailable');
        const dest=path.join(dir,`${i+1}_${path.basename(safe)}`);
        fs.copyFileSync(safe,dest); fs.chmodSync(dest,0o600); newPaths.push(dest);
      }
    }
    // 创建新任务（新 ID，新结束标记），不改写原任务
    db.prepare(
      `INSERT INTO tasks(message_id, status, from_user_id, text, context_token, created_at, updated_at, media_type, media_path, media_info, media_status, account_id)
       VALUES (?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newMessageId, from, orig.text, contextToken, now, now,
      orig.media_type ?? 0, newPaths.length ? JSON.stringify(newPaths) : null, orig.media_info ?? null,
      newPaths.length ? 'downloaded' : null, account.accountId
    );

    log("INFO", `重试任务创建: ${originalTaskId} -> ${newMessageId}`);
    ready = true;
    return { ok: true, newId: newMessageId };
  } catch {
    return {ok:false,reason:'重试准备失败，请重新描述需求或重传附件。'};
  } finally {
    if (!ready) retryInProgress.delete(originalTaskId);
  }
}

function getLastFailedTask(accountId, senderId) {
  return db.prepare(
    `SELECT message_id, status, substr(text, 1, 50) as preview, updated_at
     FROM tasks WHERE from_user_id = ? AND account_id = ? AND command_kind IS NULL
     AND status IN ('failed', 'timeout')
     ORDER BY updated_at DESC LIMIT 1`
  ).get(senderId, accountId);
}
function setStatus(id, status, extra = {}) {
  const keys = Object.keys(extra);
  const setClause = [
    "status =?",
    "updated_at =?",
    ...keys.map((k) => `${k} =?`),
  ].join(", ");
  db.prepare(`UPDATE tasks SET ${setClause} WHERE message_id =?`).run(
    status,
    Date.now(),
    ...keys.map((k) => extra[k]),
    id,
  );
  log("INFO", `任务 ${id} 状态 → ${status}`);
}

// R4 修复：条件状态更新——仅当任务未进入终态时才更新，防止晚到发送覆盖 timeout
// 终态：timeout / failed / sent / unknown（一旦进入，不再被覆盖）
const FINAL_STATES = new Set(["timeout", "failed", "sent", "unknown"]);
function setStatusIfNotFinal(id, status, extra = {}) {
  const cur = db.prepare("SELECT status FROM tasks WHERE message_id = ?").get(id);
  if (cur && FINAL_STATES.has(cur.status)) {
    log("WARN", `任务 ${id} 已为终态 ${cur.status}，拒绝覆盖为 ${status}`);
    return false;
  }
  setStatus(id, status, extra);
  return true;
}
function setFailed(id, error) {
  setStatusIfNotFinal(id, "failed", { error: redact(String(error)).slice(0, 500) });
  log("ERROR", `任务 ${id} 失败: ${redact(error)}`);
}

// ---------------------------------------------------------------------------
// 附件媒体处理
// ---------------------------------------------------------------------------
/**
 * 文件名消毒：剥离路径分隔符，长度上限 100，不拼 shell 命令。
 */
function sanitizeFilename(name) {
  let n = String(name ?? "file").replace(/[/\\]/g, "_").replace(/\0/g, "");
  n = n.replace(/^\.+/, "").trim() || "file";
  if (n.length > 100) {
    const ext = path.extname(n);
    n = n.slice(0, 100 - ext.length) + ext;
  }
  return n;
}

/**
 * 从 item_list 中提取媒体项（图片/语音/文件/视频）。
 * 返回 [{type, item, fileName}]
 */
function extractMediaItems(itemList) {
  const items = [];
  if (!itemList?.length) return items;
  for (const item of itemList) {
    const t = item.type;
    if (t === MessageItemType.IMAGE) {
      items.push({ type: 2, item, fileName: "image.jpg" });
    } else if (t === MessageItemType.VOICE) {
      // 提取微信服务端转写（若有）
      const wechatText = item.voice_item?.text ?? null;
      items.push({ type: 3, item, fileName: "voice.wav", wechatText });
    } else if (t === MessageItemType.FILE) {
      const fn = item.file_item?.file_name ?? "file.bin";
      items.push({ type: 4, item, fileName: fn });
    } else if (t === MessageItemType.VIDEO) {
      items.push({ type: 5, item, fileName: "video.mp4" });
    }
  }
  return items;
}

/**
 * 下载媒体到任务隔离目录。
 * 使用 SDK 的 downloadMediaFromItem，自定义 saveMedia 保存到任务目录。
 * 返回 [{type, path, size, fileName}] 或抛出异常。
 */
async function downloadMedia(taskId, mediaItems, account) {
  const taskDir = path.join(MEDIA_DIR, taskId);
  fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const results = [];
  let idx = 0;
  for (const { type, item, fileName, wechatText } of mediaItems) {
    idx++;
    const safeName = sanitizeFilename(fileName);
    const destName = `${String(idx).padStart(2, "0")}_${safeName}`;
    const destPath = path.join(taskDir, destName);
    // saveMedia 回调：保存到任务目录，大小上限 20MB
    const saveMedia = async (buf, mime, _kind, _maxBytes, _origName) => {
      if (buf.length > MEDIA_MAX_BYTES) {
        throw new Error(`文件过大: ${buf.length} > ${MEDIA_MAX_BYTES}`);
      }
      fs.writeFileSync(destPath, buf, { mode: 0o600 });
      return { path: destPath };
    };
    const deps = {
      cdnBaseUrl: account.cdnBaseUrl,
      saveMedia,
      log: (m) => log("INFO", `[媒体] ${m}`),
      errLog: (m) => log("ERROR", `[媒体] ${m}`),
      label: `任务${taskId}`,
    };
    // 120 秒超时
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("媒体下载超时 120 秒")), MEDIA_DOWNLOAD_TIMEOUT_MS)
    );
    const result = await Promise.race([
      sdkMediaDownload.downloadMediaFromItem(item, deps),
      timeoutPromise,
    ]);
    // 检查是否实际下载成功
    const savedPath =
      result.decryptedPicPath ?? result.decryptedVoicePath ??
      result.decryptedFilePath ?? result.decryptedVideoPath ?? null;
    if (!savedPath || !fs.existsSync(savedPath)) {
      throw new Error(`${MEDIA_TYPE_LABEL[type]} 下载失败：SDK 未返回有效路径`);
    }
    const stat = fs.statSync(savedPath);
    results.push({ type, path: savedPath, size: stat.size, fileName: destName, wechatText: wechatText ?? null });
    log("INFO", `任务 ${taskId} 媒体下载完成: ${destName} (${stat.size}字节)`);
  }
  return results;
}

/**
 * 视频抽帧：ffmpeg 提取第 5 秒/中段/倒数 5 秒三帧为 PNG。
 * 返回帧文件路径数组。
 */
async function extractVideoFrames(videoPath, taskDir, taskSignal) {
  // 获取视频时长
  const { stdout: durOut } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", videoPath,
  ], { timeout: 15000, signal: taskSignal });
  const duration = parseFloat(durOut.trim()) || 0;
  const overLimit = duration > 120;
  const effDuration = overLimit ? 120 : duration;
  const times = [5, effDuration / 2, Math.max(effDuration - 5, 6)].map((t) =>
    Math.max(0, Math.min(t, effDuration - 1)).toFixed(1)
  );
  const frames = [];
  for (let i = 0; i < 3; i++) {
    const framePath = path.join(taskDir, `frame_${i + 1}.png`);
    await execFileAsync("ffmpeg", [
      "-y", "-ss", times[i], "-i", videoPath,
      "-vframes", "1", "-q:v", "2", framePath,
    ], { timeout: 30000, signal: taskSignal });
    frames.push({ path: framePath, time: times[i] });
  }
  return { frames, duration, overLimit };
}

/**
 * SILK 转 WAV：微信语音为 SILK_V3 格式，faster-whisper 无法直接读取。
 * 使用 silk-wasm 解码为 PCM，再封装为 WAV。
 * 返回 WAV 文件路径（与原文件同目录，.wav 后缀）。
 */
async function decodeSilkToWav(silkPath) {
  const silkData = fs.readFileSync(silkPath);
  // silk-wasm 的 isSilk 检查
  if (!silkWasm.isSilk(silkData)) {
    return null; // 非 SILK 格式，返回 null 由调用方处理
  }
  const result = await silkWasm.decode(silkData, 24000);
  const pcmData = Buffer.from(result.data);
  const sampleRate = 24000;
  // 构造 WAV 文件头（16-bit PCM，单声道）
  const buffer = Buffer.alloc(44 + pcmData.length);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + pcmData.length, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(pcmData.length, 40);
  pcmData.copy(buffer, 44);
  const wavPath = silkPath.replace(/\.[^.]+$/, "_decoded.wav");
  fs.writeFileSync(wavPath, buffer, { mode: 0o600 });
  log("INFO", `SILK 解码完成: ${silkPath} -> ${wavPath} (${result.duration}ms)`);
  return wavPath;
}

/**
 * 语音转写：优先 VoiceItem.text，无则 faster-whisper。
 * 返回 {source: "wechat"|"local", text} 或 null（不可用）。
 */
async function transcribeVoice(audioPath, wechatText, taskSignal) {
  // 优先微信服务端转写（字符串）
  if (typeof wechatText === "string" && wechatText.trim()) {
    return { source: "wechat", text: wechatText.trim() };
  }
  // 兼容旧调用：voiceItem 对象
  if (wechatText?.text?.trim()) {
    return { source: "wechat", text: wechatText.text.trim() };
  }
  // 回退 faster-whisper（本地模型）
  try {
    // 微信语音为 SILK 格式，需先解码为 WAV
    let whisperInput = audioPath;
    const wavPath = await decodeSilkToWav(audioPath);
    if (wavPath) {
      whisperInput = wavPath;
    }
    const { stdout } = await execFileAsync("faster-whisper", [whisperInput, "--language", "zh", "--output_format", "txt"], {
      timeout: 120000, // 转写可能较慢，120 秒超时
      signal: taskSignal, // R2: 任务超时可取消转写子进程
    });
    // faster-whisper 输出到同名 .txt 文件
    const txtPath = whisperInput.replace(/\.[^.]+$/, ".txt");
    let text = null;
    if (fs.existsSync(txtPath)) {
      text = fs.readFileSync(txtPath, "utf-8").trim() || null;
    } else {
      text = stdout.trim() || null;
    }
    return text ? { source: "local", text } : null;
  } catch (e) {
    log("WARN", `faster-whisper 转写失败: ${e.message}`);
    return null;
  }
}

/**
 * 构造给 Muse 的附件提示词。
 */
function buildMediaPrompt(mediaFiles, userText, taskId, videoFrames = null, transcription = null, videoOverLimit = false, failedMediaNames = []) {
  const lines = ["[微信附件任务]"];
  
  // 语音且有服务端转写：专用规则，转写即用户输入，不列附件、不要求读文件
  const isVoiceWithServerText = transcription?.source === "wechat" && mediaFiles.length === 1 && mediaFiles[0].type === 3;
  
  if (!isVoiceWithServerText) {
    for (const mf of mediaFiles) {
      const label = MEDIA_TYPE_LABEL[mf.type] ?? "附件";
      const sizeKB = (mf.size / 1024).toFixed(1);
      lines.push(`附件：${mf.path}（${label}，${sizeKB}KB）`);
    }
  }
  if (videoFrames) {
    lines.push("视频帧（抽样）：");
    for (const f of videoFrames) {
      lines.push(`  第 ${f.time} 秒：${f.path}`);
    }
    lines.push("本分析基于以上 3 帧画面的视觉内容及音频转写，未观看完整视频连续画面。");
    if (videoOverLimit) {
      lines.push("注意：视频超过 120 秒，本次仅分析前 120 秒的内容。");
    }
  }
  if (transcription) {
    // 区分微信服务端转写（较准）和本地模型识别（需标注不确定性）
    const isWechatServer = transcription.source === "wechat";
    const text = transcription.text ?? transcription;
    if (isWechatServer) {
      // 服务端转写：作为用户输入，不触发本地识别
      lines.push(`用户语音转写（微信服务端提供，请直接作为用户说的话处理）：${text}`);
      lines.push("说明：以上是微信服务端的语音转写结果，可直接使用。不要重复识别音频文件，不要声称自己运行了识别模型或下载了模型。原音频已保存备查，仅在用户明确要求分析原音时才需读取。");
    } else {
      lines.push(`语音识别结果（本地模型，未经人工核实，仅供参考）：${text}`);
      lines.push("注意：以上为机器识别结果，可能有误。请称其为\"识别结果\"，不要称为\"音频原话\"；不要据此断言用户说错；对不确定的词、数字、人名请明确标注不确定，必要时请用户确认。不要编造模型调用、下载或复核过程。");
    }
  }
  if (Array.isArray(failedMediaNames) && failedMediaNames.length > 0) {
    lines.push(`注意：以下附件未能同步到你的运行环境，切勿猜测其内容，如有需要请提示用户重发：${failedMediaNames.join("、")}`);
  }
  if (!isVoiceWithServerText && (mediaFiles.length > 0 || (Array.isArray(videoFrames) && videoFrames.length > 0))) {
    lines.push("请使用你的文件读取工具直接读取上述文件，不要猜测内容。");
  }
  if (userText?.trim()) {
    lines.push(`用户文字：${userText.trim()}`);
  }
  lines.push("要求：基于文件实际内容回答。");
  const remoteTaskDir =
    typeof getRemoteTaskDir === "function"
      ? getRemoteTaskDir(taskId)
      : path.join(MEDIA_DIR, String(taskId));
  lines.push("若你修改了附件或生成了新文件（包括在原文件上修改后保存），必须保存到目录：" + remoteTaskDir + "（不要存到其他目录，否则文件无法送达微信），并在回复末尾、任务标记之前，单独一行写：生成文件：<文件的绝对路径>。");
  lines.push(`直接说明结果，不加机械引用头，不显示内部文件路径；末尾单独一行写：任务${taskId}回复完毕。`);
  return lines.join("\n");
}

/**
 * 验证路径在任务目录内（防路径遍历）。
 */
function isPathInTaskDir(filePath, taskId) {
  const taskDir = path.join(MEDIA_DIR, String(taskId));
  const resolved = path.resolve(filePath);
  const resolvedDir = path.resolve(taskDir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

function getRemoteHomeDir() {
  return path.posix.resolve(String(config?.remote_home_dir || "/home/hatch"));
}

function getRemoteTaskDir(taskId) {
  if (typeof MEDIA_REL_FROM_HOME !== "string" || !MEDIA_REL_FROM_HOME) {
    return path.join(MEDIA_DIR, String(taskId));
  }
  return path.posix.join(getRemoteHomeDir(), MEDIA_REL_FROM_HOME, String(taskId));
}

function getRemoteRelPathFromLocal(localPath) {
  const homeDir =
    typeof LOCAL_HOME_DIR === "string"
      ? LOCAL_HOME_DIR
      : path.resolve(
          typeof os?.homedir === "function" ? os.homedir() : (process.env.HOME || ""),
        );
  if (!homeDir || homeDir === "/") return null;
  const resolvedLocal = path.resolve(localPath);
  const relPath = path.relative(homeDir, resolvedLocal).replace(/\\/g, "/");
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath === ".." ||
    relPath.startsWith("../") ||
    relPath.split("/").includes("..")
  ) {
    return null;
  }
  return relPath;
}

function mapRemotePathToLocalTaskPath(filePath, taskId) {
  if (!filePath || typeof filePath !== "string") return null;
  if (isPathInTaskDir(filePath, taskId)) {
    return path.resolve(filePath);
  }
  const remoteDir = getRemoteTaskDir(taskId);
  const resolvedRemote = path.posix.resolve(filePath);
  if (resolvedRemote === remoteDir || !resolvedRemote.startsWith(remoteDir + "/")) {
    return null;
  }
  const rel = path.posix.relative(remoteDir, resolvedRemote);
  if (!rel || rel === ".." || rel.startsWith("../") || rel.split("/").includes("..")) {
    return null;
  }
  const mappedLocal = path.resolve(path.join(MEDIA_DIR, String(taskId), ...rel.split("/")));
  return isPathInTaskDir(mappedLocal, taskId) ? mappedLocal : null;
}

function mapLocalTaskPathToRemote(localPath, taskId) {
  if (!isPathInTaskDir(localPath, taskId)) return null;
  const localTaskDir = path.resolve(path.join(MEDIA_DIR, String(taskId)));
  const resolvedLocal = path.resolve(localPath);
  const rel = path.relative(localTaskDir, resolvedLocal).replace(/\\/g, "/");
  if (!rel || rel === ".." || rel.startsWith("../") || rel.split("/").includes("..")) {
    return null;
  }
  return path.posix.join(getRemoteTaskDir(taskId), rel);
}

function extractMentionedTaskPaths(replyText, taskId) {
  const prefixes = [getRemoteTaskDir(taskId), path.join(MEDIA_DIR, String(taskId))];
  const rawMatches = [];
  for (const prefix of prefixes) {
    if (!prefix) continue;
    let idx = 0;
    while ((idx = replyText.indexOf(prefix, idx)) !== -1) {
      let end = idx + prefix.length;
      while (end < replyText.length && !/[\s"'<>\n]/.test(replyText[end])) end++;
      const token = replyText.slice(idx, end);
      if (mapRemotePathToLocalTaskPath(token, taskId) && !rawMatches.includes(token)) {
        rawMatches.push(token);
      }
      idx = end;
    }
  }
  return rawMatches;
}

/**
 * 从 Muse 回复中提取文件路径（若 Muse 生成/修改了文件）。
 * 兼容本地任务目录与远端 Muse VM 任务目录，统一映射并校验到本地存在的文件路径。
 */
function extractReturnedFilePath(replyText, taskId) {
  const matches = [];
  const seen = new Set();
  for (const token of extractMentionedTaskPaths(replyText, taskId)) {
    const localPath = mapRemotePathToLocalTaskPath(token, taskId);
    if (localPath && fs.existsSync(localPath) && isPathInTaskDir(localPath, taskId) && !seen.has(localPath)) {
      seen.add(localPath);
      matches.push(localPath);
    }
  }
  return matches;
}

/**
 * 上传并发送文件到微信。
 */
/**
 * Excel 公式重算：用 LibreOffice headless 打开并保存，填充公式计算结果缓存。
 * 保留公式本身，仅补充缓存值，避免预览工具显示空白。
 * 返回 { path, recalculated }：recalculated 为 false 表示重算失败（返回原路径）。
 * 失败时不抛错，由调用方决定是否通知用户。
 */
async function recalcExcel(filePath, taskSignal) {
  const ext = path.extname(filePath).toLowerCase();
  // 仅处理 .xlsx（输入输出同名，逻辑成立）；.xls 不在此处理，避免死分支
  // 非 Excel 文件：无需重算，标记为成功（无操作）
  if (ext !== ".xlsx") {
    return { path: filePath, recalculated: true, skipped: true };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "excel-recalc-"));
  try {
    const base = path.basename(filePath);
    // LibreOffice 输出到临时目录，避免覆盖输入文件导致写入失败
    // R1: 传递 taskSignal，任务超时可取消重算子进程
    await execFileAsync("libreoffice", [
      "--headless",
      "--convert-to", "xlsx:Calc MS Excel 2007 XML",
      filePath,
      "--outdir", tmpDir,
    ], { timeout: 90000, signal: taskSignal });
    const outPath = path.join(tmpDir, base);
    if (fs.existsSync(outPath)) {
      // 先写临时名再原子 rename，避免拷贝中途失败损坏原文件
      const tmpName = filePath + ".recalc";
      fs.copyFileSync(outPath, tmpName);
      fs.renameSync(tmpName, filePath);
      log("INFO", `Excel 公式重算完成: ${base}`);
      return { path: filePath, recalculated: true };
    }
    log("WARN", `Excel 重算输出不存在，保留原文件: ${base}`);
    return { path: filePath, recalculated: false, reason: "无重算输出" };
  } catch (e) {
    const reason = redact(e.message).slice(0, 200);
    log("WARN", `Excel 公式重算失败，保留原文件: ${reason}`);
    return { path: filePath, recalculated: false, reason };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function sendMediaReply(account, to, contextToken, taskId, filePath, mediaType, caption, taskSignal, indexTaskId = taskId) {
  const opts = {
    baseUrl: account.baseUrl,
    token: account.token,
    timeoutMs: 15000,
    contextToken,
  };
  // R1: 进入时检查，中止则抛错由调用方记为 failed（不盲重试）
  if (taskSignal?.aborted) {
    throw new Error("任务已总超时，取消文件发送");
  }
  // Excel 文件：先重算公式填充缓存，再上传（保留公式，仅补充缓存值）
  // 重算失败时仍发送原文件，但必须明确告知用户"公式结果未验证"
  const recalc = await recalcExcel(filePath, taskSignal);
  const sendPath = recalc.path;
  let uploaded;
  const label = `任务${taskId}回传`;
  // CDN 上传地址必须用 cdnBaseUrl（novac2c.cdn.weixin.qq.com），不能用 API 的 baseUrl（ilinkai.weixin.qq.com）
  const cdnBaseUrl = account.cdnBaseUrl;
  if (mediaType === 2) {
    uploaded = await sdkMediaUpload.uploadFileToWeixin({
      filePath: sendPath, toUserId: to, opts, cdnBaseUrl, label,
    });
    // R1: 上传结束后、发送前再次检查；已超时则禁止新发送，按实际记账
    if (taskSignal?.aborted) {
      throw new Error("任务已总超时，上传完成但禁止发送");
    }
    await sdkMediaSend.sendImageMessageWeixin({ to, text: caption, uploaded, opts });
  } else if (mediaType === 5) {
    uploaded = await sdkMediaUpload.uploadVideoToWeixin({
      filePath: sendPath, toUserId: to, opts, cdnBaseUrl, label,
    });
    if (taskSignal?.aborted) {
      throw new Error("任务已总超时，上传完成但禁止发送");
    }
    await sdkMediaSend.sendVideoMessageWeixin({ to, text: caption, uploaded, opts });
  } else {
    const fileName = sanitizeFilename(path.basename(sendPath));
    uploaded = await sdkMediaUpload.uploadFileAttachmentToWeixin({
      filePath: sendPath, toUserId: to, opts, cdnBaseUrl, label,
    });
    if (taskSignal?.aborted) {
      throw new Error("任务已总超时，上传完成但禁止发送");
    }
    await sdkMediaSend.sendFileMessageWeixin({ to, text: caption, fileName, uploaded, opts });
  }
  log("INFO", `任务 ${taskId} 文件已发送: ${path.basename(sendPath)}`);
  // 资料找回：索引发出的文件（含 original_task_id，尊重索引开关）
  // 修复6：重发成功不重复索引（检查是否已存在）
  try {
    const taskRow = getTask(indexTaskId);
    if (taskRow && shouldIndexFile(account.accountId ?? 'default', to)) {
      const existing = db.prepare(
        `SELECT id FROM file_index WHERE account_id = ? AND sender_id = ?
         AND file_path = ? AND original_task_id = ?`
      ).get(account.accountId ?? 'default', to, sendPath, indexTaskId);
      if (!existing) {
        indexFile(account.accountId ?? 'default', to, path.basename(sendPath), sendPath, 'outbound', indexTaskId);
      }
    }
  } catch (e) {
    log("WARN", `发出文件索引失败: ${e.message}`);
  }
  // 重算失败：明确告知用户，不能宣称重算成功
  if (!recalc.recalculated && !recalc.skipped) {
    const fileBase = path.basename(sendPath);
    const notice = `文件「${fileBase}」已修改并发出，但自动重算失败（${recalc.reason || "未知原因"}），公式结果未验证。请在 Excel 中手动重算确认。`;
    log("WARN", `任务 ${taskId} 重算失败已通知用户: ${fileBase} - ${recalc.reason}`);
    try {
      // client_id 加入文件名，避免多文件任务的去重冲突（D2）
      await sendNotice(
        account,
        { ...getTask(taskId), client_id: `wechat-muse:${taskId}:recalc-${fileBase}` },
        notice,
      );
    } catch (ne) {
      log("WARN", `任务 ${taskId} 重算失败通知发送失败: ${ne.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 单实例
// ---------------------------------------------------------------------------
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // 线程 TID 与进程共享同一份 cmdline（本机内核实测：线程 cmdline 与主进程相同），
    // 只查 cmdline 分辨不出 TID；再核对 /proc/<pid>/status 的 Tgid 必须等于 pid 本身，
    // 即只认进程主线程，线程 TID 一律判 stale。
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf-8");
    const m = status.match(/^Tgid:\s*(\d+)$/m);
    if (!m || Number(m[1]) !== pid) return false;
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    return cmdline.includes("bridge.js");
  } catch {
    return false;
  }
}
function acquireSingleInstance() {
  try {
    const fd = fs.openSync(PID_PATH, "wx", 0o644);
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let oldPid = null;
    try {
      oldPid = parseInt(fs.readFileSync(PID_PATH, "utf-8").trim(), 10);
    } catch {
      /* ignore */
    }
    if (oldPid && isPidAlive(oldPid)) {
      log("ERROR", `另一个桥接实例正在运行 (pid=${oldPid})，本实例退出`);
      return false;
    }
    log("WARN", `pidfile 残留 (pid=${oldPid})，判定 stale，接管`);
    fs.unlinkSync(PID_PATH);
    return acquireSingleInstance();
  }
}

// ---------------------------------------------------------------------------
// 微信账号：显式 profile 隔离，默认不自动导入
// ---------------------------------------------------------------------------
// 安全约束：
// - 仅使用本 profile state 目录中的账号
// - 绝不自动读取其他 profile 或旧桥的 session.json
// - 新用户无账号时抛错，引导运行 scripts/qr-login.mjs
// - 旧账号迁移仅通过环境变量 WECHAT_MUSE_ALLOW_OLD_IMPORT=1 显式 opt-in
function verifyBoundWechatAccount(account) {
  const saved = sdkAccounts.loadWeixinAccount(account.accountId);
  if (!saved?.userId || saved.userId !== config.ilink_user_id) {
    throw new Error("当前微信登录态的扫描者与 config.ilink_user_id 不匹配或缺失；保留现有状态，请核对本账号配置或显式迁移");
  }
  return account;
}
function ensureWechatAccount() {
  const ids = sdkAccounts.listWeixinAccountIds();
  if (ids.length > 0) {
    // 显式选择：如有多账号，需通过环境变量指定，不随意取 ids[0]
    // P2 修复：即使只有一个账号，也核对是否与显式指定的 ID 匹配
    const wantId = process.env.WECHAT_MUSE_ACCOUNT_ID ? sdkAccounts.normalizeAccountId(process.env.WECHAT_MUSE_ACCOUNT_ID) : null;
    let accountId = ids[0];
    if (wantId) {
      if (!ids.includes(wantId)) {
        throw new Error(
          `指定的微信账号 ${wantId} 不在已登录列表中 (现有: ${ids.join(", ")})`
        );
      }
      accountId = wantId;
    } else if (ids.length > 1) {
      throw new Error(
        `发现多个微信账号 (${ids.join(", ")})，请通过环境变量 WECHAT_MUSE_ACCOUNT_ID 显式指定`
      );
    }
    const acc = sdkAccounts.resolveWeixinAccount(accountId);
    if (!acc.configured) throw new Error("微信账号无 token，需重新扫码登录");
    return verifyBoundWechatAccount(acc);
  }
  // 无账号：检查是否显式允许旧导入
  if (process.env.WECHAT_MUSE_ALLOW_OLD_IMPORT === "1") {
    const oldSession = path.join(OLD_BRIDGE_STATE, "session.json");
    if (!fs.existsSync(oldSession)) {
      throw new Error(
        `未找到微信登录账号。请运行 scripts/qr-login.mjs --profile <name> 进行扫码登录。` +
        `（旧桥 session.json 也不存在）`
      );
    }
    log("WARN", "通过 WECHAT_MUSE_ALLOW_OLD_IMPORT=1 显式导入旧桥账号");
    const s = JSON.parse(fs.readFileSync(oldSession, "utf-8"));
    const accountId = sdkAccounts.normalizeAccountId(s.ilink_bot_id);
    const requested = process.env.WECHAT_MUSE_ACCOUNT_ID;
    if (s.ilink_user_id !== config.ilink_user_id || (requested && sdkAccounts.normalizeAccountId(requested) !== accountId)) {
      throw new Error("旧桥账号与当前 profile 配置不匹配，拒绝迁移，不修改登录态");
    }
    sdkAccounts.saveWeixinAccount(accountId, {
      token: s.bot_token,
      baseUrl: s.baseurl,
      userId: s.ilink_user_id,
    });
    sdkAccounts.registerWeixinAccountId(accountId);
    log("INFO", "已从旧桥 session.json 导入微信账号（显式 opt-in）");
    const acc = sdkAccounts.resolveWeixinAccount(accountId);
    if (!acc.configured) throw new Error("账号导入后仍无 token");
    return verifyBoundWechatAccount(acc);
  }
  // 默认：无账号时抛错，不自动导入
  throw new Error(
    "未找到微信登录账号。请运行 scripts/qr-login.mjs --profile <name> 进行扫码登录。" +
    "（默认不自动导入旧账号，防止误用他人登录态）"
  );
}
function seedDedup(account) {
  let ids = [];
  // 去重种子：仅在显式 opt-in 时从旧桥导入，防止新用户误用他人消息 ID
  if (process.env.WECHAT_MUSE_ALLOW_OLD_IMPORT !== "1") {
    log("INFO", "去重种子: 跳过旧桥导入（未显式 opt-in）");
    return ids;
  }
  // P2 修复：导入前确认旧账号与当前账号为同一账号（比对 ilink_bot_id 和 ilink_user_id）
  try {
    const oldSessionPath = path.join(OLD_BRIDGE_STATE, "session.json");
    const oldSession = JSON.parse(fs.readFileSync(oldSessionPath, "utf-8"));
    const currentIds = sdkAccounts.listWeixinAccountIds();
    const oldBotId = sdkAccounts.normalizeAccountId(oldSession.ilink_bot_id);
    if (!currentIds.includes(oldBotId) || account.accountId !== oldBotId) {
      log("ERROR", `去重种子拒绝导入：旧桥账号 ${oldBotId} 与当前登录账号 (${currentIds.join(", ")}) 不一致`);
      return ids;
    }
    // 进一步核对 userId（扫描者）一致
    const currentAcc = sdkAccounts.loadWeixinAccount(oldBotId);
    if (!currentAcc?.userId || currentAcc.userId !== oldSession.ilink_user_id || currentAcc.userId !== config.ilink_user_id) {
      log("ERROR", `去重种子拒绝导入：旧桥扫描者与当前扫描者不一致`);
      return ids;
    }
    log("INFO", `去重种子账号核对通过：${oldBotId}`);
  } catch (e) {
    log("WARN", `去重种子账号核对失败，跳过导入: ${e.message}`);
    return ids;
  }
  // 数据源优先级：v2.db（旧桥完整 86 条）> processed.json（69 条快照，缺 17 条）。
  // B3 发现 processed.json 非完整，2026-10-10 起改用 v2.db。
  try {
    const v2 = new DatabaseSync(path.join(OLD_BRIDGE_STATE, "v2.db"), {
      readOnly: true,
    });
    ids = v2
      .prepare("SELECT message_id FROM messages")
      .all()
      .map((r) => String(r.message_id));
    v2.close();
    log("INFO", `去重种子源: v2.db（${ids.length} 条）`);
  } catch (e) {
    log("WARN", `v2.db 读取失败，回退 processed.json: ${e.message}`);
    try {
      ids = JSON.parse(
        fs.readFileSync(path.join(OLD_BRIDGE_STATE, "processed.json"), "utf-8"),
      );
      if (!Array.isArray(ids)) ids = [];
    } catch (e2) {
      log("WARN", `旧 processed.json 读取失败，跳过去重种子: ${e2.message}`);
      return;
    }
  }
  const ins = db.prepare(
    `INSERT OR IGNORE INTO tasks(message_id, status, created_at, updated_at) VALUES (?, 'seeded',?,?)`,
  );
  const now = Date.now();
  let n = 0;
  // node:sqlite 无 db.transaction()（那是 better-sqlite3 的 API），手动 BEGIN/COMMIT
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      if (typeof id === "string" && id) {
        ins.run(id, now, now);
        n++;
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  log("INFO", `去重种子导入 ${n} 个历史 message_id（字符串比对）`);
}

// ---------------------------------------------------------------------------
// muse-cli 调用
// ---------------------------------------------------------------------------
function buildMuseText(userText, taskId) {
  const marker = markerFor(taskId);
  const taskDir =
    typeof getRemoteTaskDir === "function"
      ? getRemoteTaskDir(taskId)
      : path.join(MEDIA_DIR, String(taskId));
  return (
    `[微信任务] 你是用户的微信助手。请直接处理下面的用户消息并给出最终回复。\n` +
    `要求：\n` +
    `1. 直接说明结果，不加机械引用头，不显示内部文件路径。\n` +
    `2. 中文回复，简洁。\n` +
    `3. 回复的最后一行必须原样输出：${marker}（独立一行，数字一个不能少，这是任务完成的确认信号，缺一不可）\n` +
    `4. 需要动手做事（查资料、操作文件、执行命令）就直接做，不要只说空话。\n` +
    `5. 如需生成文件发给用户（如表格、文档、图片），必须保存到目录：${taskDir}（不要存到其他目录，否则文件无法送达微信），并在回复末尾、任务标记之前单独一行写：生成文件：<文件的绝对路径>。\n\n` +
    `用户消息：\n${userText}`
  );
}
function stripMarker(t, taskId) {
  const marker = markerFor(taskId);
  const i = t.lastIndexOf(marker);
  return (i >= 0 ? t.slice(0, i) : t).trimEnd();
}
/**
 * P3 2026-10-13 空标记兜底（历史故障回归）：
 * 助手回复被 <message_break/> + widget 卡片拆成多个气泡时，结束标记可能落在一个
 * 独立气泡里（history 里标记所在消息只有标记本身）。此时 stripMarker 截断后为空，
 * 若直接返回空文本，整条回复会被判空丢弃（"文字清理后为空，跳过文字发送"），
 * 用户实际收不到任何消息。
 * 兜底：标记消息截空时，回退拼接本轮次（baseline 之后、标记消息之前）所有
 * message.assistant 正文气泡，保证正文不丢失。widget 类 delta.* 事件不参与拼接。
 */
function extractMarkedReply(events, baseline, marked, taskId) {
  const main = stripMarker(marked.text, taskId).trim();
  if (main) return { text: main, via: "marker" };
  const genericMarker = /任务\d+回复完毕。/g;
  const parts = [];
  for (const ev of events) {
    if (ev.event_name !== "message.assistant") continue;
    const seq = ev.seq ?? 0;
    if (seq <= baseline || seq >= marked.seq) continue;
    const p = ev.payload ?? {};
    let t = p.display_text ?? p.content ?? "";
    t = stripMarker(t, taskId).replace(genericMarker, "").trim();
    if (t) parts.push({ seq, t });
  }
  parts.sort((a, b) => a.seq - b.seq);
  const text = parts.map(p => p.t).join("\n\n");
  return text ? { text, via: "marker+prev" } : { text: "", via: "marker" };
}
// muse-cli 统一入口：透传调用方身份（main/family）给轮换日志，并把子进程
// stderr 里的轮换提示捡回 bridge.log（成功时 execFile 默认丢弃 stderr）。
// 只转发含 "rotated" 的行，绝不原样输出整段 stderr；错误原样上抛，
// 调用方的 e.stderr 处理不受影响。
// 进程内串行化所有 muse-cli 调用：任务轮询与 30s/60s 定时器不再并发。
// 链尾吞掉单次调用的错误：本次调用方仍能拿到 reject，但队列本身不断，
// 一次超时不会把后续所有任务和定时器永久卡死。
let museCliQueue = Promise.resolve();

async function runMuseCli(args, opts) {
  const task = museCliQueue.then(() => runMuseCliInner(args, opts));
  museCliQueue = task.catch(() => {});
  return task;
}

async function runMuseCliInner(args, opts) {
  const out = await execFileAsync(config.muse_cli_path, args, {
    ...opts,
    env: { ...process.env, ...(opts && opts.env), MUSE_CLI_CALLER: PROFILE },
  });
  for (const line of String(out.stderr || "").split("\n")) {
    if (line.includes("rotated")) log("INFO", `muse-cli: ${line.trim()}`);
  }
  return out;
}

async function getHistoryRaw(limit, abortSignal, sessionId = config.weixin_session_id) {
  const out = await runMuseCli(
    [
      "history",
      "--thread",
      sessionId,
      "--limit",
      String(limit ?? config.history_limit),
      "--raw",
    ],
    {
      timeout: config.history_call_timeout_ms,
      maxBuffer: 20 * 1024 * 1024,
      signal: abortSignal,
    },
  );
  const parsed = JSON.parse(out.stdout);
  return parsed.chat_events ?? [];
}
async function getMaxSeq(abortSignal, sessionId = config.weixin_session_id) {
  const retryDelays = [3000, 6000, 10000];
  let lastErr;
  let wakeAttempted = false;
  for (let i = 0; i <= retryDelays.length; i++) {
    if (abortSignal?.aborted) throw new Error("task total timeout");
    try {
      const events = await getHistoryRaw(5, abortSignal, sessionId);
      return events.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
    } catch (e) {
      if (abortSignal?.aborted) throw e;
      if (typeof isAuthGatewayError === "function" && isAuthGatewayError(e)) throw e;
      lastErr = e;
      if (i >= retryDelays.length) break;
      if (
        !wakeAttempted &&
        typeof isTransientGatewayError === "function" &&
        isTransientGatewayError(e) &&
        typeof tryWakeMuseVm === "function"
      ) {
        wakeAttempted = true;
        await tryWakeMuseVm("baseline");
      }
      await sleep(retryDelays[i]);
    }
  }
  throw new Error(`history baseline 查询失败(${retryDelays.length + 1}次): ${lastErr?.message}`);
}
/**
 * 启动预热：首次调用 muse-cli，建立连接，避免首条真实消息承担冷启动延迟。
 * 成功才继续；失败则抛错，桥接退出（systemd 会重启重试）。
 * 不删除 baseline，不放松回复归属校验。
 */
async function warmupMuse() {
  const t0 = Date.now();
  log("INFO", "Muse 连接预热开始");
  try {
    const seq = await getMaxSeq();
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    log("INFO", `Muse 连接预热成功（${dt}s，当前 maxSeq=${seq}），服务就绪`);
  } catch (e) {
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    throw new Error(`Muse 连接预热失败（${dt}s）: ${e.message}，桥接拒绝启动`);
  }
}
// ---------------------------------------------------------------------------
// 自动归档（2026-10-20 派工单 work-order-auto-archive-20261020）
// 平台实测行为：归档会话只读（sessions.get 显示 can_send_messages=false、
// read_only_reason=archived），muse-cli send 返回 sent:true 但消息被吞、不进
// 会话。因此桥会话常态保持归档（在用户列表中隐藏），仅在任务窗口内解归档：
// - runTask 提交 Muse 前必须确保已解归档；解归档失败则任务按 failed 处理
//   并记 "unarchive failed"，绝不强行 send（会重演吞消息）；
// - 任务终态后延迟 60s 归档：相邻任务共用解归档窗口（窗口合并），期间有新
//   任务则计时取消；
// - 巡检兜底（每 60s）：已解归档、无未终态任务、且持续超过 10 分钟才归档；
//   有未终态任务时严禁归档（maybeArchiveSession 内查 DB 双保险）；
// - 归档失败不重试死循环，记 WARN 留给巡检兜底；
// - 每次解归档/归档各记一行日志（session、关联任务、结果），供主窗口复核。
// 仅作用于本 profile 的 weixin_session_id；两个 profile 进程独立、互不串扰。
// ---------------------------------------------------------------------------
const ARCHIVE_IDLE_DELAY_MS = 60000; // 终态后延迟归档（窗口合并）
const ARCHIVE_WATCHDOG_IDLE_MS = 10 * 60000; // 巡检兜底的最短未归档时长
const UNARCHIVE_RETRY_DELAYS_MS = [3000, 6000, 10000, 15000]; // 解归档遇休眠/502 退避重试（共 ~34s 唤醒窗口）
let sessionArchivedAssumed = null; // null=未知，true/false=已确认的实际状态
let sessionUnarchivedSince = null; // 最近一次确认进入未归档状态的时间
let lastUnarchiveErrorIsAuth = false; // 最近一次解归档失败是否为 401 认证过期
let archiveOpChain = Promise.resolve(); // 串行化全部归档/解归档操作，防并发竞态
let pendingArchiveTimer = null;
let archiveWatchdogTimer = null;

function isTransientGatewayError(err) {
  const msg = String(err?.stderr || err?.message || err || "");
  if (/\b401\b|AuthError|cookies expired|unauthorized/i.test(msg)) return false;
  return /\b(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Timeout|ECONNRESET|ETIMEDOUT|socket hang up/i.test(msg);
}

function isAuthGatewayError(err) {
  const msg = String(err?.stderr || err?.message || err || "");
  return /\b401\b|AuthError|cookies expired|unauthorized/i.test(msg);
}

async function tryWakeMuseVm(reason) {
  try {
    log("WARN", `Muse VM 疑似休眠，触发 wake 唤醒 (${reason})`);
    await runMuseCli(["wake"], { timeout: 15000, maxBuffer: 1024 * 1024 });
  } catch (we) {
    log("WARN", `Muse VM wake 调用异常（忽略，继续退避重试）: ${redact(we.message)}`);
  }
}

function queueArchiveOp(fn) {
  const run = archiveOpChain.then(fn, fn);
  archiveOpChain = run.catch(() => {});
  return run;
}

async function cliSessionGetArchived(sessionId = config.weixin_session_id) {
  const out = await runMuseCli(
    ["raw", "sessions.get", "--param", `id=${sessionId}`],
    { timeout: 30000, maxBuffer: 1024 * 1024 },
  );
  const parsed = JSON.parse(out.stdout);
  if (!parsed?.result || typeof parsed.result.archived !== "boolean")
    throw new Error("sessions.get 返回缺少 archived 字段");
  return parsed.result.archived;
}

async function cliSessionSetArchived(target, sessionId = config.weixin_session_id) {
  const verb = target ? "session-archive" : "session-unarchive";
  const out = await runMuseCli([verb, sessionId], {
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  });
  // 方案 A：去掉成功后再次冷启 cliSessionGetArchived() 的冗余查询，仅核验返回体未报错
  const raw = String(out?.stdout ?? "").trim();
  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.ok === false) {
      throw new Error(`${verb} 返回失败: ${parsed.error || "ok=false"}`);
    }
  }
}

function countOpenTasks() {
  return db
    .prepare(
      "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('received','running','replied')",
    )
    .get().c;
}

/** 确保指定会话已解归档；成功返回 true。失败返回 false（调用方必须中止任务）。 */
async function ensureSessionUnarchived(taskId, sessionId = config.weixin_session_id) {
  if (!config.auto_archive) return true;
  const targetSession = sessionId || config.weixin_session_id;
  const isPrimary = targetSession === config.weixin_session_id;
  if (isPrimary) cancelPendingArchive();
  return queueArchiveOp(async () => {
    // 方案 A：同一活跃窗口内已确认解归档则直接放行，免去重复冷启查询
    if (
      isPrimary &&
      sessionArchivedAssumed === false &&
      sessionUnarchivedSince &&
      Date.now() - sessionUnarchivedSince < ARCHIVE_IDLE_DELAY_MS
    ) {
      return true;
    }

    const attemptOnce = async () => {
      if (!isPrimary || sessionArchivedAssumed !== true) {
        let archived = null;
        try {
          archived = await cliSessionGetArchived(targetSession);
        } catch (ge) {
          if (isAuthGatewayError(ge) || isTransientGatewayError(ge)) throw ge;
          archived = null; // 缺字段等非网关错按未知继续尝试解归档
        }
        if (archived === false) {
          if (isPrimary) {
            sessionArchivedAssumed = false;
            if (!sessionUnarchivedSince) sessionUnarchivedSince = Date.now();
          }
          return true;
        }
      }
      await cliSessionSetArchived(false, targetSession);
      if (isPrimary) {
        sessionArchivedAssumed = false;
        sessionUnarchivedSince = Date.now();
      }
      log(
        "INFO",
        `自动归档: session-unarchive 成功 session=${targetSession} task=${taskId ?? "-"}`,
      );
      return true;
    };

    try {
      lastUnarchiveErrorIsAuth = false;
      const maxAttempts = 1 + UNARCHIVE_RETRY_DELAYS_MS.length;
      let wakeAttempted = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await attemptOnce();
        } catch (e) {
          if (attempt < maxAttempts && isTransientGatewayError(e)) {
            if (!wakeAttempted) {
              wakeAttempted = true;
              await tryWakeMuseVm(`unarchive task=${taskId ?? "-"}`);
            }
            const delayMs = UNARCHIVE_RETRY_DELAYS_MS[attempt - 1];
            log(
              "WARN",
              `自动归档: 解归档遇瞬时错误(${attempt}/${maxAttempts})，${delayMs}ms 后重试: ${redact(e.message)}`,
            );
            await sleep(delayMs);
            continue;
          }
          throw e;
        }
      }
      return false;
    } catch (e) {
      lastUnarchiveErrorIsAuth = isAuthGatewayError(e);
      log(
        "ERROR",
        `自动归档: unarchive failed session=${targetSession} task=${taskId ?? "-"}: ${redact(e.message)}`,
      );
      return false;
    }
  });
}

/** 无未终态任务时归档；有任务必跳过（红线）。失败不重试，留给巡检兜底。 */
async function maybeArchiveSession(reason) {
  if (!config.auto_archive) return;
  return queueArchiveOp(async () => {
    if (sessionArchivedAssumed === true) return;
    let open = 0;
    try {
      open = countOpenTasks();
    } catch {
      return; // DB 异常时宁可不归档
    }
    if (open > 0) {
      log(
        "INFO",
        `自动归档: 仍有 ${open} 个未终态任务，跳过归档 (${reason})`,
      );
      return;
    }
    try {
      await cliSessionSetArchived(true);
      sessionArchivedAssumed = true;
      sessionUnarchivedSince = null;
      log(
        "INFO",
        `自动归档: session-archive 成功 session=${config.weixin_session_id} (${reason})`,
      );
    } catch (e) {
      log(
        "WARN",
        `自动归档: archive failed (${reason}): ${redact(e.message)}，留待巡检兜底`,
      );
    }
  });
}

function cancelPendingArchive() {
  if (pendingArchiveTimer) {
    clearTimeout(pendingArchiveTimer);
    pendingArchiveTimer = null;
  }
}

/** 任务终态后调用：延迟 ARCHIVE_IDLE_DELAY_MS 尝试归档，合并相邻任务窗口。 */
function scheduleArchiveAfterIdle(reason) {
  if (!config.auto_archive) return;
  cancelPendingArchive();
  pendingArchiveTimer = setTimeout(() => {
    pendingArchiveTimer = null;
    maybeArchiveSession(reason).catch(() => {});
  }, ARCHIVE_IDLE_DELAY_MS);
  pendingArchiveTimer.unref?.();
}

/** 启动时同步平台实际归档状态，并挂巡检兜底定时器。 */
async function initAutoArchive() {
  if (!config.auto_archive) return;
  try {
    sessionArchivedAssumed = await cliSessionGetArchived();
    if (sessionArchivedAssumed === false)
      sessionUnarchivedSince = Date.now();
    log(
      "INFO",
      `自动归档: 启动状态 archived=${sessionArchivedAssumed} session=${config.weixin_session_id}`,
    );
  } catch (e) {
    log(
      "WARN",
      `自动归档: 启动状态查询失败: ${redact(e.message)}（首次任务时实查处理）`,
    );
  }
  scheduleArchiveAfterIdle("startup idle");
  if (!archiveWatchdogTimer) {
    archiveWatchdogTimer = setInterval(() => {
      if (stopping) return;
      if (sessionArchivedAssumed !== false || !sessionUnarchivedSince) return;
      if (Date.now() - sessionUnarchivedSince < ARCHIVE_WATCHDOG_IDLE_MS)
        return;
      maybeArchiveSession("watchdog >10min idle").catch(() => {});
    }, 60000);
    archiveWatchdogTimer.unref?.();
  }
}

function stopAutoArchive() {
  cancelPendingArchive();
  if (archiveWatchdogTimer) {
    clearInterval(archiveWatchdogTimer);
    archiveWatchdogTimer = null;
  }
}

/** 在 history 中找 seq > baseline、带本任务结束标记的最新 assistant 回复 */
function findMarkedReply(events, baseline, taskId) {
  const marker = markerFor(taskId);
  let best = null;
  for (const ev of events) {
    if (ev.event_name !== "message.assistant") continue;
    if ((ev.seq ?? 0) <= baseline) continue;
    const p = ev.payload ?? {};
    const t = p.display_text ?? p.content ?? "";
    if (t && t.includes(marker) && (!best || ev.seq > best.seq))
      best = { seq: ev.seq, text: t };
  }
  return best;
}
/** 等待 Muse 最终回复；返回 {ok, text?, via?, timeout?, unknown?, stopped?}
 * 认领规则（用户 2026-10-10 决策）：只认领本任务的有效结束标记
 * 任务<message_id>回复完毕。。history 事件无服务端请求 ID 可关联无标记回复
 * 到具体任务（reply_to 为空，root_message_execution_id 自衍生），会话/seq/静默时间
 * 均不足以证明归属，故取消无标记兜底（原 D15），不猜测结果、不自动重提。
 * 超时按既定策略：通知用户，baseline 前推，任务记 timeout。
 */
async function waitForReply(id, baseline, taskSignal, sessionId = config.weixin_session_id, timeoutMsOverride = null) {
  // 3 分钟：等待 Muse 回复阶段（任务总超时由外层 runTask 控制）
  const waitTimeout = timeoutMsOverride ?? config.muse_timeout_ms;
  let deadline = Date.now() + waitTimeout;
  let maxSeqSeen = baseline;
  let failStreak = 0;
  let pollAttempt = 0;
  const pollSteps = [1500, 2000, 3000, 4000];
  const nextPollMs = () => {
    const cap = config.muse_poll_interval_ms ?? 4000;
    const step = pollSteps[Math.min(pollAttempt, pollSteps.length - 1)];
    pollAttempt++;
    return Math.min(step, cap);
  };
  // AbortController 用于取消卡住的 history 子进程，确保超时能终止本地等待
  // 同时监听任务级 signal，实现总超时联动取消
  const controller = new AbortController();
  const onTaskAbort = () => controller.abort();
  if (taskSignal) {
    if (taskSignal.aborted) controller.abort();
    else taskSignal.addEventListener("abort", onTaskAbort, { once: true });
  }
  const timeoutId = setTimeout(() => {
    controller.abort();
    log("WARN", `任务 ${id} 回复等待超时，取消 history 等待`);
  }, waitTimeout + 10000); // 上限 + 缓冲

  try {
    for (;;) {
      if (stopping) return { ok: false, stopped: true };
      if (controller.signal.aborted) {
        return { ok: false, timeout: true, maxSeq: maxSeqSeen, aborted: true };
      }
      let events;
      let deadlineTimer = null;
      try {
        // 用 race 确保单次 history 调用不阻塞超时检查，并在返回后及时清理定时器
        const historyPromise = getHistoryRaw(undefined, controller.signal, sessionId);
        const deadlinePromise = new Promise((_, reject) => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            reject(new Error("deadline exceeded"));
          } else {
            deadlineTimer = setTimeout(() => reject(new Error("deadline exceeded")), remaining);
            deadlineTimer.unref?.();
          }
        });
        events = await Promise.race([historyPromise, deadlinePromise]);
        failStreak = 0;
      } catch (e) {
        if (e.message === "deadline exceeded" || controller.signal.aborted) {
          return { ok: false, timeout: true, maxSeq: maxSeqSeen };
        }
        if (typeof isAuthGatewayError === "function" && isAuthGatewayError(e)) {
          log("ERROR", `任务 ${id} history 查询认证过期(401)，立即中止轮询: ${redact(e.message)}`);
          return { ok: false, authExpired: true };
        }
        failStreak++;
        log(
          "ERROR",
          `任务 ${id} history 查询失败(${failStreak}): ${redact(e.message)}`,
        );
        if (failStreak >= 5) return { ok: false, unknown: true }; // D11: 查不到≠没回复
        await sleep(nextPollMs());
        continue;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
      // 唯一认领依据：本任务的有效结束标记（三重约束：--thread 会话 + seq>baseline + 任务 ID）
      // 严格归属校验：迟到回复不能被后续任务认领，无标记不兜底
      const marked = findMarkedReply(events, baseline, id);
      if (marked) {
        const r = extractMarkedReply(events, baseline, marked, id);
        return { ok: true, text: r.text, via: r.via };
      }
      for (const ev of events) {
        if ((ev.seq ?? 0) <= baseline) continue;
        if ((ev.seq ?? 0) > maxSeqSeen) {
          maxSeqSeen = ev.seq;
        }
      }
      if (Date.now() >= deadline) {
        return { ok: false, timeout: true, maxSeq: maxSeqSeen };
      }
      await sleep(nextPollMs());
    }
  } finally {
    clearTimeout(timeoutId);
    if (taskSignal) taskSignal.removeEventListener("abort", onTaskAbort);
  }
}

// ---------------------------------------------------------------------------
// 微信发送（固定 client_id；单次发送，无自动重试）
// ---------------------------------------------------------------------------
function buildTextReq({ to, text, contextToken, clientId }) {
  if (!contextToken) throw new Error("context_token 缺失，拒绝发送");
  return {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
      context_token: contextToken,
    },
  };
}
function isNetworkError(e) {
  const m = e?.message ?? String(e);
  return (
    e?.name === "AbortError" ||
    m.includes("fetch failed") ||
    m.includes("ECONNREFUSED") ||
    m.includes("ETIMEDOUT") ||
    m.includes("ENOTFOUND") ||
    m.includes("EAI_AGAIN") ||
    m.includes("ECONNRESET")
  );
}
function splitText(t, n) {
  const segs = [];
  let s = t;
  while (s.length > n) {
    let cut = s.lastIndexOf("\n", n);
    if (cut < n * 0.5) cut = n;
    segs.push(s.slice(0, cut));
    s = s.slice(cut);
  }
  if (s) segs.push(s);
  return segs.length ? segs : [""];
}
/**
 * 单次发送（无自动重试）。
 * 用户决策（2026-10-10）：网络错误/超时时服务端可能已接受消息，重试可能导致
 * 重复发送；在 T-36（同 client_id 去重）实测通过前，结果不明确的发送记 unknown，
 * 暂停自动补发。T-36 通过后可重新评估是否恢复同 client_id 重试。
 * 返回：'sent' | 'failed' | 'unknown'
 */
async function sendOnce(account, to, text, contextToken, clientId, id) {
  try {
    await sendMessage({
      baseUrl: account.baseUrl,
      token: account.token,
      timeoutMs: 15000,
      body: buildTextReq({ to, text, contextToken, clientId }),
    });
    return "sent";
  } catch (e) {
    const emsg = e?.message ?? String(e);
    db.prepare(
      "UPDATE tasks SET error = ?, send_attempts = 1, updated_at = ? WHERE message_id = ?",
    ).run(`${emsg.slice(0, 300)}`, Date.now(), id);
    if (isNetworkError(e)) {
      // 结果不明确：服务端可能已接受。不重试，记 unknown，待人工确认。
      log(
        "ERROR",
        `任务 ${id} 发送结果不明确(网络错误)，未自动重试: ${redact(emsg)}`,
      );
      return "unknown";
    }
    // 服务端明确拒绝（HTTP 非 2xx 或返回体 errcode != 0）→ failed，不重试
    log("ERROR", `任务 ${id} 发送失败(服务端拒绝): ${redact(emsg)}`);
    return "failed";
  }
}
/**
 * 清理微信展示层：移除内部实现细节，保留用户可见内容
 * P2 修复：只清理内部生成文件指令与已核实本地附件路径，
 *          不删除用户正文中的正常 URL（含 /home 路径的网址）。
 * - 移除"生成文件：<路径>"（附件已单独发送）
 * - 移除本任务目录下的已核实附件路径
 * - 移除任务协议标记（如"任务<id>回复完毕。"）
 * - 保留普通网址、用户正文
 */
function cleanReplyForWechat(text, taskId, knownFilePaths = [], outputFormat = null) {
  if (!text) return text;
  let cleaned = text.replace(/^\s*回「[^」\r\n]*」\s*[：:]\s*/, "");
  // 1. 移除"生成文件：<路径>"指令（附件已单独发送）
  cleaned = cleaned.replace(/生成文件：[^\s"'<>\n]*/g, "");
  // 2. 移除已核实的本任务附件路径（精确匹配，不误删 URL）
  for (const fp of knownFilePaths) {
    cleaned = cleaned.split(fp).join("");
  }
  // 3. 移除任务结束标记（已用于归属校验，不展示给用户）
  const marker = markerFor(taskId);
  cleaned = cleaned.replace(marker, "");
  // 4. 温和清洗 Markdown（仅在非 markdown 偏好下执行）：
  //    先保护代码块 -> 转换 [文字](https://...) -> 再保护裸 URL -> 仅剥离 # / ** / ~~
  //    严禁清洗单下划线 _ 与单星号 *，避免误伤文件名、路径、代码变量与公式
  if (outputFormat !== "markdown") {
    const codeSlots = [];
    const urlSlots = [];
    cleaned = cleaned.replace(/```[\s\S]*?```|`[^`\n]+`/g, (m) => {
      const token = `\u0000BM_CODE_${codeSlots.length}\u0000`;
      codeSlots.push(m);
      return token;
    });
    cleaned = cleaned.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) =>
      label.trim() === url.trim() ? url : `${label} (${url})`,
    );
    cleaned = cleaned.replace(/https?:\/\/[^\s<>)"'\u3002\uff0c\uff1b\uff1a\u3001]+/g, (m) => {
      const token = `\u0000BM_URL_${urlSlots.length}\u0000`;
      urlSlots.push(m);
      return token;
    });
    cleaned = cleaned.replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, "$1");
    cleaned = cleaned.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, "$1");
    cleaned = cleaned.replace(/~~([^\n~]+(?:~(?!~)[^\n~]*)*)~~/g, "$1");
    for (let i = urlSlots.length - 1; i >= 0; i--) {
      cleaned = cleaned.split(`\u0000BM_URL_${i}\u0000`).join(urlSlots[i]);
    }
    for (let i = codeSlots.length - 1; i >= 0; i--) {
      cleaned = cleaned.split(`\u0000BM_CODE_${i}\u0000`).join(codeSlots[i]);
    }
  }
  // 5. 清理多余空行和行尾空格
  cleaned = cleaned.replace(/[ \t]+$/gm, "");
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");
  const result = cleaned.trim();
  // P2：纯文件清理后空文字也要处理，避免发送空消息
  return result;
}

/**
 * 发送文字回复。返回发送结果（不设置任务终态，由调用方统一决定）。
 * @returns "sent" | "failed" | "unknown" | "skipped" | "aborted"
 */
function deliveryOutcome(textResult, files) {
  if (textResult === "aborted") return null;
  if (textResult === "failed" || files.some(r => r.status === "failed")) return "failed";
  if (textResult === "unknown" || files.some(r => r.status !== "ok")) return "unknown";
  if (textResult === "sent") return "sent";
  return textResult === "skipped" && files.length > 0 ? "sent" : "unknown";
}
async function sendReply(account, row, taskSignal, fileResults = []) {
  // 展示层清理：移除内部路径和协议标记（附件已单独发送，不丢失）
  // P2：传入已核实的附件路径，仅清理这些精确路径，不误删 URL
  const knownPaths =
    typeof extractMentionedTaskPaths === "function"
      ? extractMentionedTaskPaths(row.reply_text ?? "", row.message_id)
      : extractReturnedFilePath(row.reply_text ?? "", row.message_id);
  let outputFormat = null;
  if (typeof getUserPrefs === "function") {
    try {
      outputFormat = getUserPrefs(account?.accountId ?? "default", row.from_user_id)?.output_format ?? null;
    } catch {
      outputFormat = null;
    }
  }
  let cleanedText = cleanReplyForWechat(row.reply_text ?? "", row.message_id, knownPaths, outputFormat);
  if (fileResults.some(r => r.status !== "ok")) {
    cleanedText = cleanedText.replace(/正在发给你|已经发给你|已发给你|已发送给你|已发送|已发出/g, "已生成");
  }
  const missingEntries = fileResults.filter((r) => r.reason === "missing");
  if (missingEntries.length > 0) {
    const missingNames = missingEntries.map((r) => r.file || "附件").join("、");
    const missingNote = `（注：附件 ${missingNames} 未同步到桥端本地，未能发出，请确认文件已写入桥所在机器的任务目录后重试。）`;
    cleanedText = cleanedText ? `${cleanedText}\n\n${missingNote}` : missingNote;
  }
  // P2：纯文件清理后若文字为空，跳过文字发送（附件已单独发出）
  if (!cleanedText) {
    log("INFO", `任务 ${row.message_id} 文字清理后为空，跳过文字发送（附件已处理）`);
    return "skipped";
  }
  const segments = splitText(cleanedText, 1500);
  const results = [];
  const record = () => db.prepare("UPDATE tasks SET text_send_results = ?, send_receipt = ?, updated_at = ? WHERE message_id = ?")
    .run(JSON.stringify(results), results.length === segments.length && results.every(r => r.status === "sent") ? "sent" : "partial", Date.now(), row.message_id);
  for (let i = 0; i < segments.length; i++) {
    // P2：每段发送前检查 abort，总超时后不新增发送
    if (taskSignal?.aborted) {
      log("WARN", `任务 ${row.message_id} 文字分段 ${i+1}/${segments.length} 前检测到总超时，停止后续分段`);
      // P2 修复：首段已接受时保留真实已接受信息，不覆盖为 aborted
      // 仅当尚未有成功发送记录时才记 aborted
      return "aborted";
    }
    const segClientId =
      segments.length === 1 ? row.client_id : `${row.client_id}:seg${i + 1}`;
    results.push({ client_id: segClientId, status: "pending" });
    record();
    const res = await sendOnce(
      account,
      row.from_user_id,
      segments[i],
      row.context_token,
      segClientId,
      row.message_id,
    );
    results[i].status = res;
    record();
    if (taskSignal?.aborted) return "aborted";
    if (res !== "sent") {
      // 独立记录发送回执（不设置终态，由调用方统一决定）
      db.prepare("UPDATE tasks SET send_receipt = ?, updated_at = ? WHERE message_id = ?")
        .run(res, Date.now(), row.message_id);
      return res; // 'failed' 或 'unknown'
    }
    if (i < segments.length - 1) {
      await sleep(1000); // D14: 段间隔
      // P2：间隔后再次检查
      if (taskSignal?.aborted) {
        log("WARN", `任务 ${row.message_id} 文字分段间隔后检测到总超时，停止后续分段`);
        return "aborted";
      }
    }
  }
  // 全部发送成功：记录回执，不设置终态（由调用方结合文件结果统一决定）
  db.prepare("UPDATE tasks SET send_receipt = ?, updated_at = ? WHERE message_id = ?")
    .run("sent", Date.now(), row.message_id);
  log("INFO", `任务 ${row.message_id} 文字微信接口已接受发送（仅代表接口接受，不代表用户已收到）`);
  return "sent";
}
/** 通知类短消息（超时/纯媒体降级）：同样单次发送，结果不明确仅记日志；返回发送结果 */
async function sendNotice(account, row, text) {
  const res = await sendOnce(
    account,
    row.from_user_id,
    text,
    row.context_token,
    `${row.client_id ?? `wechat-muse:${row.message_id}`}:notice`,
    row.message_id,
  );
  log(
    res === "sent" ? "INFO" : "WARN",
    `任务 ${row.message_id} 通知发送结果: ${res}`,
  );
  return res;
}

// ---------------------------------------------------------------------------
// 静默换会话 + 记忆卡交接（v1.3.0）
// ---------------------------------------------------------------------------
let sessionOpChain = Promise.resolve();
let sessionRotating = false;
let lastInboundActivityAt = 0;
let rotateSchedulerTimer = null;

function markInboundActivity(ts = Date.now()) {
  if (ts > lastInboundActivityAt) lastInboundActivityAt = ts;
}

function withSessionLock(fn) {
  const run = sessionOpChain.then(fn, fn);
  sessionOpChain = run.catch(() => {});
  return run;
}

function getTimePartsInTz(nowMs = Date.now(), timeZone = "Asia/Shanghai") {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(nowMs));
    const map = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = p.value;
    }
    const hourRaw = Number(map.hour);
    const hour = Number.isFinite(hourRaw) ? (hourRaw === 24 ? 0 : hourRaw) : 0;
    const day = `${map.year}-${map.month}-${map.day}`;
    if (map.year && map.month && map.day) return { day, hour };
  } catch {
    /* 非法时区时回退到 UTC+8 固定偏移计算 */
  }
  const bj = new Date(nowMs + 8 * 3600_000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(bj.getUTCDate()).padStart(2, "0");
  return { day: `${y}-${m}-${d}`, hour: bj.getUTCHours() };
}

function isInRotateWindow(hour, startHour = 3, endHour = 5) {
  if (startHour === endHour) return true;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

function evaluateAutoRotateEligibility(nowMs = Date.now()) {
  if (!config?.auto_rotate_session) return { eligible: false, reason: "disabled" };
  if (stopping || sessionRotating) return { eligible: false, reason: "busy" };
  const tz = config.rotate_timezone || "Asia/Shanghai";
  const { day, hour } = getTimePartsInTz(nowMs, tz);
  const lastFailDay = getBridgeMeta("last_rotate_attempt_day");
  if (lastFailDay === day) return { eligible: false, reason: "cooldown_today", day };
  const startH = config.rotate_window_start_hour ?? 3;
  const endH = config.rotate_window_end_hour ?? 5;
  if (!isInRotateWindow(hour, startH, endH)) {
    return { eligible: false, reason: "outside_window", day, hour };
  }
  const rotatedAt = Number(getBridgeMeta("session_rotated_at") || 0) || 0;
  const threshold = config.rotate_turn_threshold ?? 150;
  const turns = countMuseTurnsSince(rotatedAt);
  if (turns < threshold) {
    return { eligible: false, reason: "below_threshold", turns, day };
  }
  const idleMs = (config.rotate_idle_hours ?? 4) * 3600_000;
  const lastActivity = Math.max(getLastTaskActivityMs() || 0, lastInboundActivityAt || 0);
  if (lastActivity > 0 && nowMs - lastActivity < idleMs) {
    return { eligible: false, reason: "not_idle", turns, day };
  }
  if (countOpenTasks() > 0) {
    return { eligible: false, reason: "open_tasks", turns, day };
  }
  const guardMs = config.rotate_reminder_guard_ms ?? 15 * 60 * 1000;
  if (hasUpcomingReminders(nowMs, guardMs)) {
    return { eligible: false, reason: "upcoming_reminder", turns, day };
  }
  return { eligible: true, reason: "ok", turns, day };
}

function parseNewSessionId(stdout, oldSessionId) {
  const raw = String(stdout ?? "").trim();
  if (!raw.startsWith("{")) {
    throw new Error(`session-start 返回非 JSON: ${raw.slice(0, 120)}`);
  }
  const parsed = JSON.parse(raw);
  const candidate =
    parsed?.session_id ??
    parsed?.result?.session_id ??
    parsed?.session?.session_id ??
    parsed?.id ??
    null;
  if (typeof candidate !== "string" || !/^[0-9a-fA-F-]{16,64}$/.test(candidate.trim())) {
    throw new Error("session-start 返回缺少有效 session_id");
  }
  const sid = candidate.trim();
  if (oldSessionId && sid === oldSessionId) {
    throw new Error("session-start 返回与旧会话相同的 session_id");
  }
  return sid;
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try { fs.chmodSync(tmpPath, mode); } catch { /* best-effort */ }
  fs.renameSync(tmpPath, filePath);
}

function readMemoryCard() {
  try {
    if (!fs.existsSync(MEMORY_CARD_PATH)) return "";
    return fs.readFileSync(MEMORY_CARD_PATH, "utf8").trim().slice(0, 4000);
  } catch {
    return "";
  }
}

function buildMemoryExtractPrompt(taskId, previousCard = "") {
  const marker = markerFor(taskId);
  const prevSection = previousCard
    ? `\n此前已记录的记忆卡（请合并保留其中仍然有效的长期偏好与背景，如有明确更新请以最新为准）：\n${previousCard}\n`
    : "";
  return (
    `[系统静默交接任务 - 勿发文件] 请从本会话历史对话中，结合并合并保留此前已记录的长期有效偏好，提炼并整理最多 8 条值得在新对话继续记住的长期用户偏好与稳定背景（例如称呼/家庭身份、常用表达风格与输出习惯、长期关注目标、重要持续约定或常用工具偏好）。\n` +
    `严格要求：\n` +
    `1. 忽略一次性的临时问答（如某日天气、单次翻译、已完结的一次性查询）。\n` +
    `2. 中文项目符号列表输出，每条简明扼要，总字数不超过 600 字。\n` +
    `3. 不要生成任何文件，不要使用“生成文件：”格式。\n` +
    `4. 回复最后一行必须原样独立输出：${marker}\n` +
    prevSection
  );
}

function buildMemoryInjectPrompt(taskId, memoryCard) {
  const marker = markerFor(taskId);
  return (
    `[系统静默背景交接 - 勿回复多余解释] 以下是从上一轮长期会话承接的用户长期偏好与稳定背景记忆，请记住并在后续微信对话中自然沿用：\n\n` +
    `${memoryCard}\n\n` +
    `请仅回复：\n已收到长期背景记忆。\n${marker}`
  );
}

async function sendAndWaitOnSession(sessionId, prompt, taskId, timeoutMs = 90000) {
  if (!sessionId) throw new Error("缺少目标 session_id");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 10000);
  timer.unref?.();
  try {
    const baseline = await getMaxSeq(controller.signal, sessionId);
    const out = await runMuseCli(
      ["send", "--thread", sessionId, "--wait", "30", "--", prompt],
      { timeout: 60000, maxBuffer: 10 * 1024 * 1024, signal: controller.signal },
    );
    const raw = String(out?.stdout ?? "").trim();
    if (!raw.startsWith("{")) {
      throw new Error(`muse-cli send 输出非 JSON: ${raw.slice(0, 120)}`);
    }
    const parsed = JSON.parse(raw);
    if (parsed?.stream === undefined || parsed?.stream === null) {
      throw new Error("muse-cli send 缺少 stream");
    }
    const cliReply = parsed?.reply ?? null;
    if (config.cli_reply_fastpath !== false && cliReply) {
      const cliText =
        typeof cliReply === "string"
          ? cliReply
          : typeof cliReply.text === "string"
            ? cliReply.text
            : "";
      const cliSeq =
        typeof cliReply === "object" && cliReply !== null && typeof cliReply.seq === "number"
          ? cliReply.seq
          : null;
      const marker = markerFor(taskId);
      const idx = cliText.lastIndexOf(marker);
      if (cliText && (cliSeq === null || cliSeq > baseline) && idx >= 0) {
        const body = cliText.slice(0, idx).trim();
        if (body) return body;
      }
    }
    const reply = await waitForReply(taskId, baseline, controller.signal, sessionId, timeoutMs);
    if (!reply?.ok || !reply.text || !reply.text.trim()) {
      throw new Error(reply?.timeout ? "等待 Muse 交接回复超时" : "Muse 交接回复为空或失败");
    }
    const cleaned = stripMarker(reply.text, taskId).trim();
    if (!cleaned) throw new Error("Muse 交接回复剥离标记后为空");
    return cleaned;
  } finally {
    clearTimeout(timer);
  }
}

function persistSessionIdAtomic(newSessionId) {
  let diskCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    diskCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } else {
    diskCfg = { ...config };
  }
  diskCfg.weixin_session_id = newSessionId;
  atomicWriteFile(CONFIG_PATH, JSON.stringify(diskCfg, null, 2) + "\n", 0o600);
  config.weixin_session_id = newSessionId;
}

async function rotateSession({ mode = "auto", carryMemory = true, reason = "auto" } = {}) {
  return withSessionLock(async () => {
    if (stopping || sessionRotating) {
      return { ok: false, skipped: true, reason: "busy" };
    }
    if (mode === "auto") {
      const gate = evaluateAutoRotateEligibility(Date.now());
      if (!gate.eligible) return { ok: false, skipped: true, reason: gate.reason };
    }
    const oldSessionId = config.weixin_session_id;
    const tz = config.rotate_timezone || "Asia/Shanghai";
    const { day } = getTimePartsInTz(Date.now(), tz);
    const timeoutMs = config.rotate_extract_timeout_ms ?? 90000;
    let newSessionId = null;
    sessionRotating = true;
    log("INFO", `会话轮换开始 mode=${mode} carryMemory=${carryMemory} reason=${reason} old=${oldSessionId.slice(0, 8)}…`);
    try {
      let memoryCard = "";
      if (carryMemory) {
        if (config.auto_archive) {
          const okUnarch = await ensureSessionUnarchived("rotate-extract", oldSessionId);
          if (!okUnarch) throw new Error("旧会话解归档失败");
        }
        const prevCard = readMemoryCard();
        const extractId = `rot-ext-${Date.now()}`;
        const extracted = await sendAndWaitOnSession(
          oldSessionId,
          buildMemoryExtractPrompt(extractId, prevCard),
          extractId,
          timeoutMs,
        );
        memoryCard = extracted.trim().slice(0, 4000);
        if (!memoryCard) throw new Error("记忆卡提炼为空");
        atomicWriteFile(MEMORY_CARD_PATH, memoryCard + "\n", 0o600);
        log("INFO", `会话轮换: 记忆卡已落盘 (${memoryCard.length}字, 600)`);
      }

      const title = `wechat-${getProfileLabel()}-${day.replaceAll("-", "")}`;
      const startOut = await runMuseCli(["session-start", "--title", title], {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      });
      newSessionId = parseNewSessionId(startOut.stdout, oldSessionId);

      if (carryMemory) {
        const injectId = `rot-inj-${Date.now()}`;
        await sendAndWaitOnSession(
          newSessionId,
          buildMemoryInjectPrompt(injectId, memoryCard),
          injectId,
          timeoutMs,
        );
      } else {
        await getHistoryRaw(1, undefined, newSessionId);
      }

      persistSessionIdAtomic(newSessionId);
      const now = Date.now();
      setBridgeMeta("session_rotated_at", String(now));
      deleteBridgeMeta("last_rotate_attempt_day");
      sessionArchivedAssumed = false;
      sessionUnarchivedSince = now;
      if (typeof scheduleArchiveAfterIdle === "function") {
        scheduleArchiveAfterIdle("session rotated");
      }

      try {
        await cliSessionSetArchived(true, oldSessionId);
        log("INFO", `会话轮换: 旧会话已归档 old=${oldSessionId.slice(0, 8)}…`);
      } catch (archErr) {
        log("WARN", `会话轮换: 旧会话归档失败（不影响已切换的新会话）: ${redact(archErr.message)}`);
      }

      log("INFO", `会话轮换完成 mode=${mode} ${oldSessionId.slice(0, 8)}… -> ${newSessionId.slice(0, 8)}…`);
      return { ok: true, oldSessionId, newSessionId, carryMemory };
    } catch (e) {
      log("ERROR", `会话轮换失败（已保留旧会话）mode=${mode}: ${redact(e.message)}`);
      if (newSessionId) {
        await cliSessionSetArchived(true, newSessionId).catch(() => {});
      }
      if (mode === "auto") {
        try {
          setBridgeMeta("last_rotate_attempt_day", day);
        } catch {
          /* ignore */
        }
      }
      return { ok: false, oldSessionId, error: redact(e.message) };
    } finally {
      sessionRotating = false;
    }
  });
}

function startSessionRotationScheduler() {
  if (rotateSchedulerTimer) return;
  const intervalMs = config?.rotate_check_interval_ms ?? 10 * 60 * 1000;
  rotateSchedulerTimer = setInterval(() => {
    if (stopping || !config?.auto_rotate_session) return;
    const gate = evaluateAutoRotateEligibility(Date.now());
    if (!gate.eligible) return;
    rotateSession({ mode: "auto", carryMemory: true, reason: `turns=${gate.turns}` }).catch((e) => {
      log("WARN", `会话轮换巡检异常: ${redact(e.message)}`);
    });
  }, intervalMs);
  rotateSchedulerTimer.unref?.();
}

function stopSessionRotationScheduler() {
  if (rotateSchedulerTimer) {
    clearInterval(rotateSchedulerTimer);
    rotateSchedulerTimer = null;
  }
}

/**
 * 当 Muse 运行在远端云 VM 时，它写入任务目录的文件未必即时落到桥端 VPS 本地。
 * 对经 isPathInTaskDir 校验的缺失文件，尝试通过 muse-cli raw fs.read 分块拉回本地。
 */
async function pullRemoteFileFromMuse(localPath, taskId, taskSignal) {
  try {
    if (typeof isPathInTaskDir === "function" && !isPathInTaskDir(localPath, taskId)) {
      return false;
    }
    const resolvedLocal = path.resolve(localPath);
    const relPath = getRemoteRelPathFromLocal(resolvedLocal);
    if (!relPath) return false;

    const chunkLen = 2 * 1024 * 1024;
    const maxBytes = typeof MEDIA_MAX_BYTES === "number" ? MEDIA_MAX_BYTES : 20 * 1024 * 1024;
    const maxChunks = Math.ceil(maxBytes / chunkLen) + 2;
    const chunks = [];
    let offset = 0;
    let totalBytes = 0;

    for (let i = 0; i < maxChunks; i++) {
      if (taskSignal?.aborted) return false;
      const out = await runMuseCli(
        [
          "raw",
          "fs.read",
          "--body",
          JSON.stringify({ path: relPath, offset, len: chunkLen }),
        ],
        { timeout: 30000, maxBuffer: 8 * 1024 * 1024, signal: taskSignal },
      );
      const raw = String(out?.stdout ?? "").trim();
      if (!raw.startsWith("{")) return false;
      const parsed = JSON.parse(raw);
      if (parsed?.ok === false) return false;
      const res = parsed?.result ?? parsed;
      if (!res || typeof res.data_base64 !== "string") return false;
      const buf = Buffer.from(res.data_base64, "base64");
      if (totalBytes + buf.length > maxBytes) {
        log("WARN", `任务 ${taskId} 远端附件超过大小限制(${maxBytes}字节): ${path.basename(resolvedLocal)}`);
        return false;
      }
      if (buf.length > 0) {
        chunks.push(buf);
        totalBytes += buf.length;
        offset += buf.length;
      }
      if (res.eof === true || buf.length === 0) break;
    }

    if (totalBytes === 0) return false;
    fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true, mode: 0o700 });
    const tmpPath = `${resolvedLocal}.pull.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, Buffer.concat(chunks), { mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
    fs.renameSync(tmpPath, resolvedLocal);
    log("INFO", `任务 ${taskId} 已从 Muse 远端自动拉取缺失附件: ${path.basename(resolvedLocal)} (${totalBytes}字节)`);
    return true;
  } catch (e) {
    log("WARN", `任务 ${taskId} 远端拉取附件失败: ${path.basename(String(localPath || ""))} - ${redact(e.message)}`);
    return false;
  }
}

function resolveMusePythonBin() {
  if (typeof config?.python_bin === "string" && config.python_bin.trim()) {
    return config.python_bin.trim();
  }
  const dirs = [];
  if (typeof config?.muse_cli_path === "string" && config.muse_cli_path.trim()) {
    const rawDir = path.dirname(config.muse_cli_path);
    dirs.push(rawDir);
    try {
      const realDir = path.dirname(fs.realpathSync(config.muse_cli_path));
      if (realDir && !dirs.includes(realDir)) dirs.push(realDir);
    } catch {
      /* ignore realpath error */
    }
  }
  for (const dir of dirs) {
    for (const name of ["python", "python3"]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "python3";
}

function parseLastJsonLine(stdoutText) {
  const lines = String(stdoutText ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

/**
 * 将本地任务目录内的入站附件通过独立 Python 脚本分块上传至远端 Muse VM。
 */
async function pushLocalFileToMuse(localPath, taskId, taskSignal) {
  const fileName = path.basename(String(localPath || "")) || "附件";
  try {
    if (!isPathInTaskDir(localPath, taskId)) {
      return { ok: false, error: "路径不在任务目录内" };
    }
    const resolvedLocal = path.resolve(localPath);
    const relPath = getRemoteRelPathFromLocal(resolvedLocal);
    const remotePath = mapLocalTaskPathToRemote(resolvedLocal, taskId);
    if (!relPath || !remotePath) {
      return { ok: false, error: "无法映射远端路径" };
    }
    if (!fs.existsSync(MUSE_FS_PUSH_SCRIPT)) {
      return { ok: false, error: "缺少上传脚本 muse-fs-push.py" };
    }
    const pythonBin = resolveMusePythonBin();
    const pushArgs = [
      MUSE_FS_PUSH_SCRIPT,
      "--local", resolvedLocal,
      "--remote", relPath,
      "--max-bytes", String(MEDIA_MAX_BYTES),
      "--timeout", "120",
    ];
    const chunkOverrideRaw = config?.muse_push_chunk_bytes ?? process.env.MUSE_FS_PUSH_CHUNK_BYTES;
    if (chunkOverrideRaw !== undefined && chunkOverrideRaw !== null && String(chunkOverrideRaw).trim() !== "") {
      const parsedChunk = Number(chunkOverrideRaw);
      if (Number.isInteger(parsedChunk) && parsedChunk > 0) {
        pushArgs.push("--chunk-bytes", String(parsedChunk));
      }
    }
    const out = await execFileAsync(
      pythonBin,
      pushArgs,
      { timeout: 130000, maxBuffer: 1024 * 1024, signal: taskSignal },
    );
    const parsed = parseLastJsonLine(out?.stdout);
    if (!parsed || parsed.ok !== true) {
      return { ok: false, error: "上传脚本返回异常结果" };
    }
    log("INFO", `任务 ${taskId} 已同步入站附件到 Muse 远端: ${fileName} (${parsed.bytes}字节, ${parsed.chunks}块)`);
    return { ok: true, remotePath };
  } catch (e) {
    const errMsg = redact(e.stderr || e.message || String(e)).slice(0, 240);
    log("WARN", `任务 ${taskId} 同步入站附件到 Muse 失败: ${fileName} - ${errMsg}`);
    return { ok: false, error: errMsg };
  }
}

// ---------------------------------------------------------------------------
// 任务执行（含总超时包装）
// ---------------------------------------------------------------------------
// 任务总超时 8 分钟：计时起点为 runTask 开始（t0），覆盖 runTaskInner 全流程：
//   媒体处理 → baseline → CLI提交（60s）→ 等待回复（180s）→ 文件回传 → 发送
// 超时可取消卡住的本地子进程/等待并释放队列；回复归属校验、去重、发送失败策略不变
async function runTask(id, account, opts = {}) {
  const exec = async () => {
    // 自动归档：提交 Muse 前必须确保会话已解归档；失败按 failed 处理，
    // 绝不强行 send（归档态 send 会被平台吞消息，2026-10-20 实测）。
    if (config.auto_archive) {
      const unarchived = await ensureSessionUnarchived(id);
      if (!unarchived) {
        const isAuth =
          typeof lastUnarchiveErrorIsAuth === "boolean" && lastUnarchiveErrorIsAuth;
        setFailed(
          id,
          isAuth
            ? "unarchive failed (401 auth expired): Muse 登录态已过期"
            : "unarchive failed: 会话解归档失败，未提交 Muse",
        );
        try {
          await sendNotice(
            account,
            { ...getTask(id), client_id: `wechat-muse:${id}` },
            isAuth
              ? "AI 服务登录已过期，已记录告警待刷新，请稍后再试。"
              : "服务暂时不可用，请稍后重试。",
          );
        } catch {
          /* 通知失败不影响终态 */
        }
        scheduleArchiveAfterIdle(`task ${id} unarchive failed`);
        return;
      }
    }
    const taskController = new AbortController();
    const totalTimeoutId = setTimeout(() => {
      taskController.abort();
      log("ERROR", `任务 ${id} 总超时 ${config.task_total_timeout_ms / 1000}s，强制终止`);
    }, config.task_total_timeout_ms);
    try {
      const taskPromise = runTaskInner(id, account, taskController.signal, opts);
      const timeoutPromise = new Promise((_, reject) => {
        const onAbort = () => reject(new Error("task total timeout"));
        if (taskController.signal.aborted) onAbort();
        else taskController.signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([taskPromise, timeoutPromise]);
      if (taskController.signal.aborted) throw new Error("task total timeout");
    } catch (e) {
      if (e.message === "task total timeout") {
        log("ERROR", `任务 ${id} 总超时，标记为 timeout 并释放队列`);
        try {
          // D2 修复：检查是否已被内层处理，避免双重通知
          // A32 附加：用条件更新防止覆盖已完成任务的 sent 状态
          const updated = setStatusIfNotFinal(id, "timeout");
          if (updated) {
            await sendNotice(
              account,
              { ...getTask(id), client_id: `wechat-muse:${id}` },
              "处理超时，请换个问法或稍后重试。",
            ).catch(() => {});
          }
        } catch (ce) {
          log("WARN", `任务 ${id} 超时清理失败: ${ce.message}`);
        }
      } else {
        throw e;
      }
    } finally {
      clearTimeout(totalTimeoutId);
      // typeof 守卫：测试以 vm 切片方式加载 runTask 时自动归档函数不在其作用域内
      if (typeof scheduleArchiveAfterIdle === "function")
        scheduleArchiveAfterIdle(`task ${id} done`);
    }
  };
  return typeof withSessionLock === "function" ? withSessionLock(exec) : exec();
}

async function runTaskInner(id, account, taskSignal, opts = {}) {
  const row = getTask(id);
  if (!row || row.status !== "received" || taskSignal.aborted) return;
  const targetSessionId = config.weixin_session_id;
  // 延迟测量：各阶段耗时（用户验收要求）
  const t0 = Date.now();
  const tMark = (name) => {
    const t = Date.now();
    log("INFO", `任务 ${id} 计时 ${name}: +${((t - t0) / 1000).toFixed(1)}s`);
    return t;
  };
  setStatus(id, "running");
  const text = row.text ?? "";
  const hasMedia = (row.media_type ?? 0) > 0 && row.media_status === "downloaded";

  if (!text.trim() && !hasMedia) {
    const res = await sendNotice(
      account,
      { ...row, client_id: `wechat-muse:${id}` },
      "暂只支持文字消息，图片/语音/视频/文件暂不处理。",
    );
    setStatusIfNotFinal(id, res); // 通知即本次任务的交付，迟到结果不改终态
    return;
  }

  // 构造给 Muse 的提示词：有媒体用媒体提示词，否则用文字提示词
  let musePrompt;
  let videoFrames = null;
  let videoOverLimit = false;
  let transcription = null;
  if (hasMedia) {
    try {
      const mediaPaths = JSON.parse(row.media_path ?? "[]");
      const mediaInfos = JSON.parse(row.media_info ?? "[]");
      const mediaFiles = mediaPaths.map((p, i) => ({
        type: mediaInfos[i]?.type ?? row.media_type,
        path: p,
        size: mediaInfos[i]?.size ?? 0,
        fileName: mediaInfos[i]?.fileName ?? path.basename(p),
        wechatText: mediaInfos[i]?.wechatText ?? null,
      }));
      const taskDir = path.join(MEDIA_DIR, id);
      // 视频：抽帧
      if (row.media_type === 5 && mediaFiles[0]) {
        const vf = await extractVideoFrames(mediaFiles[0].path, taskDir, taskSignal);
        videoFrames = vf.frames;
        if (vf.overLimit) {
          videoOverLimit = true;
        }
        // 视频音频转写：先用 ffmpeg 提取音轨为 WAV，再 faster-whisper
        try {
          const audioPath = path.join(taskDir, "video_audio.wav");
          await execFileAsync("ffmpeg", [
            "-y", "-i", mediaFiles[0].path,
            "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", audioPath,
          ], { timeout: 60000, signal: taskSignal });
          transcription = await transcribeVoice(audioPath, null, taskSignal);
        } catch (e) {
          log("WARN", `视频音轨提取失败: ${e.message}`);
        }
      }
      // 语音：优先微信服务端转写（media_info.wechatText），无则 faster-whisper
      if (row.media_type === 3 && mediaFiles[0]) {
        transcription = await transcribeVoice(mediaFiles[0].path, mediaFiles[0].wechatText ?? null, taskSignal);
        if (taskSignal.aborted) return;
        if (!transcription) {
          await sendNotice(
            account,
            { ...row, client_id: `wechat-muse:${id}` },
            "语音转写不可用，无法处理这条语音消息。",
          );
          setStatusIfNotFinal(id, "failed", { error: "语音转写不可用" });
          return;
        }
      }
      const isVoiceWithServerText = transcription?.source === "wechat" && mediaFiles.length === 1 && mediaFiles[0].type === 3;
      const syncedMediaFiles = [];
      let syncedVideoFrames = videoFrames ? [] : null;
      const failedMediaNames = [];
      if (!isVoiceWithServerText) {
        for (const mf of mediaFiles) {
          if (taskSignal.aborted) return;
          if (mf.type === 5 && Array.isArray(videoFrames) && videoFrames.length > 0 && mf.size > MEDIA_MAX_BYTES) {
            continue;
          }
          const pushRes = await pushLocalFileToMuse(mf.path, id, taskSignal);
          if (pushRes.ok) {
            syncedMediaFiles.push({ ...mf, path: pushRes.remotePath });
          } else {
            failedMediaNames.push(mf.fileName || path.basename(mf.path));
          }
        }
        if (Array.isArray(videoFrames) && videoFrames.length > 0) {
          for (const vf of videoFrames) {
            if (taskSignal.aborted) return;
            const pushRes = await pushLocalFileToMuse(vf.path, id, taskSignal);
            if (pushRes.ok) {
              syncedVideoFrames.push({ ...vf, path: pushRes.remotePath });
            } else {
              failedMediaNames.push(path.basename(vf.path));
            }
          }
        }
        if (
          failedMediaNames.length > 0 &&
          syncedMediaFiles.length === 0 &&
          (!syncedVideoFrames || syncedVideoFrames.length === 0) &&
          !text?.trim() &&
          !transcription
        ) {
          const syncErr = `附件同步到 Muse 失败(${failedMediaNames.join("、")})`;
          log("ERROR", `任务 ${id} ${syncErr}`);
          try {
            await sendNotice(
              account,
              { ...row, client_id: `wechat-muse:${id}` },
              `附件（${failedMediaNames.join("、")}）同步到 Muse 失败，未能处理，请稍后重试。`,
            );
          } catch (ne) {
            log("WARN", `任务 ${id} 失败通知发送失败: ${ne.message}`);
          }
          setFailed(id, syncErr);
          return;
        }
      } else {
        syncedMediaFiles.push(...mediaFiles);
      }
      musePrompt = buildMediaPrompt(syncedMediaFiles, text, id, syncedVideoFrames, transcription, videoOverLimit, failedMediaNames);
      log("INFO", `任务 ${id} 使用媒体提示词 (已同步=${syncedMediaFiles.length}个, 失败=${failedMediaNames.length}个)`);
    } catch (e) {
      if (taskSignal.aborted) return;
      const errMsg = `附件处理失败：${e.message}。请稍后重试或发送文字消息。`;
      log("ERROR", `任务 ${id} ${errMsg}`);
      try {
        await sendNotice(account, { ...row, client_id: `wechat-muse:${id}` }, errMsg);
      } catch (ne) {
        log("WARN", `任务 ${id} 失败通知发送失败: ${ne.message}`);
      }
      setFailed(id, `媒体处理失败: ${e.message}`);
      return;
    }
  } else {
    // 纯文本任务也建任务目录：Muse 生成的文件必须落在这里才能被回传微信
    fs.mkdirSync(path.join(MEDIA_DIR, id), { recursive: true, mode: 0o700 });
    musePrompt = buildMuseText(text, id);
  }

  // 修复4：个人偏好（用 row.from_user_id，不是未定义的 from）
  try {
    const acctId = account.accountId ?? 'default';
    const prefs = getUserPrefs(acctId, row.from_user_id);
    musePrompt += prefsToPromptFields(prefs);
  } catch (e) {
    log("WARN", `偏好加载失败: ${e.message}`);
  }

  // R2: 媒体处理完成后检查，已超时则不再提交 Muse
  if (taskSignal.aborted) {
    log("WARN", `任务 ${id} 媒体处理后已总超时，不再提交 Muse`);
    return;
  }

  const clientId = `wechat-muse:${id}`;
  db.prepare(
    "UPDATE tasks SET client_id = ?, updated_at = ? WHERE message_id = ?",
  ).run(clientId, Date.now(), id);

  // baseline（发送前 history 最大 seq；失败则任务记 failed 并明确通知用户，不静默黑洞）
  let baseline;
  try {
    baseline = await getMaxSeq(taskSignal, targetSessionId);
  } catch (e) {
    if (taskSignal.aborted) return;
    const isAuth = typeof isAuthGatewayError === "function" && isAuthGatewayError(e);
    setFailed(id, e.message);
    if (typeof sendNotice === "function") {
      await sendNotice(
        account,
        { ...getTask(id), client_id: clientId },
        isAuth
          ? "AI 服务登录已过期，已记录告警待刷新，请稍后再试。"
          : "服务暂时不可用，请稍后重试（或回复「重试」）。",
      ).catch(() => {});
    }
    return;
  }
  if (taskSignal.aborted) return;
  db.prepare(
    "UPDATE tasks SET muse_baseline_seq = ?, spawned_at = ?, updated_at = ? WHERE message_id = ?",
  ).run(baseline, Date.now(), Date.now(), id);
  const t1 = tMark("baseline_done");

  // 提交给 Muse（参数数组，不拼 shell；-- 防 - 开头文本被误解析）
  // 注意：--wait 不能为 0。实测 send --wait 0（发后即忘）CLI 退出太快，
  // 服务端丢弃未处理完的 stream，消息 4/4 丢失且 history 无记录；
  // --wait 8/25 均正常送达。此处用 --wait 30 保活连接确保注册，
  // CLI 若提前拿到回复会直接返回，否则 30s 后由桥接自轮询继续等。
  let cliReply = null;
  try {
    const out = await runMuseCli(
      [
        "send",
        "--thread",
        targetSessionId,
        "--wait",
        "30",
        "--",
        musePrompt,
      ],
      { timeout: 60000, maxBuffer: 10 * 1024 * 1024, signal: taskSignal },
    );
    let streamSid = null;
    let cliNote = null;
    try {
      const parsed = JSON.parse(out.stdout);
      streamSid = parsed?.stream ?? null;
      cliReply = parsed?.reply ?? null;
      cliNote = parsed?.note ?? null;
    } catch {
      /* 非 JSON 按失败处理 */
    }
    if (!out.stdout.trim().startsWith("{") || streamSid === null) {
      throw new Error(`muse-cli 输出非预期 JSON: ${out.stdout.slice(0, 200)}`);
    }
    db.prepare(
      "UPDATE tasks SET muse_stream_sid = ?, updated_at = ? WHERE message_id = ?",
    ).run(String(streamSid), Date.now(), id);
    // 埋点：记录 CLI --wait 是否在限时内找到回复（用于定位 30s 超时原因）
    if (cliReply) {
      log("INFO", `任务 ${id} CLI 在等待期内找到回复`);
    } else {
      log("INFO", `任务 ${id} CLI 等待超时未找到回复: ${cliNote || "无"}`);
    }
    log("INFO", `任务 ${id} 已提交 muse-cli`);
    tMark("cli_send_done");
  } catch (e) {
    if (taskSignal.aborted) return;
    const isAuth = typeof isAuthGatewayError === "function" && isAuthGatewayError(e);
    setFailed(id, `muse-cli send 失败: ${redact(e.stderr || e.message)}`);
    if (typeof sendNotice === "function") {
      await sendNotice(
        account,
        { ...getTask(id), client_id: clientId },
        isAuth
          ? "AI 服务登录已过期，已记录告警待刷新，请稍后再试。"
          : "消息提交失败，请稍后重试（或回复「重试」）。",
      ).catch(() => {});
    }
    return;
  }

  let reply = null;
  if (config.cli_reply_fastpath !== false && cliReply) {
    const cliText = typeof cliReply === "string" ? cliReply : (typeof cliReply.text === "string" ? cliReply.text : "");
    const cliSeq = typeof cliReply === "object" && cliReply !== null && typeof cliReply.seq === "number" ? cliReply.seq : null;
    const marker = markerFor(id);
    const markerIdx = cliText.lastIndexOf(marker);
    if (cliText && (cliSeq === null || cliSeq > baseline) && markerIdx >= 0) {
      const stripped = cliText.slice(0, markerIdx).trim();
      const claimsFile = stripped.includes("生成文件：");
      const validFiles = !claimsFile || extractReturnedFilePath(cliText, id).length > 0;
      if (stripped && validFiles) {
        reply = { ok: true, text: stripped, via: "cli-reply" };
      }
    }
  }
  if (!reply) {
    reply = await waitForReply(id, baseline, taskSignal, targetSessionId);
  }
  const t3 = tMark("reply_found");
  // R1/D1: 总超时后后台任务必须停止，不能再发送或修改状态
  if (taskSignal.aborted) {
    log("WARN", `任务 ${id} 已总超时，停止后续处理（不发送、不改状态）`);
    return;
  }
  if (reply.stopped) {
    log("WARN", `任务 ${id} 等待被中断，保持 running 待重启恢复`);
    return;
  }
  if (reply.authExpired) {
    setFailed(id, "history 查询返回 401，Muse 登录态已过期");
    if (typeof sendNotice === "function") {
      await sendNotice(
        account,
        { ...getTask(id), client_id: clientId },
        "AI 服务登录已过期，已记录告警待刷新，请稍后再试。",
      ).catch(() => {});
    }
    return;
  }
  if (reply.unknown) {
    setStatusIfNotFinal(id, "unknown", { error: "history 查询持续失败，无法判定" });
    return;
  }
  if (reply.timeout) {
    const updated = setStatusIfNotFinal(id, "timeout");
    if (!updated || taskSignal.aborted) return;
    // 超时后迟到的回复不再被认领：baseline 推到当前 max seq
    db.prepare(
      "UPDATE tasks SET muse_baseline_seq = ?, updated_at = ? WHERE message_id = ?",
    ).run(reply.maxSeq ?? baseline, Date.now(), id);
    await sendNotice(
      account,
      { ...getTask(id), client_id: clientId },
      "处理超时，请换个问法或稍后重试。",
    );
    return;
  }
  db.prepare(
    "UPDATE tasks SET reply_text = ?, status = ?, updated_at = ? WHERE message_id = ?",
  ).run(reply.text, "replied", Date.now(), id);
  try { opts?.onReplyFound?.(); } catch { /* ignore */ }
  log(
    "INFO",
    `任务 ${id} 取得最终回复 (via=${reply.via}, ${reply.text.length}字)`,
  );
  // 附件任务：检查 Muse 是否生成/修改了文件需要回传
  // 注意：修改指令可能是纯文字消息（media_type=0），但 Muse 生成了文件；
  // 因此不以 media_type 为 gate，改为直接检查回复中的"生成文件："路径。
  // 路径归属由 extractReturnedFilePath + isPathInTaskDir 校验（必须在当前任务目录内）。
  // 文件结果跟踪：ok / failed / unknown（网络错误→unknown，复用 isNetworkError）
  // R1: 总超时后跳过文件回传，避免后台迟发
  if (taskSignal.aborted) {
    log("WARN", `任务 ${id} 已总超时，跳过文件回传`);
    return;
  }
  const fileResults = [];
  const recordFiles = () => db.prepare("UPDATE tasks SET file_send_results = ?, updated_at = ? WHERE message_id = ?")
    .run(JSON.stringify(fileResults), Date.now(), id);
  recordFiles();
  {
    const claimedFiles = [];
    for (const m of (reply.text ?? "").matchAll(/生成文件：([^\s"'<>\n]+)/g)) {
      if (m[1] && !claimedFiles.includes(m[1])) claimedFiles.push(m[1]);
    }
    if (claimedFiles.length > 0 && typeof pullRemoteFileFromMuse === "function") {
      for (const fp of claimedFiles) {
        if (taskSignal.aborted) break;
        const localFp =
          typeof mapRemotePathToLocalTaskPath === "function"
            ? mapRemotePathToLocalTaskPath(fp, id)
            : fp;
        if (localFp && !fs.existsSync(localFp) && typeof isPathInTaskDir === "function" && isPathInTaskDir(localFp, id)) {
          await pullRemoteFileFromMuse(localFp, id, taskSignal);
        }
      }
    }
    const returnedFiles = extractReturnedFilePath(reply.text, id);
    const returnedResolved = new Set(returnedFiles.map((p) => path.resolve(p)));
    const missingFiles = claimedFiles.filter((p) => {
      const localFp =
        typeof mapRemotePathToLocalTaskPath === "function"
          ? mapRemotePathToLocalTaskPath(p, id)
          : p;
      return !localFp || !returnedResolved.has(path.resolve(localFp));
    });
    const mentionedPaths =
      typeof extractMentionedTaskPaths === "function"
        ? extractMentionedTaskPaths(reply.text, id)
        : returnedFiles;
    const hasBodyText = typeof cleanReplyForWechat === "function"
      ? Boolean(cleanReplyForWechat(reply.text, id, mentionedPaths))
      : false;
    const mediaCaption = hasBodyText ? "" : "文件已生成。";
    if (returnedFiles.length > 0) {
      log("INFO", `任务 ${id} 检测到 ${returnedFiles.length} 个回传文件`);
      const row = getTask(id);
      for (const fp of returnedFiles) {
        // R1: 每个文件迭代开始检查，中止则 break（在途的本次发送按实际响应记账，不盲重试）
        if (taskSignal.aborted) {
          log("WARN", `任务 ${id} 文件循环中检测到总超时，停止后续文件`);
          break;
        }
        const result = { file: path.basename(fp), status: "pending" };
        fileResults.push(result);
        recordFiles();
        try {
          // 判断文件类型：图片用图片发送，其他用文件发送
          const ext = path.extname(fp).toLowerCase();
          const isImage = [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext);
          await sendMediaReply(
            account,
            row.from_user_id,
            row.context_token,
            id,
            fp,
            isImage ? 2 : 4,
            mediaCaption,
            taskSignal,
          );
          result.status = "ok";
        } catch (e) {
          const st = isNetworkError(e) ? "unknown" : "failed";
          log("ERROR", `任务 ${id} 文件回传${st === "unknown" ? "结果未知" : "失败"}: ${path.basename(fp)} - ${redact(e.message)}`);
          result.status = st;
          result.error = redact(e.message).slice(0, 200);
        }
        recordFiles();
      }
    }
    if (missingFiles.length > 0) {
      const missingNames = missingFiles.map((fp) => path.basename(fp) || "未命名文件");
      log("WARN", `任务 ${id} 回复声称生成文件但桥端本地未找到(${missingNames.length}个): ${missingNames.join("、")}`);
      for (const name of missingNames) {
        fileResults.push({
          file: name,
          status: "failed",
          reason: "missing",
          error: "桥端本地未找到该文件",
        });
      }
      recordFiles();
    }
  }
  // R1: 发送文字前再次检查（文件回传循环可能耗时）
  if (taskSignal.aborted) {
    log("WARN", `任务 ${id} 已总超时，跳过文字发送`);
    return;
  }
  // P2 修复：sendReply 返回结果不设终态，调用方结合文件结果统一决定最终状态
  const textResult = await sendReply(account, getTask(id), taskSignal, fileResults);
  if (taskSignal.aborted) return;
  const outcome = deliveryOutcome(textResult, fileResults);
  if (outcome) {
    db.prepare("UPDATE tasks SET send_receipt = ?, updated_at = ? WHERE message_id = ?")
      .run(outcome, Date.now(), id);
    const errors = fileResults.filter(r => r.status !== "ok").map(r => `${r.file}: ${r.status}`).join("、");
    setStatusIfNotFinal(id, outcome, errors ? { error: `附件交付: ${errors}` } : outcome === "unknown" ? { error: "交付结果不明确，不自动重发" } : {});
  }
  // 文件结果影响最终状态：不能仅因文字成功就记为完成
  const failedUploadFiles = fileResults.filter((r) => r.status === "failed" && r.reason !== "missing");
  const unnotifiedMissing = textResult === "sent" ? [] : fileResults.filter((r) => r.reason === "missing");
  const noticeFiles = [...failedUploadFiles, ...unnotifiedMissing];
  // P2：统一收尾决定最终 status
  // 优先级：timeout（已由外层处理）> 文件失败 > 文字失败 > 全部成功
  if (noticeFiles.length > 0) {
    const names = noticeFiles.map((r) => r.file).join("、");
    const errmsg = `文件回传失败: ${names}`;
    // 条件更新，防止覆盖已标记的 timeout
    log("ERROR", `任务 ${id} ${errmsg}`);
    // 明确告知用户文字已发但文件未发出（措辞按实际状态，不假称全部成功）
    try {
      const textNote = textResult === "sent" ? "文字回复已发送，但" : "";
      await sendNotice(
        account,
        { ...getTask(id), client_id: `wechat-muse:${id}` },
        `${textNote}以下文件未能发出：${names}。请确认后再请求处理。`,
      );
    } catch (ne) {
      log("WARN", `任务 ${id} 文件失败通知发送失败: ${ne.message}`);
    }
  }
  const total = ((Date.now() - t0) / 1000).toFixed(1);
  log("INFO", `任务 ${id} 全程耗时: ${total}s (入库→baseline→CLI→回复→发送)`);
}

async function handleMessage(msg, account) {
  // D1: 去重键只能是原始消息 ID（字符串）；绝不用文本/context_token 代替
  const id = msg.message_id_str ?? msg.item_list?.[0]?.msg_id ?? null;
  if (!id || typeof id !== "string") {
    log("WARN", "收到无原始消息 ID 的消息，跳过");
    return;
  }
  const from = msg.from_user_id ?? "";
  if (from !== config.ilink_user_id) {
    log("INFO", `忽略非绑定用户消息 from=${from.slice(0, 12)}…`);
    return;
  }
  const text = sdkInbound.bodyFromItemList(msg.item_list);
  const contextToken = msg.context_token ?? null;
  // CR-06: context_token 加入脱敏表（纵深防御；数组设上限防长期运行膨胀）
  if (contextToken && secrets.length < 200) secrets.push(contextToken);
  // 附件检测：从 item_list 提取媒体项
  const mediaItems = extractMediaItems(msg.item_list);
  const hasMedia = mediaItems.length > 0;
  const now = Date.now();
  const trimmed = text.trim();
  const accountId = account.accountId ?? 'default';
  const commandKind = /^(?:最近文件$|找文件\s|再发文件\s|把(?:昨天|今天)|提醒|取消提醒\s|取消待办\s|待办|todo\s|完成\s|偏好|重试(?:最近失败任务)?$|\/新对话(?:\s+清空)?$)/i.test(trimmed) ? 'daily' : null;
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO tasks(message_id, status, from_user_id, text, context_token, created_at, updated_at, account_id, command_kind)
     VALUES (?, 'received', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, from, text, contextToken, now, now, accountId, commandKind);
  if (r.changes === 0) {
    log("INFO", `重复消息，已跳过 message_id=${id}`);
    return;
  }
  if (typeof markInboundActivity === "function") markInboundActivity(now);
  log("INFO", `收到消息 message_id=${id} 文本长度=${text.length} 媒体数=${mediaItems.length}`);

  // 持久化最新 context_token（用于提醒）
  if (contextToken) saveUserContext(accountId, from, contextToken);

  // ===== 修复3：先处理取消类命令，避免与到期补送竞态 =====
  const cancelRemMatch0 = trimmed.match(/^取消提醒\s+(\d+)$/);
  if (cancelRemMatch0) {
    const ok = cancelReminder(accountId, from, parseInt(cancelRemMatch0[1]));
    const reply = ok ? `已取消 ${cancelRemMatch0[1]} 号提醒。` : `没找到 ${cancelRemMatch0[1]} 号提醒。`;
    const res = await sendTextDirect(account, from, contextToken, id, 'cancel-reminder', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }
  const cancelTodoMatch0 = trimmed.match(/^取消待办\s+(\d+)$/);
  if (cancelTodoMatch0) {
    const ok = cancelTodo(accountId, from, parseInt(cancelTodoMatch0[1]));
    const reply = ok ? `已取消 ${cancelTodoMatch0[1]} 号待办。` : `没找到 ${cancelTodoMatch0[1]} 号待办。`;
    const res = await sendTextDirect(account, from, contextToken, id, 'cancel-todo', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // ===== 修复3/②：补送到期提醒（条件 claim） =====
  // 注意：取消类已在上面处理，避免竞态
  try {
    const overdue = getOverdueReminders(accountId, from);
    if (overdue.length > 0 && contextToken) {
      for (const rem of overdue) {
        // ②修复：条件 claim，防并发
        const claimed = db.prepare(
          `UPDATE reminders SET status = 'sending'
           WHERE id = ? AND status IN ('pending', 'waiting_context')
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`
        ).run(rem.id, Date.now());
        if (claimed.changes !== 1) continue;

        const testMark = rem.is_test ? '[测试] ' : '';
        const text = `${testMark}提醒时间到：${rem.text}`;
        const clientId = `${id}:reminder:${rem.id}`;
        const res = await sendOnce(account, from, text, contextToken, clientId, id);
        if (res === 'sent') {
          markReminderSent(rem.id);
        } else if (res === 'failed') {
          markReminderFailed(rem.id, false);
        } else {
          markReminderFailed(rem.id, true);
        }
      }
    }
    // ②修复：unknown 状态说明（只发一次，保留 unknown）
    const unknowns = getUnknownRemindersNeedingNotice(accountId, from);
    if (unknowns.length > 0 && contextToken) {
      for (const rem of unknowns) {
        const text = `之前有个提醒可能已发送（网络不确定）：${rem.text}。如需重设请告诉我。`;
        const clientId = `${id}:reminder-unknown:${rem.id}`;
        const result = await sendOnce(account, from, text, contextToken, clientId, id);
        // 标记已通知，保留 unknown 状态
        if (result !== 'failed') db.prepare(`UPDATE reminders SET unknown_noticed = 1 WHERE id = ?`).run(rem.id);
      }
    }
  } catch (e) {
    log("WARN", `补送提醒失败`);
  }

  // ===== 资料找回命令 =====
  if (trimmed === '最近文件') {
    const files = listRecentFiles(accountId, from, 10);
    const reply = files.length
      ? `最近的文件：\n${formatFileList(files)}\n\n回复"再发文件 编号"可重新发送。`
      : "你还没有收发过文件。";
    const res = await sendTextDirect(account, from, contextToken, id, 'list-files', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  const searchMatch = trimmed.match(/^找文件\s+(.+)$/);
  if (searchMatch) {
    const keyword = searchMatch[1].trim();
    if (!keyword) {
      const reply = "请告诉我要找什么文件，例如：找文件 报告";
      const res = await sendTextDirect(account, from, contextToken, id, 'search-files', reply);
      setStatus(id, res);
      return;
    }
    const files = searchFiles(accountId, from, keyword, 10);
    const reply = files.length
      ? `找到 ${files.length} 个相关文件：\n${formatFileList(files)}\n\n回复"再发文件 编号"可重新发送。`
      : `没找到包含"${keyword}"的文件。试试"最近文件"看看。`;
    const res = await sendTextDirect(account, from, contextToken, id, 'search-files', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // 修复7：口语 "把昨天那份表格再发我" / "把今天的图片再发我"
  const oralMatch = trimmed.match(/^把(昨天|今天)的?(.+?)(再发我|发我|重发)$/);
  if (oralMatch) {
    const dateDesc = oralMatch[1];
    const typeDesc = oralMatch[2].trim().replace(/^(?:那份|这份|那个|这个|一份|的)/, '');
    // 类型映射到扩展名
    const typeMap = {
      '表格': ['.xlsx', '.xls', '.csv'],
      '文档': ['.docx', '.doc', '.pdf', '.txt'],
      '图片': ['.jpg', '.jpeg', '.png', '.gif'],
      '视频': ['.mp4', '.mov'],
    };
    const exts = typeMap[typeDesc];
    if (!exts) {
      const reply = `我理解你要找${dateDesc}的${typeDesc}，但我只支持表格/文档/图片/视频。试试"找文件 关键词"。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'oral-search', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    const files = searchFilesByDateAndType(accountId, from, dateDesc, exts, 10);
    if (files.length === 0) {
      const reply = `没找到${dateDesc}的${typeDesc}文件。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'oral-search', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    if (files.length === 1) {
      // 唯一匹配：直接发送
      const f = files[0];
      const full = getFileByShortId(accountId, from, f.short_id);
      const safePath = verifyFilePath(full.file_path, accountId, from, full.original_task_id);
      if (!safePath) {
        const reply = `文件"${f.file_name}"已不存在，无法发送。`;
        const res = await sendTextDirect(account, from, contextToken, id, 'oral-resend', reply);
        setStatus(id, res, { reply_text: reply });
        return;
      }
      try {
        const taskSignal = AbortSignal.timeout(8 * 60 * 1000);
        await sendMediaReply(account, from, contextToken, id, safePath, 0, `按你的要求重新发送：${f.file_name}`, taskSignal, full.original_task_id);
        db.prepare(`UPDATE tasks SET file_send_results = ?, send_receipt = ? WHERE message_id = ?`)
          .run(JSON.stringify([{name:f.file_name,status:'sent',at:Date.now()}]),'file:sent',id);
        setStatus(id, 'sent');
      } catch (e) {
        const status = isNetworkError(e) ? 'unknown' : 'failed';
        db.prepare(`UPDATE tasks SET file_send_results = ?, send_receipt = ? WHERE message_id = ?`)
          .run(JSON.stringify([{name:f.file_name,status,at:Date.now()}]),`file:${status}`,id);
        const reply = `发送失败，请稍后重试。`;
        if (status === 'failed') await sendTextDirect(account, from, contextToken, id, 'oral-resend-fail', reply);
        setStatus(id, status);
      }
      return;
    }
    // 修复7：不唯一 → 列候选，不猜
    const reply = `找到 ${files.length} 个${dateDesc}的${typeDesc}，请指定编号：\n${formatFileList(files)}`;
    const res = await sendTextDirect(account, from, contextToken, id, 'oral-candidates', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  const resendMatch = trimmed.match(/^再发文件\s+(\d+)$/);
  if (resendMatch) {
    const shortId = resendMatch[1];
    const file = getFileByShortId(accountId, from, shortId);
    if (!file) {
      const reply = `没找到编号为 ${shortId} 的文件。回复"最近文件"查看列表。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'resend-notfound', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    // 修复6：带归属验证
    const safePath = verifyFilePath(file.file_path, accountId, from, file.original_task_id);
    if (!safePath) {
      const reply = `文件"${file.file_name}"已不存在或已过期，无法重新发送。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'resend-expired', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    try {
      const taskSignal = AbortSignal.timeout(8 * 60 * 1000);
      await sendMediaReply(account, from, contextToken, id, safePath, 0, `重新发送：${file.file_name}`, taskSignal, file.original_task_id);
      db.prepare(`UPDATE tasks SET file_send_results = ?, send_receipt = ? WHERE message_id = ?`)
        .run(JSON.stringify([{name:file.file_name,status:'sent',at:Date.now()}]),'file:sent',id);
      // 修复6：重发成功不重复索引（已存在）
      setStatus(id, 'sent');
    } catch (e) {
      const status = isNetworkError(e) ? 'unknown' : 'failed';
      db.prepare(`UPDATE tasks SET file_send_results = ?, send_receipt = ? WHERE message_id = ?`)
        .run(JSON.stringify([{name:file.file_name,status,at:Date.now()}]),`file:${status}`,id);
      // 修复5：自然语言，不漏路径
      const reply = `重新发送失败，请稍后重试。`;
      if (status === 'failed') await sendTextDirect(account, from, contextToken, id, 'resend-fail', reply);
      setStatus(id, status);
    }
    return;
  }

  // ===== 提醒命令（修复1：needClarify 时不落库） =====
  const remindMatch = trimmed.match(/^(?:提醒我|提醒)\s*(.*)$/);
  if (remindMatch) {
    const rest = remindMatch[1].trim();
    const timePatterns = [
      /^(\d+\s*分钟后)(.+)/, /^(\d+\s*小时后)(.+)/,
      /^((?:明天|今天)\s*(?:上午|下午|晚上)?\s*\d{1,2}\s*点(?:\s*\d{1,2}\s*分?)?)(.+)/,
      /^(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})(.+)/,
    ];
    let timeStr = null, content = null;
    for (const pat of timePatterns) {
      const m = rest.match(pat);
      if (m) { timeStr = m[1].trim(); content = m[2].trim(); break; }
    }
    if (!timeStr || !content) {
      const reply = "请这样说：提醒我 10分钟后 开会\n或：提醒我 明天上午9点 交报告";
      const res = await sendTextDirect(account, from, contextToken, id, 'remind-help', reply);
      setStatus(id, res);
      return;
    }
    const parsed = parseReminderTime(timeStr);
    if (!parsed) {
      const reply = `没理解时间"${timeStr}"，请换个说法，例如"10分钟后"或"明天下午3点"。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'remind-parse-fail', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    // 修复1：过去时间拒绝
    if (parsed.isPast) {
      const reply = `这个时间已经过去了，请说一个未来的时间。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'remind-past', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    // 修复1：needClarify 时直接澄清，不落库
    if (parsed.needClarify) {
      const timeDesc = new Date(parsed.timestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      const reply = `你说的是${timeDesc}吗？请明确上午/下午，例如"明天下午3点"，我再帮你设置。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'remind-clarify', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    const rid = createReminder(accountId, from, content, parsed.timestamp, contextToken);
    const timeDesc = new Date(parsed.timestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const reply = `好的，已设置提醒（${rid}号）：\n${content}\n时间：${timeDesc}`;
    const res = await sendTextDirect(account, from, contextToken, id, 'remind-created', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // 待办命令
  const todoMatch = trimmed.match(/^(?:待办|todo)\s+(.+)$/i);
  if (todoMatch) {
    const content = todoMatch[1].trim();
    if (!content) {
      const res = await sendTextDirect(account, from, contextToken, id, 'todo-help', "请告诉我待办内容，例如：待办 买牛奶");
      setStatus(id, res);
      return;
    }
    const tid = createTodo(accountId, from, content);
    const reply = `已记录待办（${tid}号）：${content}\n\n完成后回复"完成 ${tid}"，取消回复"取消待办 ${tid}"。`;
    const res = await sendTextDirect(account, from, contextToken, id, 'todo-created', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  if (trimmed === '提醒列表') {
    const rems = listReminders(accountId, from);
    const reply = rems.length
      ? `待发送的提醒：\n` + rems.map(r => {
          const t = new Date(r.remind_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
          const test = r.is_test ? '[测试]' : '';
          const st = r.status === 'unknown' ? '(可能已发送)' : r.status === 'waiting_context' ? '(等待发送)' : '';
          return `${r.id}. ${test}${r.text}（${t}）${st}`;
        }).join('\n') + `\n\n回复"取消提醒 编号"可取消。`
      : "没有待发送的提醒。";
    const res = await sendTextDirect(account, from, contextToken, id, 'list-reminders', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }
  if (trimmed === '待办列表') {
    const todos = listTodos(accountId, from);
    const reply = todos.length
      ? `待办事项：\n` + todos.map(t => `${t.id}. ${t.text}`).join('\n') + `\n\n回复"完成 编号"标记完成，"取消待办 编号"取消。`
      : "没有待办事项。";
    const res = await sendTextDirect(account, from, contextToken, id, 'list-todos', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  const doneMatch = trimmed.match(/^完成\s+(\d+)$/);
  if (doneMatch) {
    const ok = completeTodo(accountId, from, parseInt(doneMatch[1]));
    const reply = ok ? `好的，第 ${doneMatch[1]} 号待办已完成。` : `没找到 ${doneMatch[1]} 号待办。`;
    const res = await sendTextDirect(account, from, contextToken, id, 'complete-todo', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // ===== 修复8：重试最近失败任务 =====
  if (trimmed === '重试最近失败任务' || trimmed === '重试') {
    const lastFailed = getLastFailedTask(accountId, from);
    if (!lastFailed) {
      const reply = "没有可重试的失败任务。";
      const res = await sendTextDirect(account, from, contextToken, id, 'retry-none', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    const newId = `${id}:retry`;
    const result = await retryFailedTask(account, from, contextToken, newId, lastFailed.message_id);
    if (!result.ok) {
      const res = await sendTextDirect(account, from, contextToken, id, 'retry-fail', result.reason);
      setStatus(id, res, { reply_text: result.reason });
      return;
    }
    const progress = new ProgressNotifier(account, from, contextToken, result.newId);
    const typing = typeof startTypingSession === "function"
      ? await startTypingSession(account, from, contextToken)
      : { active: false, stop() {} };
    try {
      const reply = `正在重试上次失败的任务。`;
      const res = await sendTextDirect(account, from, contextToken, id, 'retry-created', reply);
      setStatus(id, res, { reply_text: reply });
      progress.start(typing.active ? (config.progress_first_delay_ms ?? 60000) : 10000);
      await runTask(result.newId, account, { onReplyFound: () => progress.stop() });
    } finally {
      typing.stop();
      progress.stop();
      retryInProgress.delete(lastFailed.message_id);
    }
    return;
  }

  // ===== 个人偏好命令（修复4：完整 output_format） =====
  if (trimmed === '偏好查看') {
    const p = getUserPrefs(accountId, from);
    const brevityDesc = { brief: '简短', normal: '标准', detailed: '详细' }[p.brevity];
    const formatDesc = p.output_format ? { text: '纯文本', markdown: 'Markdown', list: '列表' }[p.output_format] : '未设置';
    const indexDesc = p.index_retention ? '开（会索引收发的文件）' : '关（不再索引新文件，已有保留）';
    const reply = `你的偏好设置：\n回复风格：${brevityDesc}\n输出格式：${formatDesc}\n微信桥资料索引保留：${indexDesc}\n\n修改方法：\n- 偏好 简短 / 偏好 详细 / 偏好 标准\n- 偏好 纯文本 / 偏好 Markdown / 偏好 列表\n- 偏好 索引开 / 偏好 索引关`;
    const res = await sendTextDirect(account, from, contextToken, id, 'prefs-view', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }
  const prefMatch = trimmed.match(/^偏好\s+(简短|详细|标准|纯文本|Markdown|列表|索引开|索引关)$/);
  if (prefMatch) {
    const opt = prefMatch[1];
    let ok = false, desc = '';
    if (opt === '简短') { ok = setUserPref(accountId, from, 'brevity', 'brief'); desc = '回复风格已设为简短'; }
    else if (opt === '详细') { ok = setUserPref(accountId, from, 'brevity', 'detailed'); desc = '回复风格已设为详细'; }
    else if (opt === '标准') { ok = setUserPref(accountId, from, 'brevity', 'normal'); desc = '回复风格已设为标准'; }
    else if (opt === '纯文本') { ok = setUserPref(accountId, from, 'output_format', 'text'); desc = '输出格式已设为纯文本'; }
    else if (opt === 'Markdown') { ok = setUserPref(accountId, from, 'output_format', 'markdown'); desc = '输出格式已设为 Markdown'; }
    else if (opt === '列表') { ok = setUserPref(accountId, from, 'output_format', 'list'); desc = '输出格式已设为列表'; }
    else if (opt === '索引开') { ok = setUserPref(accountId, from, 'index_retention', 1); desc = '微信桥资料索引已开启'; }
    else if (opt === '索引关') { ok = setUserPref(accountId, from, 'index_retention', 0); desc = '微信桥资料索引已关闭，不再索引新文件（已有索引保留，不删除）'; }
    const reply = ok ? desc : '设置失败，请重试。';
    const res = await sendTextDirect(account, from, contextToken, id, 'prefs-set', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // ===== 手动新对话指令（/新对话 或 /新对话 清空） =====
  const newSessionMatch = trimmed.match(/^\/新对话(?:\s+(清空))?$/);
  if (newSessionMatch) {
    const carryMemory = !newSessionMatch[1];
    if (typeof rotateSession !== "function") {
      const reply = "当前运行环境不支持手动切换新对话。";
      const res = await sendTextDirect(account, from, contextToken, id, 'new-session-unsupported', reply);
      setStatus(id, res, { reply_text: reply });
      return;
    }
    const typing = typeof startTypingSession === "function"
      ? await startTypingSession(account, from, contextToken)
      : { active: false, stop() {} };
    let rot;
    try {
      await sendTextDirect(
        account,
        from,
        contextToken,
        id,
        'new-session-start',
        carryMemory ? "正在整理长期记忆并切换新对话，请稍候…" : "正在开启全新对话，请稍候…",
      );
      rot = await rotateSession({
        mode: "manual",
        carryMemory,
        reason: carryMemory ? "manual /新对话" : "manual /新对话 清空",
      });
    } finally {
      typing.stop();
    }
    const reply = rot?.ok
      ? (carryMemory
          ? "已开启新对话，长期偏好与背景记忆已延续。"
          : "已开启全新对话（未带入旧对话记忆）。")
      : "切换新对话失败，已保留原对话不受影响，请稍后重试。";
    const res = await sendTextDirect(account, from, contextToken, id, 'new-session-done', reply);
    setStatus(id, res, { reply_text: reply });
    return;
  }

  // ===== 长任务进度通知（修复9）+ 微信原生 typing =====
  const progress = new ProgressNotifier(account, from, contextToken, id);
  const typing = typeof startTypingSession === "function"
    ? await startTypingSession(account, from, contextToken)
    : { active: false, stop() {} };
  progress.start(typing.active ? (config.progress_first_delay_ms ?? 60000) : 10000);
  try {
    // 有媒体：先下载，再执行任务（进度覆盖下载阶段）
    if (hasMedia) {
      setStatus(id, "received", { media_status: "pending" });
      try {
        const downloaded = await downloadMedia(id, mediaItems, account);
        const primaryType = downloaded[0]?.type ?? 0;
        setStatus(id, "received", {
          media_type: primaryType,
          media_path: JSON.stringify(downloaded.map((d) => d.path)),
          media_info: JSON.stringify(downloaded.map((d) => ({
            type: d.type, fileName: d.fileName, size: d.size,
            wechatText: d.wechatText ?? null,
          }))),
          media_status: "downloaded",
        });
        log("INFO", `任务 ${id} 媒体下载完成，共 ${downloaded.length} 个`);
        // 资料找回：索引收到的文件（含 original_task_id，尊重索引开关）
        try {
          const taskFrom = getTask(id)?.from_user_id ?? from;
          const acctId = account.accountId ?? 'default';
          if (shouldIndexFile(acctId, taskFrom)) {
            for (const d of downloaded) {
              if (d.path && d.fileName) {
                indexFile(acctId, taskFrom, d.fileName, d.path, 'inbound', id);
              }
            }
          }
        } catch (e) {
          log("WARN", `文件索引失败: ${e.message}`);
        }
      } catch (e) {
        setStatus(id, "failed", {
          media_status: "failed",
          error: `媒体下载失败`,
        });
        // 固定自然语言，不漏 e.message 路径
        await sendNotice(
          account,
          { ...getTask(id), client_id: `wechat-muse:${id}` },
          `附件下载失败，请重试。`,
        );
        return;
      }
    }
    await runTask(id, account, { onReplyFound: () => progress.stop() });
  } finally {
    typing.stop();
    progress.stop(); // 终态后不再发送通知
  }
}

// ---------------------------------------------------------------------------
// 启动恢复（DESIGN.md §7）
// ---------------------------------------------------------------------------
async function recoverOnStartup(account) {
  const rows = db
    .prepare(
      `SELECT * FROM tasks WHERE status IN ('received','running','replied') ORDER BY created_at`,
    )
    .all();
  if (!rows.length) {
    log("INFO", "无需要恢复的中间态任务");
    return;
  }
  log("INFO", `启动恢复：${rows.length} 个中间态任务`);
  for (const row of rows) {
    if (stopping) break;
    if (row.account_id && row.account_id !== account.accountId) continue;
    try {
      if (row.status === "received") {
        if (row.command_kind) {
          setStatus(row.message_id,'unknown',{error:'重启时命令执行进度不明确，请先查看列表或偏好；不自动重复操作。'});
          continue;
        }
        // 媒体任务：检查是否已下载完成
        if ((row.media_type ?? 0) > 0 && row.media_status !== "downloaded") {
          // 下载未完成且原始消息已丢失，无法恢复
          setStatus(row.message_id, "failed", {
            error: "重启时媒体未下载完成，原始消息已丢失，无法恢复",
          });
          log("WARN", `恢复 received→媒体未下载，标记失败 ${row.message_id}`);
        } else {
          log("INFO", `恢复 received→重跑 ${row.message_id}`);
          await runTask(row.message_id, account);
        }
      } else {
        // A crash can occur after the gateway accepted a segment/file but before
        // the local receipt commit. Gateway client-id dedup has not been verified.
        // Preserve any output/receipts and require confirmation instead of replay.
        if (row.status === "running") {
          const events = await getHistoryRaw(50).catch(() => null);
          const marked = events ? findMarkedReply(events, row.muse_baseline_seq ?? 0, row.message_id) : null;
          if (marked) db.prepare("UPDATE tasks SET reply_text = ?, updated_at = ? WHERE message_id = ?")
            .run(stripMarker(marked.text, row.message_id), Date.now(), row.message_id);
        }
        setStatusIfNotFinal(row.message_id, "unknown", { error: "重启时发送进度不明确，保留结果与回执，不自动重发" });
      }
    } catch (e) {
      log("ERROR", `恢复任务 ${row.message_id} 异常: ${redact(e.message)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------
let stopping = false;
const loopAbort = new AbortController();
/* ===== 修复2：后台提醒调度器（单进程防重入） ===== */
let schedulerTimer = null;

function startReminderScheduler(account) {
  if (schedulerTimer) return; // 防重入
  recoverRemindersOnStartup();
  schedulerTimer = setInterval(async () => {
    if (stopping || reminderSchedulerRunning) return;
    reminderSchedulerRunning = true;
    try {
      const due = getDueReminders(account.accountId ?? 'default');
      for (const rem of due) {
        if (stopping) break;
        // ②修复：条件 UPDATE claim，检查 changes=1 防并发重复
        const claimed = db.prepare(
          `UPDATE reminders SET status = 'sending' WHERE id = ? AND status = 'pending'`
        ).run(rem.id);
        if (claimed.changes !== 1) continue; // 已被其他进程认领
        const token = getUserContext(rem.account_id, rem.sender_id);
        if (!token) {
          db.prepare(`UPDATE reminders SET status = 'waiting_context' WHERE id = ?`)
            .run(rem.id);
          continue;
        }
        const testMark = rem.is_test ? '[测试] ' : '';
        const text = `${testMark}提醒时间到：${rem.text}`;
        const clientId = `reminder:${rem.id}:${Date.now()}`;
        try {
          const res = await sendOnce(account, rem.sender_id, text, token, clientId, `reminder-${rem.id}`);
          if (res === 'sent') markReminderSent(rem.id);
          else if (res === 'failed') markReminderFailed(rem.id, false);
          else markReminderFailed(rem.id, true);
        } catch (e) {
          markReminderFailed(rem.id, true);
        }
      }
    } finally {
      reminderSchedulerRunning = false;
    }
  }, 30000);
  log("INFO", "提醒后台调度器已启动（30s 间隔）");
}

// ---------------------------------------------------------------------------
// 认证保活（空闲防过期，0 VM 唤醒）与微信会话健康状态
// ---------------------------------------------------------------------------
let authKeepaliveTimer = null;
let authKeepaliveInitTimer = null;
let authKeepaliveRunning = false;
let lastAuthKeepaliveState = null;
let lastWechatHealthStatus = null;

function resolveAuthKeepaliveScript() {
  const candidates = [
    MUSE_AUTH_KEEPALIVE_SCRIPT,
    path.resolve(BRIDGE_DIR, "..", "..", "muse-auth-keepalive.py"),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function writeWechatHealth(status, accountId, extra = {}) {
  try {
    if (status === "ok" && lastWechatHealthStatus === "ok") return;
    lastWechatHealthStatus = status;
    const payload = {
      status,
      account_id: accountId || "default",
      profile: PROFILE,
      updated_at: Date.now(),
      ...extra,
    };
    if (typeof atomicWriteFile === "function") {
      atomicWriteFile(WECHAT_HEALTH_PATH, JSON.stringify(payload, null, 2) + "\n", 0o600);
    } else {
      fs.mkdirSync(path.dirname(WECHAT_HEALTH_PATH), { recursive: true, mode: 0o700 });
      fs.writeFileSync(WECHAT_HEALTH_PATH, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    }
  } catch (e) {
    log("WARN", `写入微信健康状态失败: ${redact(e.message)}`);
  }
}

async function runMuseAuthKeepalive({ force = false, reason = "scheduled" } = {}) {
  if (stopping || authKeepaliveRunning) return { ok: true, skipped: true, reason: "busy" };
  if (config?.auth_keepalive_enabled === false) return { ok: true, skipped: true, reason: "disabled" };
  const scriptPath = resolveAuthKeepaliveScript();
  if (!scriptPath) return { ok: true, skipped: true, reason: "missing_script" };

  authKeepaliveRunning = true;
  try {
    const minIntervalSec = Math.max(
      60,
      Math.floor((config?.auth_keepalive_interval_ms ?? 12 * 3600 * 1000) / 1000),
    );
    const pythonBin = resolveMusePythonBin();
    const args = [
      scriptPath,
      "--min-interval",
      String(minIntervalSec),
      "--caller",
      PROFILE,
    ];
    if (force) args.push("--force");

    const execKeepalive = async () => {
      try {
        const out = await execFileAsync(pythonBin, args, {
          timeout: 30000,
          maxBuffer: 512 * 1024,
        });
        return parseLastJsonLine(out?.stdout) || { ok: true, status: "ok" };
      } catch (e) {
        const parsed = parseLastJsonLine(e?.stdout);
        if (parsed) return parsed;
        return {
          ok: false,
          status: "transient_error",
          error: redact(e?.stderr || e?.message || String(e)).slice(0, 200),
        };
      }
    };

    const res = await (async () => {
      const task = museCliQueue.then(execKeepalive);
      museCliQueue = task.catch(() => {});
      return task;
    })();

    if (res.status === "ok" && !res.skipped) {
      const tag = res.recovered
        ? "认证已自动恢复"
        : res.rotated
          ? "Cookie 已轮换续期"
          : "保活确认有效";
      log("INFO", `Muse 认证保活(${reason}): ${tag}`);
      lastAuthKeepaliveState = "ok";
    } else if (res.status === "auth_expired") {
      if (lastAuthKeepaliveState !== "auth_expired") {
        log("ERROR", `Muse 认证保活(${reason}): Cookie 已失效(401)，已触发熔断等待重新导入 cookies.txt`);
        lastAuthKeepaliveState = "auth_expired";
      }
    } else if (res.status === "transient_error") {
      log("WARN", `Muse 认证保活(${reason}) 遇瞬时错误（不熔断）: ${redact(res.error || "")}`);
    } else if (res.status === "ok") {
      lastAuthKeepaliveState = "ok";
    }
    return res;
  } finally {
    authKeepaliveRunning = false;
  }
}

function startAuthKeepaliveScheduler() {
  if (config?.auth_keepalive_enabled === false) return;
  if (authKeepaliveTimer) return;
  const checkMs = Math.max(60 * 1000, config?.auth_keepalive_check_ms ?? 60 * 60 * 1000);
  authKeepaliveInitTimer = setTimeout(() => {
    authKeepaliveInitTimer = null;
    if (!stopping) {
      runMuseAuthKeepalive({ reason: "startup-sync" }).catch(() => {});
    }
  }, 15000);
  authKeepaliveInitTimer.unref?.();

  authKeepaliveTimer = setInterval(() => {
    if (!stopping) {
      runMuseAuthKeepalive({ reason: "scheduled" }).catch(() => {});
    }
  }, checkMs);
  authKeepaliveTimer.unref?.();
  log(
    "INFO",
    `Muse 认证保活调度器已启动（间隔=${Math.round((config?.auth_keepalive_interval_ms ?? 12 * 3600 * 1000) / 3600000)}h，检查周期=${Math.round(checkMs / 60000)}m，0 VM 唤醒）`,
  );
}

function stopAuthKeepaliveScheduler() {
  if (authKeepaliveInitTimer) {
    clearTimeout(authKeepaliveInitTimer);
    authKeepaliveInitTimer = null;
  }
  if (authKeepaliveTimer) {
    clearInterval(authKeepaliveTimer);
    authKeepaliveTimer = null;
  }
}

function stopReminderScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    log("INFO", "提醒后台调度器已停止");
  }
}

let typingConfigManager = null;

async function startTypingSession(account, to, contextToken) {
  if (config?.typing_indicator === false || !typingConfigManager || typeof sendTyping !== "function" || !TypingStatus) {
    return { active: false, stop() {} };
  }
  let ticket = "";
  try {
    const cfg = await Promise.race([
      typingConfigManager.getForUser(to, contextToken),
      sleep(3000).then(() => ({ typingTicket: "" })),
    ]);
    ticket = cfg?.typingTicket ?? "";
  } catch {
    ticket = "";
  }
  if (!ticket) return { active: false, stop() {} };

  let stopped = false;
  const fire = (status) =>
    sendTyping({
      baseUrl: account.baseUrl,
      token: account.token,
      body: { ilink_user_id: to, typing_ticket: ticket, status },
    }).catch(() => {});

  void fire(TypingStatus.TYPING);
  const timer = setInterval(() => {
    if (!stopped) void fire(TypingStatus.TYPING);
  }, 10000);
  timer.unref?.();

  return {
    active: true,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      void fire(TypingStatus.CANCEL);
    },
  };
}

async function mainLoop(account) {
  if (typeof WeixinConfigManager === "function") {
    typingConfigManager = new WeixinConfigManager(
      { baseUrl: account.baseUrl, token: account.token },
      (msg) => log("INFO", msg),
    );
  }
  const syncBufPath = sdkSyncBuf.getSyncBufFilePath(account.accountId);
  let buf = sdkSyncBuf.loadGetUpdatesBuf(syncBufPath) ?? "";
  log("INFO", `启动长轮询，buf长度=${buf.length}`);
  let backoffMs = 2000;
  while (!stopping) {
    if (isSessionPaused(account.accountId)) {
      const remainS = Math.ceil(getRemainingPauseMs(account.accountId) / 1000);
      log("WARN", `微信会话暂停中（需重新扫码），${remainS}s 后重试`);
      await sleep(Math.min(remainS * 1000, 60000));
      continue;
    }
    let resp;
    try {
      resp = await getUpdates({
        baseUrl: account.baseUrl,
        token: account.token,
        get_updates_buf: buf,
        timeoutMs: 35000,
        abortSignal: loopAbort.signal,
      });
    } catch (e) {
      log(
        "ERROR",
        `getUpdates 异常: ${redact(e.message)}，${backoffMs}ms 后重试`,
      );
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30000);
      continue;
    }
    backoffMs = 2000;
    const errcode = resp.errcode ?? resp.ret ?? 0;
    if (errcode === SESSION_EXPIRED_ERRCODE) {
      pauseSession(account.accountId);
      if (typeof writeWechatHealth === "function") {
        writeWechatHealth("session_expired", account.accountId, {
          errcode,
          paused_until_ms: Date.now() + getRemainingPauseMs(account.accountId),
        });
      }
      log(
        "ERROR",
        "微信登录态过期 (errcode=-14)，暂停 1 小时，需用户重新扫码登录",
      );
      continue;
    }
    if (errcode !== 0) {
      log(
        "ERROR",
        `getUpdates 业务错误 errcode=${errcode} errmsg=${redact(resp.errmsg)}`,
      );
      await sleep(5000);
      continue;
    }
    if (typeof writeWechatHealth === "function") {
      writeWechatHealth("ok", account.accountId, { errcode: 0 });
    }
    // 崩溃安全：先处理本批全部消息（落库去重），再推进游标。
    // 若在处理中途崩溃，buf 未推进，重启后重拉本批；已落库的消息靠 INSERT OR IGNORE 去重，
    // 不会丢失也不会重复执行。绝不能先存 buf 后处理。
    const batchAt = Date.now();
    const n = (resp.msgs ?? []).length;
    if (n > 0) log("INFO", `收到微信消息 ${n} 条`);
    for (const msg of resp.msgs ?? []) {
      if (stopping) break;
      try {
        // 排队耗时：串行处理中，本条消息等待前一条完成的时长（>1s 才记）
        const waitS = (Date.now() - batchAt) / 1000;
        if (waitS > 1)
          log("INFO", `消息开始处理，排队等待 ${waitS.toFixed(1)}s（前序任务阻塞）`);
        await handleMessage(msg, account);
      } catch (e) {
        log("ERROR", `handleMessage 异常: ${redact(e.stack || e.message)}`);
      }
    }
    // D16: buf 生命周期——本批处理完后持久化
    if (!stopping && resp.get_updates_buf) {
      sdkSyncBuf.saveGetUpdatesBuf(syncBufPath, resp.get_updates_buf);
      buf = resp.get_updates_buf;
    }
  }
  log("INFO", "主循环退出");
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
let config;
async function main() {
  const cmd = process.argv[2];
  openDb();

  if (cmd === "status") {
    // 只读状态查看（D13）
    const counts = db
      .prepare("SELECT status, COUNT(*) AS c FROM tasks GROUP BY status")
      .all();
    const recent = db
      .prepare(
        `SELECT message_id, status, substr(text,1,40) AS text_head,
              datetime(updated_at/1000, 'unixepoch', 'localtime') AS updated
       FROM tasks ORDER BY updated_at DESC LIMIT 10`,
      )
      .all();
    console.log(JSON.stringify({ counts, recent }, null, 2));
    process.exit(0);
  }

  config = loadConfig();
  if (!acquireSingleInstance()) process.exit(1);
  process.on("SIGTERM", () => {
    log("WARN", "收到 SIGTERM，中断长轮询，当前任务处理完后退出");
    stopping = true;
    loopAbort.abort();
  });
  process.on("SIGINT", () => {
    stopping = true;
    loopAbort.abort();
  });

  try {
    const account = ensureWechatAccount();
    secrets.push(account.token);
    if (!account.configured) throw new Error("微信账号未配置 token");
    // userId 校验已在 ensureWechatAccount() → verifyBoundWechatAccount() 中完成
    // （使用 sdkAccounts.loadWeixinAccount 读取持久化扫码者）
    log(
      "INFO",
      `微信账号就绪 account=${account.accountId} baseUrl=${account.baseUrl}`,
    );
    seedDedup(account);
    await recoverOnStartup(account);
    await warmupMuse();
    // 自动归档：同步平台状态 + 巡检兜底（config.auto_archive 控制，默认关）
    // typeof 守卫：测试以 vm 切片方式加载 main 时该函数不在其作用域内
    if (typeof initAutoArchive === "function") await initAutoArchive();
    startReminderScheduler(account); // 修复2：启动后台调度
    if (typeof startSessionRotationScheduler === "function") startSessionRotationScheduler();
    if (typeof startAuthKeepaliveScheduler === "function") startAuthKeepaliveScheduler();
    try {
      await mainLoop(account);
    } finally {
      if (typeof stopAuthKeepaliveScheduler === "function") stopAuthKeepaliveScheduler();
      if (typeof stopSessionRotationScheduler === "function") stopSessionRotationScheduler();
      if (typeof stopAutoArchive === "function") stopAutoArchive();
      stopReminderScheduler(); // 修复2：退出时停止
    }
  } catch (e) {
    log("ERROR", `桥接异常退出: ${redact(e.stack || e.message)}`);
    process.exitCode = 1;
  } finally {
    try {
      fs.unlinkSync(PID_PATH);
    } catch {
      /* ignore */
    }
  }
}

main();

// 测试导出（不影响生产运行）：纯函数供 node:test 真实加载验证
export {
  parseReminderTime,
  verifyFilePath,
  getUserPrefs,
  setUserPref,
  prefsToPromptFields,
  formatFileList,
  VALID_BREVITY,
  VALID_FORMATS,
};



