import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const bridgeSrc = fs.readFileSync(new URL('../bridge/bridge.js', import.meta.url), 'utf8');

function createHarness(initialConfig = {}, options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmb-v130-'));
  const bridgeDir = options.profileSubdir
    ? path.join(tmpDir, 'profiles', options.profileSubdir)
    : path.join(tmpDir, 'bridge');
  const stateDir = path.join(bridgeDir, 'state');
  const mediaDir = path.join(bridgeDir, 'media');
  const configPath = path.join(bridgeDir, 'config.json');
  const memoryCardPath = path.join(stateDir, 'memory-card.md');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  const oldSess = initialConfig.weixin_session_id || '11111111-1111-4111-8111-111111111111';
  const fullConfig = {
    ilink_user_id: 'fake-user',
    muse_cli_path: 'mock-muse-cli',
    weixin_session_id: oldSess,
    muse_poll_interval_ms: 10,
    muse_timeout_ms: 5000,
    history_limit: 50,
    history_call_timeout_ms: 5000,
    task_total_timeout_ms: 30000,
    auto_archive: true,
    auto_rotate_session: true,
    rotate_turn_threshold: 150,
    rotate_window_start_hour: 3,
    rotate_window_end_hour: 5,
    rotate_timezone: 'Asia/Shanghai',
    rotate_idle_hours: 4,
    rotate_reminder_guard_ms: 15 * 60 * 1000,
    rotate_extract_timeout_ms: 80,
    custom_keep_field: 'preserve-me',
    ...initialConfig,
  };
  fs.writeFileSync(configPath, JSON.stringify(fullConfig, null, 2) + '\n', { mode: 0o600 });

  const logs = [];
  const wechatSends = [];
  const cliCalls = [];
  const configRef = { ...fullConfig };

  const dbCode = bridgeSrc.slice(bridgeSrc.indexOf('function openDb'), bridgeSrc.indexOf('// 附件媒体处理'));
  const archiveCode = bridgeSrc.slice(bridgeSrc.indexOf('const ARCHIVE_IDLE_DELAY_MS'), bridgeSrc.indexOf('/** 在 history 中找'));
  const replyFnCode = bridgeSrc.slice(bridgeSrc.indexOf('function stripMarker'), bridgeSrc.indexOf('let museCliQueue ='));
  const historyMaxCode = bridgeSrc.slice(bridgeSrc.indexOf('async function getHistoryRaw'), bridgeSrc.indexOf('/**\n * 启动预热'));
  const waitForReplyCode = bridgeSrc.slice(
    bridgeSrc.indexOf('/** 在 history 中找'),
    bridgeSrc.indexOf('// ---------------------------------------------------------------------------\n// 微信发送'),
  );
  const cleanReplyCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function cleanReplyForWechat'),
    bridgeSrc.indexOf('// ---------------------------------------------------------------------------\n// 任务执行'),
  );
  const taskAndHandleCode = bridgeSrc.slice(
    bridgeSrc.indexOf('async function runTask('),
    bridgeSrc.indexOf('async function recoverOnStartup'),
  );
  const profileLabelCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function getProfileLabel()'),
    bridgeSrc.indexOf('const OLD_BRIDGE_STATE'),
  );

  const scope = vm.createContext({
    db: undefined,
    DatabaseSync,
    DB_PATH: ':memory:',
    BRIDGE_DIR: bridgeDir,
    CONFIG_PATH: configPath,
    STATE_DIR: stateDir,
    MEMORY_CARD_PATH: memoryCardPath,
    MEDIA_DIR: mediaDir,
    MEDIA_TYPE_LABEL: { 2: '图片', 3: '语音', 4: '文件', 5: '视频' },
    config: configRef,
    fs,
    path,
    os,
    process,
    Date,
    Intl,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    stopping: false,
    secrets: [],
    markerFor: (id) => `任务${id}回复完毕。`,
    buildMuseText: (text, taskId) => `${text}\n任务${taskId}回复完毕。`,
    buildMediaPrompt: () => 'media',
    extractReturnedFilePath: () => [],
    isNetworkError: () => false,
    splitText: (t) => [t],
    log: (lvl, msg) => logs.push([lvl, msg]),
    redact: String,
    sleep: async () => {},
    runMuseCli: async (args, opts) => {
      cliCalls.push(args);
      if (options.onCli) return options.onCli(args, opts, scope);
      return { stdout: '{}' };
    },
    execFileAsync: async () => ({ stdout: '{}' }),
    sendOnce: async (_acc, to, text, _ctx, clientId, msgId) => {
      wechatSends.push({ to, text, clientId, msgId });
      return 'sent';
    },
    sdkInbound: {
      bodyFromItemList: (items) => items?.[0]?.text_item?.text ?? '',
    },
    extractMediaItems: () => [],
  });

  const combined = [
    profileLabelCode,
    dbCode,
    historyMaxCode,
    archiveCode,
    replyFnCode,
    waitForReplyCode,
    cleanReplyCode,
    taskAndHandleCode,
  ].join('\n');

  vm.runInContext(combined, scope);
  scope.openDb();

  return {
    tmpDir,
    bridgeDir,
    configPath,
    memoryCardPath,
    scope,
    logs,
    wechatSends,
    cliCalls,
    oldSess,
    close() {
      try { scope.db.close(); } catch { /* ignore */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function seedTurns(db, count, { startAt = 1000, status = 'sent', commandKind = null, prefix = 'turn' } = {}) {
  const ins = db.prepare(
    `INSERT INTO tasks(message_id, status, from_user_id, text, context_token, created_at, updated_at, account_id, command_kind)
     VALUES (?, ?, 'fake-user', 'hi', 'ctx', ?, ?, 'bot', ?)`,
  );
  for (let i = 0; i < count; i++) {
    ins.run(`${prefix}-${i}`, status, startAt + i * 1000, startAt + i * 1000, commandKind);
  }
}

// 1. 4-gate eligibility & timezone safety (EST host vs Asia/Shanghai) + turn counting accuracy
test('evaluateAutoRotateEligibility enforces timezone window, turn count excluding commands, idle, open tasks, reminders, and daily cooldown', () => {
  const h = createHarness();
  try {
    const db = h.scope.db;
    const oldTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    // 149 real sent Muse turns + 20 daily commands + 5 failed + 3 timeout
    seedTurns(db, 149, { startAt: oldTs, status: 'sent', commandKind: null, prefix: 'real' });
    seedTurns(db, 20, { startAt: oldTs, status: 'sent', commandKind: 'daily', prefix: 'cmd' });
    seedTurns(db, 5, { startAt: oldTs, status: 'failed', commandKind: null, prefix: 'fail' });
    seedTurns(db, 3, { startAt: oldTs, status: 'timeout', commandKind: null, prefix: 'to' });

    assert.equal(h.scope.countMuseTurnsSince(0), 149);

    // 2026-12-11T03:30 Asia/Shanghai == 2026-12-10T19:30:00Z (many hours after oldTs)
    const bj0330 = Date.UTC(2026, 11, 10, 19, 30, 0);
    // Still 149 turns -> below_threshold
    assert.deepEqual(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'below_threshold');

    // Add 150th real turn (completed >4h before bj0330)
    seedTurns(db, 1, { startAt: oldTs + 200_000, status: 'sent', commandKind: null, prefix: 'real150' });
    assert.equal(h.scope.countMuseTurnsSince(0), 150);

    // Gate 0: disabled flag
    h.scope.config.auto_rotate_session = false;
    assert.equal(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'disabled');
    h.scope.config.auto_rotate_session = true;

    // Gate 1: UTC 08:30 is EST 03:30 (trap!) but Beijing 16:30 -> must be outside_window
    const est0330Trap = Date.UTC(2026, 11, 11, 8, 30, 0);
    assert.equal(h.scope.evaluateAutoRotateEligibility(est0330Trap).reason, 'outside_window');

    // Gate 2: Not idle (<4h since last message)
    seedTurns(db, 1, { startAt: bj0330 - 3 * 3600_000, status: 'sent', commandKind: null, prefix: 'recent' });
    assert.equal(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'not_idle');
    db.prepare("DELETE FROM tasks WHERE message_id LIKE 'recent-%'").run();

    // Gate 3: Open task present
    db.prepare("INSERT INTO tasks(message_id, status, from_user_id, created_at, updated_at) VALUES ('open1', 'running', 'u', ?, ?)").run(oldTs, oldTs);
    assert.equal(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'open_tasks');
    db.prepare("DELETE FROM tasks WHERE message_id = 'open1'").run();

    // Gate 4: Upcoming reminder within 15 minutes
    db.prepare("INSERT INTO reminders(account_id, sender_id, text, remind_at, status, created_at) VALUES ('bot', 'u', '药', ?, 'pending', ?)").run(bj0330 + 10 * 60_000, oldTs);
    assert.equal(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'upcoming_reminder');
    db.prepare("DELETE FROM reminders").run();

    // Same-day cooldown blocks retry on same day, next day passes
    h.scope.setBridgeMeta('last_rotate_attempt_day', '2026-12-11');
    assert.equal(h.scope.evaluateAutoRotateEligibility(bj0330).reason, 'cooldown_today');
    const nextDayBj0330 = bj0330 + 24 * 3600_000;
    assert.equal(h.scope.evaluateAutoRotateEligibility(nextDayBj0330).eligible, true);
  } finally {
    h.close();
  }
});

// 2. Full 5-step silent auto rotation + memory card merge + atomic disk/memory update + explicit sessionIds
test('rotateSession performs silent 5-step handoff, preserves prior memory, writes 600 card, updates config atomically, and archives old session', async () => {
  const oldSess = '11111111-1111-4111-8111-111111111111';
  const newSess = '22222222-2222-4222-8222-222222222222';
  const sentPrompts = [];
  const archivedOps = [];

  const h = createHarness(
    {
      weixin_session_id: oldSess,
      rotate_turn_threshold: 2,
      rotate_window_start_hour: 0,
      rotate_window_end_hour: 24,
      rotate_idle_hours: 0,
    },
    {
      profileSubdir: 'family2',
      onCli: async (args, _opts, scope) => {
        if (args[0] === 'raw' && args[1] === 'sessions.get') {
          return { stdout: JSON.stringify({ result: { archived: true } }) };
        }
        if (args[0] === 'session-unarchive') {
          archivedOps.push(['unarchive', args[1]]);
          return { stdout: JSON.stringify({ ok: true }) };
        }
        if (args[0] === 'session-archive') {
          archivedOps.push(['archive', args[1]]);
          return { stdout: JSON.stringify({ ok: true }) };
        }
        if (args[0] === 'session-start') {
          assert.ok(args.includes('--title'));
          const title = args[args.indexOf('--title') + 1];
          assert.ok(title.startsWith('wechat-family2-'), `unexpected title: ${title}`);
          // Config must STILL point to oldSess until inject succeeds
          assert.equal(scope.config.weixin_session_id, oldSess);
          return { stdout: JSON.stringify({ session_id: newSess }) };
        }
        if (args[0] === 'history') {
          return { stdout: JSON.stringify({ chat_events: [{ seq: 10 }] }) };
        }
        if (args[0] === 'send') {
          const thread = args[args.indexOf('--thread') + 1];
          const prompt = args[args.length - 1];
          sentPrompts.push({ thread, prompt });
          const markerMatch = prompt.match(/任务([^\s]+)回复完毕。/);
          const taskId = markerMatch[1];
          if (thread === oldSess) {
            return {
              stdout: JSON.stringify({
                sent: true,
                stream: 1,
                reply: {
                  seq: 11,
                  text: `- 偏好简洁中文回复\n- 保留早期饮食忌口习惯\n任务${taskId}回复完毕。`,
                },
              }),
            };
          }
          if (thread === newSess) {
            return {
              stdout: JSON.stringify({
                sent: true,
                stream: 2,
                reply: { seq: 12, text: `已收到长期背景记忆。\n任务${taskId}回复完毕。` },
              }),
            };
          }
        }
        throw new Error(`unexpected cli: ${args.join(' ')}`);
      },
    },
  );

  try {
    // Pre-existing memory card from an earlier rotation
    fs.writeFileSync(h.memoryCardPath, '- 早期记录：不吃香菜\n', { mode: 0o600 });
    seedTurns(h.scope.db, 3, { startAt: Date.now() - 10_000, status: 'sent', commandKind: null });

    const res = await h.scope.rotateSession({ mode: 'auto', carryMemory: true, reason: 'test' });
    assert.equal(res.ok, true);
    assert.equal(res.oldSessionId, oldSess);
    assert.equal(res.newSessionId, newSess);

    // Auto mode emits ZERO WeChat messages
    assert.equal(h.wechatSends.length, 0);

    // Explicit sessionIds used in every call
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentPrompts[0].thread, oldSess);
    assert.ok(sentPrompts[0].prompt.includes('合并保留此前已记录的长期有效偏好'));
    assert.ok(sentPrompts[0].prompt.includes('不吃香菜'));
    assert.equal(sentPrompts[1].thread, newSess);
    assert.ok(sentPrompts[1].prompt.includes('保留早期饮食忌口习惯'));

    // Memory card persisted cleanly (mode 600 on POSIX) and NEVER logged in plaintext
    const card = fs.readFileSync(h.memoryCardPath, 'utf8');
    assert.ok(card.includes('偏好简洁中文回复'));
    assert.equal(h.logs.some(([, m]) => m.includes('偏好简洁中文回复')), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(h.memoryCardPath).mode & 0o777, 0o600);
    }

    // Both disk config.json and in-memory config updated atomically while preserving unrelated keys
    const diskCfg = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    assert.equal(diskCfg.weixin_session_id, newSess);
    assert.equal(diskCfg.custom_keep_field, 'preserve-me');
    assert.equal(h.scope.config.weixin_session_id, newSess);

    // Turn counter reset and old session archived explicitly
    assert.equal(h.scope.countMuseTurnsSince(Number(h.scope.getBridgeMeta('session_rotated_at'))), 0);
    assert.deepEqual(archivedOps, [
      ['unarchive', oldSess],
      ['archive', oldSess],
    ]);
  } finally {
    h.close();
  }
});

// 3. Concurrency lock serializes incoming task until rotation completes, then uses NEW session_id
test('withSessionLock queues concurrent runTask until rotateSession finishes and switches thread to new session_id', async () => {
  const oldSess = '11111111-1111-4111-8111-111111111111';
  const newSess = '33333333-3333-4333-8333-333333333333';
  const timeline = [];
  let releaseStart;
  const startGate = new Promise((r) => { releaseStart = r; });

  const h = createHarness(
    {
      weixin_session_id: oldSess,
      auto_archive: false,
      rotate_turn_threshold: 0,
      rotate_window_start_hour: 0,
      rotate_window_end_hour: 24,
      rotate_idle_hours: 0,
    },
    {
      onCli: async (args) => {
        if (args[0] === 'session-start') {
          timeline.push('rotate:session-start:waiting');
          await startGate;
          timeline.push('rotate:session-start:done');
          return { stdout: JSON.stringify({ result: { session_id: newSess } }) };
        }
        if (args[0] === 'history') {
          const thread = args[args.indexOf('--thread') + 1];
          timeline.push(`history:${thread}`);
          return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        }
        if (args[0] === 'send') {
          const thread = args[args.indexOf('--thread') + 1];
          const prompt = args[args.length - 1];
          const id = prompt.match(/任务([^\s]+)回复完毕。/)[1];
          timeline.push(`send:${id}:${thread}`);
          return {
            stdout: JSON.stringify({
              sent: true,
              stream: 9,
              reply: { seq: 2, text: `正常内容\n任务${id}回复完毕。` },
            }),
          };
        }
        if (args[0] === 'session-archive') {
          timeline.push(`archive:${args[1]}`);
          return { stdout: JSON.stringify({ ok: true }) };
        }
        return { stdout: '{}' };
      },
    },
  );

  try {
    h.scope.db.prepare(
      "INSERT INTO tasks(message_id, status, from_user_id, text, context_token, created_at, updated_at) VALUES ('msg-concurrent', 'received', 'fake-user', '你好', 'ctx', 1, 1)",
    ).run();

    const rotP = h.scope.rotateSession({ mode: 'manual', carryMemory: false, reason: 'concurrent-test' });
    // Yield microtask so rotateSession holds sessionOpChain lock and hits startGate
    await Promise.resolve();
    const taskP = h.scope.runTask('msg-concurrent', { accountId: 'bot' });
    await Promise.resolve();

    // Ensure task send has NOT fired while rotation is blocked inside lock
    assert.equal(timeline.some((e) => e.startsWith('send:msg-concurrent')), false);
    releaseStart();
    await Promise.all([rotP, taskP]);

    const archiveIdx = timeline.indexOf(`archive:${oldSess}`);
    const taskSendIdx = timeline.indexOf(`send:msg-concurrent:${newSess}`);
    assert.ok(archiveIdx >= 0, `expected archive of oldSess in ${JSON.stringify(timeline)}`);
    assert.ok(taskSendIdx > archiveIdx, `task send must run AFTER rotation using newSess: ${JSON.stringify(timeline)}`);
    assert.equal(h.scope.db.prepare('SELECT status FROM tasks WHERE message_id = ?').get('msg-concurrent').status, 'sent');
  } finally {
    h.close();
  }
});

// 4. Failure safety floor: keeps old session intact and local DB tables untouched across all failure modes
test('rotateSession aborts safely on any step failure without modifying config or local DB user data', async () => {
  const oldSess = '11111111-1111-4111-8111-111111111111';
  const straySess = '44444444-4444-4444-8444-444444444444';

  const scenarios = [
    {
      name: '401 on unarchive',
      autoArchive: true,
      onCli: async (args) => {
        if (args[0] === 'raw') throw new Error('AuthError: api/session -> 401');
        return { stdout: '{}' };
      },
    },
    {
      name: 'empty memory extraction',
      autoArchive: false,
      onCli: async (args) => {
        if (args[0] === 'history') return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        if (args[0] === 'send') {
          const id = args[args.length - 1].match(/任务([^\s]+)回复完毕。/)[1];
          return { stdout: JSON.stringify({ sent: true, stream: 1, reply: { seq: 2, text: `任务${id}回复完毕。` } }) };
        }
        return { stdout: '{}' };
      },
    },
    {
      name: '502 on session-start',
      autoArchive: false,
      onCli: async (args) => {
        if (args[0] === 'history') return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        if (args[0] === 'send') {
          const id = args[args.length - 1].match(/任务([^\s]+)回复完毕。/)[1];
          return { stdout: JSON.stringify({ sent: true, stream: 1, reply: { seq: 2, text: `- 偏好短答\n任务${id}回复完毕。` } }) };
        }
        if (args[0] === 'session-start') throw new Error('gateway status=502 Bad Gateway');
        return { stdout: '{}' };
      },
    },
    {
      name: 'invalid session_id JSON from session-start',
      autoArchive: false,
      onCli: async (args) => {
        if (args[0] === 'history') return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        if (args[0] === 'send') {
          const id = args[args.length - 1].match(/任务([^\s]+)回复完毕。/)[1];
          return { stdout: JSON.stringify({ sent: true, stream: 1, reply: { seq: 2, text: `- 偏好短答\n任务${id}回复完毕。` } }) };
        }
        if (args[0] === 'session-start') return { stdout: JSON.stringify({ session_id: 'bad' }) };
        return { stdout: '{}' };
      },
    },
    {
      name: 'failure injecting into new session cleans up stray session and keeps old session',
      autoArchive: false,
      expectArchiveStray: true,
      onCli: async (args) => {
        if (args[0] === 'history') return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        if (args[0] === 'session-start') return { stdout: JSON.stringify({ session_id: straySess }) };
        if (args[0] === 'send') {
          const thread = args[args.indexOf('--thread') + 1];
          const id = args[args.length - 1].match(/任务([^\s]+)回复完毕。/)[1];
          if (thread === oldSess) {
            return { stdout: JSON.stringify({ sent: true, stream: 1, reply: { seq: 2, text: `- 偏好短答\n任务${id}回复完毕。` } }) };
          }
          throw new Error('502 Bad Gateway on inject');
        }
        return { stdout: '{}' };
      },
    },
  ];

  for (const sc of scenarios) {
    const h = createHarness(
      {
        weixin_session_id: oldSess,
        auto_archive: sc.autoArchive,
        rotate_turn_threshold: 0,
        rotate_window_start_hour: 0,
        rotate_window_end_hour: 24,
        rotate_idle_hours: 0,
      },
      { onCli: sc.onCli },
    );
    try {
      h.scope.db.prepare("INSERT INTO reminders(account_id, sender_id, text, remind_at, status, created_at) VALUES ('bot', 'fake-user', '买菜', ?, 'pending', 1)").run(Date.now() + 86_400_000);
      h.scope.db.prepare("INSERT INTO todos(account_id, sender_id, text, status, created_at) VALUES ('bot', 'fake-user', '交水费', 'pending', 1)").run();
      h.scope.db.prepare("INSERT INTO user_prefs(account_id, sender_id, brevity, output_format, index_retention, updated_at) VALUES ('bot', 'fake-user', 'brief', 'text', 1, 1)").run();

      const res = await h.scope.rotateSession({ mode: 'auto', carryMemory: true, reason: sc.name });
      assert.equal(res.ok, false, `${sc.name} must fail`);
      assert.equal(h.scope.config.weixin_session_id, oldSess, `${sc.name} changed memory config`);
      assert.equal(JSON.parse(fs.readFileSync(h.configPath, 'utf8')).weixin_session_id, oldSess, `${sc.name} changed disk config`);
      assert.equal(h.scope.getBridgeMeta('session_rotated_at'), null, `${sc.name} changed rotated_at`);
      assert.ok(h.scope.getBridgeMeta('last_rotate_attempt_day'), `${sc.name} must set cooldown day`);

      if (sc.expectArchiveStray) {
        assert.ok(h.cliCalls.some((c) => c[0] === 'session-archive' && c[1] === straySess));
      }

      // Local reminders / todos / user_prefs intact
      assert.equal(h.scope.db.prepare('SELECT COUNT(*) AS c FROM reminders').get().c, 1);
      assert.equal(h.scope.db.prepare('SELECT COUNT(*) AS c FROM todos').get().c, 1);
      assert.equal(h.scope.db.prepare('SELECT brevity FROM user_prefs').get().brevity, 'brief');
    } finally {
      h.close();
    }
  }
});

// 5. Manual `/新对话` & `/新对话 清空` in handleMessage + excluded from turn counter
test('handleMessage supports /新对话 and /新对话 清空 with hints, typing, daily command kind, and safe fallback', async () => {
  const oldSess = '11111111-1111-4111-8111-111111111111';
  const sess2 = '55555555-5555-4555-8555-555555555555';
  const sess3 = '66666666-6666-4666-8666-666666666666';
  let nextStart = sess2;
  let shouldFailStart = false;
  const typingCalls = [];

  const h = createHarness(
    { weixin_session_id: oldSess, auto_archive: false, auto_rotate_session: false },
    {
      onCli: async (args) => {
        if (args[0] === 'history') return { stdout: JSON.stringify({ chat_events: [{ seq: 1 }] }) };
        if (args[0] === 'session-start') {
          if (shouldFailStart) throw new Error('503 Service Unavailable');
          return { stdout: JSON.stringify({ session_id: nextStart }) };
        }
        if (args[0] === 'send') {
          const id = args[args.length - 1].match(/任务([^\s]+)回复完毕。/)[1];
          return { stdout: JSON.stringify({ sent: true, stream: 1, reply: { seq: 2, text: `- 偏好：口语化\n任务${id}回复完毕。` } }) };
        }
        return { stdout: JSON.stringify({ ok: true }) };
      },
    },
  );

  try {
    h.scope.startTypingSession = async () => {
      typingCalls.push('start');
      return { active: true, stop: () => typingCalls.push('stop') };
    };

    // 1) `/新对话` (with memory handoff)
    await h.scope.handleMessage(
      { message_id_str: 'cmd-rot-1', from_user_id: 'fake-user', context_token: 'ctx1', item_list: [{ text_item: { text: '/新对话' } }] },
      { accountId: 'bot' },
    );
    assert.equal(h.scope.config.weixin_session_id, sess2);
    assert.equal(h.wechatSends[0].text, '正在整理长期记忆并切换新对话，请稍候…');
    assert.equal(h.wechatSends[1].text, '已开启新对话，长期偏好与背景记忆已延续。');
    assert.deepEqual(typingCalls, ['start', 'stop']);
    assert.equal(h.scope.db.prepare('SELECT command_kind FROM tasks WHERE message_id = ?').get('cmd-rot-1').command_kind, 'daily');
    assert.equal(h.scope.countMuseTurnsSince(0), 0);

    // 2) `/新对话 清空` (pure reset without extract/inject)
    const beforeCliCount = h.cliCalls.length;
    nextStart = sess3;
    await h.scope.handleMessage(
      { message_id_str: 'cmd-rot-2', from_user_id: 'fake-user', context_token: 'ctx2', item_list: [{ text_item: { text: '/新对话 清空' } }] },
      { accountId: 'bot' },
    );
    const cleanCalls = h.cliCalls.slice(beforeCliCount);
    assert.equal(cleanCalls.some((c) => c[0] === 'send'), false);
    assert.ok(cleanCalls.some((c) => c[0] === 'session-start'));
    assert.ok(cleanCalls.some((c) => c[0] === 'history' && c.includes(sess3)));
    assert.ok(cleanCalls.some((c) => c[0] === 'session-archive' && c[1] === sess2));
    assert.equal(h.scope.config.weixin_session_id, sess3);
    assert.equal(h.wechatSends[2].text, '正在开启全新对话，请稍候…');
    assert.equal(h.wechatSends[3].text, '已开启全新对话（未带入旧对话记忆）。');
    assert.equal(h.scope.db.prepare('SELECT command_kind FROM tasks WHERE message_id = ?').get('cmd-rot-2').command_kind, 'daily');

    // 3) Failure keeps current session intact and informs user
    shouldFailStart = true;
    await h.scope.handleMessage(
      { message_id_str: 'cmd-rot-3', from_user_id: 'fake-user', context_token: 'ctx3', item_list: [{ text_item: { text: '/新对话 清空' } }] },
      { accountId: 'bot' },
    );
    assert.equal(h.scope.config.weixin_session_id, sess3);
    assert.equal(h.wechatSends[5].text, '切换新对话失败，已保留原对话不受影响，请稍后重试。');
  } finally {
    h.close();
  }
});
