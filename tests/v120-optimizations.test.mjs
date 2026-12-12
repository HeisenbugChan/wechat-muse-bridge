import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const bridgeSrc = fs.readFileSync(new URL('../bridge/bridge.js', import.meta.url), 'utf8');
const bash = process.env.BRIDGE_TEST_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');

// ===== 1. 仅解归档 502/503/504 重试 + 401 立即失败 + 归档不重试 + 窗口跳过重复查 =====
test('ensureSessionUnarchived retries transient 502/503/504, aborts 401, skips active window, and archive never retries', async () => {
  const archiveCode = bridgeSrc.slice(
    bridgeSrc.indexOf('const ARCHIVE_IDLE_DELAY_MS'),
    bridgeSrc.indexOf('/** 在 history 中找'),
  );

  function makeArchiveScope(runMuseCli) {
    const logs = [];
    const sleeps = [];
    const scope = vm.createContext({
      config: { auto_archive: true, weixin_session_id: 'sess-1' },
      db: { prepare: () => ({ get: () => ({ c: 0 }) }) },
      runMuseCli,
      sleep: async (ms) => { sleeps.push(ms); },
      log: (lvl, msg) => logs.push([lvl, msg]),
      redact: String,
      stopping: false,
      Date,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(archiveCode, scope);
    return { scope, logs, sleeps };
  }

  // Case A: 502 twice (wakes once) then succeeds on 3rd attempt
  let getFails = 0;
  let calls = 0;
  let wakes = 0;
  {
    const { scope, sleeps } = makeArchiveScope(async (args) => {
      calls++;
      if (args[0] === 'wake') {
        wakes++;
        return { stdout: JSON.stringify({ status: 200 }) };
      }
      if (getFails < 2) {
        getFails++;
        throw new Error('gateway status=502 Bad Gateway');
      }
      if (args[0] === 'raw') return { stdout: JSON.stringify({ result: { archived: true } }) };
      return { stdout: JSON.stringify({ ok: true }) };
    });
    const ok = await scope.ensureSessionUnarchived('t1');
    assert.equal(ok, true);
    assert.equal(wakes, 1);
    assert.deepEqual(sleeps, [3000, 6000]);
    assert.equal(calls, 5); // 502 (get), wake, 502 (get), ok (get=archived:true), ok (session-unarchive)
    // Second call inside active 60s window skips all muse-cli calls!
    const ok2 = await scope.ensureSessionUnarchived('t2');
    assert.equal(ok2, true);
    assert.equal(calls, 5);
  }

  // Case B: 401 fails immediately with 0 retries
  {
    let n401 = 0;
    const { scope, sleeps } = makeArchiveScope(async () => {
      n401++;
      throw new Error('AuthError: api/session -> 401 (cookies expired)');
    });
    const ok = await scope.ensureSessionUnarchived('t401');
    assert.equal(ok, false);
    assert.equal(n401, 1);
    assert.deepEqual(sleeps, []);
  }

  // Case C: maybeArchiveSession fails once on 502 without retrying
  {
    let nArch = 0;
    const { scope, sleeps } = makeArchiveScope(async () => {
      nArch++;
      throw new Error('gateway status=502 Bad Gateway');
    });
    await scope.maybeArchiveSession('idle');
    assert.equal(nArch, 1);
    assert.deepEqual(sleeps, []);
  }
});

// ===== 2. cliReply 快路径（对象/字符命中、过期 seq 回退、空标记回退、缺文件回退） =====
test('cliReply fastpath hits on valid marked reply and falls back safely on edge cases', async () => {
  const dbCode = bridgeSrc.slice(bridgeSrc.indexOf('function openDb'), bridgeSrc.indexOf('// 附件媒体处理'));
  const replyCode = bridgeSrc.slice(bridgeSrc.indexOf('function cleanReplyForWechat'), bridgeSrc.indexOf('/** 通知类短消息'));
  const taskCode = bridgeSrc.slice(bridgeSrc.indexOf('async function runTaskInner'), bridgeSrc.indexOf('async function handleMessage'));

  const { DatabaseSync } = await import('node:sqlite');

  async function runCase({ replyObj, baseline = 10, files = [] }) {
    let waitCalls = 0;
    let sentText = '';
    const scope = vm.createContext({
      db: undefined,
      DatabaseSync,
      DB_PATH: ':memory:',
      fs: { existsSync: () => true, chmodSync: () => {}, mkdirSync: () => {} },
      MEDIA_DIR: '/tmp/fake-media',
      log: () => {},
      redact: String,
      path,
      stopping: false,
      config: { muse_cli_path: 'mock', cli_reply_fastpath: true },
      markerFor: (id) => `任务${id}回复完毕。`,
      buildMuseText: (t) => t,
      getMaxSeq: async () => baseline,
      execFileAsync: async () => ({ stdout: JSON.stringify({ sent: true, stream: 1, reply: replyObj }) }),
      waitForReply: async () => {
        waitCalls++;
        return { ok: true, text: '来自历史回退的正文', via: 'marker+prev' };
      },
      extractReturnedFilePath: () => files,
      isNetworkError: () => false,
      sendMediaReply: async () => {},
      sendOnce: async (_a, _u, text) => { sentText = text; return 'sent'; },
      sleep: async () => {},
      splitText: (t) => [t],
      sendNotice: async () => 'sent',
    });
    scope.runMuseCli = (args, opts) => scope.execFileAsync(scope.config.muse_cli_path, args, opts);
    vm.runInContext(dbCode + '\n' + replyCode + '\n' + taskCode, scope);
    scope.openDb();
    scope.db.prepare('INSERT INTO tasks(message_id,status,text,from_user_id,context_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('task1', 'received', 'hi', 'u1', 'ctx1', 0, 0);
    await scope.runTaskInner('task1', {}, new AbortController().signal);
    scope.db.close();
    return { waitCalls, sentText };
  }

  // Hit: seq > baseline + valid marker + non-empty body
  const hit = await runCase({ replyObj: { seq: 11, text: '快路径结果\n任务task1回复完毕。' } });
  assert.equal(hit.waitCalls, 0);
  assert.equal(hit.sentText, '快路径结果');

  // Fallback 1: stale seq <= baseline
  const stale = await runCase({ replyObj: { seq: 10, text: '旧消息\n任务task1回复完毕。' }, baseline: 10 });
  assert.equal(stale.waitCalls, 1);
  assert.equal(stale.sentText, '来自历史回退的正文');

  // Fallback 2: multi-bubble where bubble 1 has no marker
  const multi = await runCase({ replyObj: { seq: 11, text: '第一条气泡没有标记' } });
  assert.equal(multi.waitCalls, 1);
  assert.equal(multi.sentText, '来自历史回退的正文');

  // Fallback 3: empty body (marker-only bubble)
  const emptyMarker = await runCase({ replyObj: { seq: 11, text: '任务task1回复完毕。' } });
  assert.equal(emptyMarker.waitCalls, 1);
  assert.equal(emptyMarker.sentText, '来自历史回退的正文');

  // Fallback 4: claims file but extractReturnedFilePath returns []
  const missingFile = await runCase({ replyObj: { seq: 11, text: '生成文件：/other/path.xlsx\n任务task1回复完毕。' }, files: [] });
  assert.equal(missingFile.waitCalls, 1);
  assert.equal(missingFile.sentText, '来自历史回退的正文');
});

// ===== 3. waitForReply 渐进轮询间隔 (1.5s -> 2s -> 3s -> 4s) =====
test('waitForReply uses progressive polling delays capped at muse_poll_interval_ms', async () => {
  const waitCode = bridgeSrc.slice(
    bridgeSrc.indexOf('async function waitForReply'),
    bridgeSrc.indexOf('// ---------------------------------------------------------------------------\n// 微信发送'),
  );
  const sleeps = [];
  let calls = 0;
  const scope = vm.createContext({
    config: { muse_timeout_ms: 60000, muse_poll_interval_ms: 4000 },
    stopping: false,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    log: () => {},
    redact: String,
    getHistoryRaw: async () => { calls++; return []; },
    findMarkedReply: () => (calls >= 6 ? { seq: 99, text: 'done' } : null),
    extractMarkedReply: () => ({ text: 'done', via: 'marker' }),
    sleep: async (ms) => { sleeps.push(ms); },
  });
  vm.runInContext(waitCode, scope);
  const res = await scope.waitForReply('t1', 0, null);
  assert.equal(res.ok, true);
  assert.deepEqual(sleeps, [1500, 2000, 3000, 4000, 4000]);
});

// ===== 4. 温和 Markdown 清洗（不伤单 _、单 *、URL、代码块、文件名；支持链接转换与偏好跳过） =====
test('cleanReplyForWechat gently strips headings/bold/strike, converts links, preserves single _/*, URLs, code, and markdown pref', () => {
  const cleanCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function cleanReplyForWechat'),
    bridgeSrc.indexOf('/**\n * 发送文字回复'),
  );
  const scope = vm.createContext({ markerFor: (id) => `任务${id}回复完毕。` });
  vm.runInContext(cleanCode, scope);

  const sample = [
    '## 今日汇总',
    '',
    '请看 **重点结果** 与 ~~旧方案~~，文件 `my_file_v1.xlsx` 和 a_b_c 以及公式 2 * 3 * x 保留。',
    '详情见 [部署文档](https://example.com/my_path/doc?a_b=1) 或 https://example.com/raw_url_2',
    '```js',
    'const **keep** = "# heading_in_code";',
    '```',
    '- 列表项 1',
    '任务t99回复完毕。',
  ].join('\n');

  const cleaned = scope.cleanReplyForWechat(sample, 't99', [], 'text');
  assert.equal(cleaned.includes('## 今日汇总'), false);
  assert.ok(cleaned.includes('今日汇总'));
  assert.ok(cleaned.includes('重点结果'));
  assert.ok(cleaned.includes('旧方案'));
  assert.ok(cleaned.includes('`my_file_v1.xlsx`'));
  assert.ok(cleaned.includes('a_b_c'));
  assert.ok(cleaned.includes('2 * 3 * x'));
  assert.ok(cleaned.includes('部署文档 (https://example.com/my_path/doc?a_b=1)'));
  assert.ok(cleaned.includes('https://example.com/raw_url_2'));
  assert.ok(cleaned.includes('const **keep** = "# heading_in_code";'));
  assert.ok(cleaned.includes('- 列表项 1'));
  assert.equal(cleaned.includes('任务t99回复完毕。'), false);

  // output_format === 'markdown' keeps markdown untouched
  const rawMd = scope.cleanReplyForWechat('## 标题\n**粗体**\n任务t99回复完毕。', 't99', [], 'markdown');
  assert.equal(rawMd, '## 标题\n**粗体**');
});

// ===== 5. ProgressNotifier 支持 60000ms 延迟与默认 10000ms 回退 =====
test('ProgressNotifier supports deferred firstDelayMs when typing is active', () => {
  const progCode = bridgeSrc.slice(
    bridgeSrc.indexOf('class ProgressNotifier'),
    bridgeSrc.indexOf('/* ===== 修复8'),
  );
  const timers = [];
  const scope = vm.createContext({
    setTimeout: (fn, ms) => { timers.push(ms); return timers.length; },
    clearTimeout: () => {},
  });
  vm.runInContext(progCode, scope);
  vm.runInContext('new ProgressNotifier({}, "u", "c", "m1").start(60000); new ProgressNotifier({}, "u", "c", "m2").start();', scope);
  assert.deepEqual(timers, [60000, 90000, 240000, 10000, 90000, 240000]);
});

// ===== 6. direct-monitor.sh 只读、Telegram [wechat-bridge] 前缀、去重与恢复 =====
test('direct-monitor.sh alerts once with [wechat-bridge] prefix, skips uninstalled units, never restarts, and notifies recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(root, '.test-tmp-monitor-'));
  const sentMessages = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const params = new URLSearchParams(body);
      sentMessages.push(params.get('text'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const bin = path.join(tmp, 'bin');
    const unitDir = path.join(tmp, 'units');
    const stateDir = path.join(tmp, 'state');
    const bridgeBase = path.join(tmp, 'bridge');
    const envFile = path.join(tmp, 'monitor.env');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(unitDir, { recursive: true });
    fs.mkdirSync(path.join(bridgeBase, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'wechat-muse-bridge.service'), '[Unit]\n');
    // Intentionally do NOT create family2 unit to test skip
    fs.writeFileSync(path.join(bridgeBase, 'logs', 'bridge.log'), '2026-12-11T00:00:00Z [ERROR] Muse 连接预热失败: auth error: api/session -> 401\n');
    fs.writeFileSync(envFile, `TG_BOT_TOKEN=fake-bot-token\nTG_CHAT_ID=123456\nMONITOR_PROFILES="default family2"\n`);

    const svcStateFile = path.join(tmp, 'svc-state');
    fs.writeFileSync(svcStateFile, 'inactive');
    const sysCalls = path.join(tmp, 'sys-calls');
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "$*" >> "${sysCalls}"
if [[ "$1" == "is-active" ]]; then
  cat "${svcStateFile}"
  exit 0
fi
exit 99
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'journalctl'), '#!/usr/bin/env bash\necho "StartLimitBurst hit"\n', { mode: 0o755 });

    const script = path.join(root, 'deployments/direct/direct-monitor.sh');
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DIRECT_MONITOR_ENV: envFile,
      TG_API_BASE: `http://127.0.0.1:${port}`,
      SYSTEMD_UNIT_DIR: unitDir,
      MONITOR_STATE_DIR: stateDir,
      BRIDGE_BASE_DIR: bridgeBase,
    };

    const runMonitor = () => new Promise((resolve, reject) => {
      const child = spawn(bash, [script], { env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

    // Run 1: inactive -> sends 1 alert with [wechat-bridge] prefix
    const r1 = await runMonitor();
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].startsWith('[wechat-bridge] 告警：'));
    assert.ok(sentMessages[0].includes('401'));

    // Run 2: still inactive -> deduped (0 new messages)
    const r2 = await runMonitor();
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(sentMessages.length, 1);

    // Run 3: recovered -> sends 1 recovery message and clears state
    fs.writeFileSync(svcStateFile, 'active');
    const r3 = await runMonitor();
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(sentMessages.length, 2);
    assert.ok(sentMessages[1].startsWith('[wechat-bridge] 恢复：'));
    assert.equal(fs.existsSync(path.join(stateDir, 'default.alerted')), false);

    // Verify strictly read-only systemctl usage
    const calls = fs.readFileSync(sysCalls, 'utf8').trim().split('\n');
    assert.ok(calls.every((line) => line.startsWith('is-active ')));
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===== 7. deploy.sh PID 探活 Tgid 三道关对齐 =====
test('deploy.sh is_bridge_pid_alive rejects stale non-bridge or TID pidfile', () => {
  const tmp = fs.mkdtempSync(path.join(root, '.test-tmp-deploy-pid-'));
  try {
    const deployText = fs.readFileSync(path.join(root, 'scripts/deploy.sh'), 'utf8');
    const fnText = deployText.slice(deployText.indexOf('is_bridge_pid_alive()'), deployText.indexOf('# Shared build/'));
    const procRoot = path.join(tmp, 'proc');
    const pid = String(process.pid);
    fs.mkdirSync(path.join(procRoot, pid), { recursive: true });

    // Case A: Tgid matches, cmdline is NOT bridge.js -> returns 1 (not alive)
    fs.writeFileSync(path.join(procRoot, pid, 'status'), `Name:\tnode\nTgid:\t${pid}\nPid:\t${pid}\n`);
    fs.writeFileSync(path.join(procRoot, pid, 'cmdline'), 'node\0other-app.js\0');
    const rOther = spawnSync(bash, ['-c', `${fnText}\nBRIDGE_PROC_ROOT="${procRoot}" is_bridge_pid_alive "${pid}"`], { encoding: 'utf8' });
    assert.notEqual(rOther.status, 0);

    // Case B: cmdline has bridge.js, but Tgid != pid (thread TID collision) -> returns 1
    fs.writeFileSync(path.join(procRoot, pid, 'status'), `Name:\tnode\nTgid:\t99999\nPid:\t${pid}\n`);
    fs.writeFileSync(path.join(procRoot, pid, 'cmdline'), 'node\0/srv/bridge/bridge.js\0');
    const rTid = spawnSync(bash, ['-c', `${fnText}\nBRIDGE_PROC_ROOT="${procRoot}" is_bridge_pid_alive "${pid}"`], { encoding: 'utf8' });
    assert.notEqual(rTid.status, 0);

    // Case C: Tgid == pid AND cmdline has bridge.js -> returns 0
    fs.writeFileSync(path.join(procRoot, pid, 'status'), `Name:\tnode\nTgid:\t${pid}\nPid:\t${pid}\n`);
    const rReal = spawnSync(bash, ['-c', `${fnText}\nBRIDGE_PROC_ROOT="${procRoot}" is_bridge_pid_alive "${pid}"`], { encoding: 'utf8' });
    assert.equal(rReal.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===== 8. 缺文件明确提醒 + 拿到回复即停进度定时器 + 有正文时省略"文件已生成。" =====
test('runTaskInner warns and notifies on missing claimed file, stops progress on reply, and omits redundant caption', async () => {
  const dbCode = bridgeSrc.slice(bridgeSrc.indexOf('function openDb'), bridgeSrc.indexOf('// 附件媒体处理'));
  const replyCode = bridgeSrc.slice(bridgeSrc.indexOf('function cleanReplyForWechat'), bridgeSrc.indexOf('/** 通知类短消息'));
  const taskCode = bridgeSrc.slice(bridgeSrc.indexOf('async function runTaskInner'), bridgeSrc.indexOf('async function handleMessage'));

  const { DatabaseSync } = await import('node:sqlite');

  async function runScenario({ replyText, existingFiles = [] }) {
    const logs = [];
    const mediaCaptions = [];
    const sentTexts = [];
    const notices = [];
    const events = [];
    const scope = vm.createContext({
      db: undefined,
      DatabaseSync,
      DB_PATH: ':memory:',
      fs: { existsSync: () => true, chmodSync: () => {}, mkdirSync: () => {} },
      MEDIA_DIR: '/tmp/fake-media',
      log: (lvl, msg) => logs.push([lvl, msg]),
      redact: String,
      path,
      stopping: false,
      config: { muse_cli_path: 'mock', cli_reply_fastpath: false },
      markerFor: (id) => `任务${id}回复完毕。`,
      buildMuseText: (t) => t,
      getMaxSeq: async () => 1,
      execFileAsync: async () => ({ stdout: JSON.stringify({ sent: true, stream: 1 }) }),
      waitForReply: async () => ({ ok: true, text: replyText, via: 'marker' }),
      extractReturnedFilePath: () => existingFiles,
      isNetworkError: () => false,
      sendMediaReply: async (_acc, _to, _ctx, _id, _fp, _mt, caption) => {
        events.push('sendMediaReply');
        mediaCaptions.push(caption);
      },
      sendOnce: async (_acc, _to, text) => {
        events.push('sendOnce');
        sentTexts.push(text);
        return 'sent';
      },
      sendNotice: async (_acc, _row, text) => {
        notices.push(text);
        return 'sent';
      },
      sleep: async () => {},
      splitText: (t) => [t],
      setTimeout,
      clearTimeout,
    });
    scope.runMuseCli = (args, opts) => scope.execFileAsync(scope.config.muse_cli_path, args, opts);
    vm.runInContext(dbCode + '\n' + replyCode + '\n' + taskCode, scope);
    scope.openDb();
    scope.db.prepare('INSERT INTO tasks(message_id,status,text,from_user_id,context_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('tmiss', 'received', '生成天气图', 'u1', 'ctx1', 0, 0);

    await scope.runTaskInner('tmiss', {}, new AbortController().signal, {
      onReplyFound: () => events.push('onReplyFound'),
    });
    const row = scope.db.prepare('SELECT * FROM tasks WHERE message_id = ?').get('tmiss');

    // ProgressNotifier skips sending once task status reaches 'replied'
    let lateNotifySent = false;
    scope.sendOnce = async () => { lateNotifySent = true; return 'sent'; };
    scope.db.prepare('UPDATE tasks SET status = ? WHERE message_id = ?').run('replied', 'tmiss');
    const prog = vm.runInContext('new ProgressNotifier({}, "u1", "ctx1", "tmiss")', scope);
    await prog.notify('已收到，正在处理中，请稍候。');

    scope.db.close();
    return { logs, mediaCaptions, sentTexts, notices, events, row, lateNotifySent };
  }

  // Case 1: Claimed file missing on bridge + body text present
  const missingWithBody = await runScenario({
    replyText: '做好了，明天多云。\n生成文件：/tmp/fake-media/tmiss/weather.png\n任务tmiss回复完毕。',
    existingFiles: [],
  });
  assert.ok(missingWithBody.logs.some(([lvl, msg]) => lvl === 'WARN' && msg.includes('weather.png')));
  assert.equal(missingWithBody.sentTexts.length, 1);
  assert.ok(missingWithBody.sentTexts[0].includes('做好了，明天多云。'));
  assert.ok(missingWithBody.sentTexts[0].includes('未同步到桥端本地'));
  assert.equal(missingWithBody.notices.length, 0);
  assert.equal(missingWithBody.row.status, 'failed');
  assert.equal(missingWithBody.row.send_receipt, 'failed');
  assert.deepEqual(JSON.parse(missingWithBody.row.file_send_results), [
    { file: 'weather.png', status: 'failed', reason: 'missing', error: '桥端本地未找到该文件' },
  ]);
  assert.equal(missingWithBody.events[0], 'onReplyFound');
  assert.equal(missingWithBody.lateNotifySent, false);

  // Case 2: Claimed file missing on bridge + file-only reply (no body text)
  const missingFileOnly = await runScenario({
    replyText: '生成文件：/tmp/fake-media/tmiss/only.png\n任务tmiss回复完毕。',
    existingFiles: [],
  });
  assert.equal(missingFileOnly.sentTexts.length, 1);
  assert.ok(missingFileOnly.sentTexts[0].includes('only.png'));
  assert.ok(missingFileOnly.sentTexts[0].includes('未同步到桥端本地'));
  assert.equal(missingFileOnly.row.status, 'failed');

  // Case 3: File exists + body text present -> caption is "", onReplyFound fires before sendMediaReply/sendOnce
  const existingWithBody = await runScenario({
    replyText: '图片已生成。\n生成文件：/tmp/fake-media/tmiss/weather.png\n任务tmiss回复完毕。',
    existingFiles: ['/tmp/fake-media/tmiss/weather.png'],
  });
  assert.deepEqual(existingWithBody.mediaCaptions, ['']);
  assert.deepEqual(existingWithBody.events, ['onReplyFound', 'sendMediaReply', 'sendOnce']);
  assert.equal(existingWithBody.row.status, 'sent');

  // Case 4: File exists + file-only reply -> caption stays "文件已生成。"
  const existingFileOnly = await runScenario({
    replyText: '生成文件：/tmp/fake-media/tmiss/weather.png\n任务tmiss回复完毕。',
    existingFiles: ['/tmp/fake-media/tmiss/weather.png'],
  });
  assert.deepEqual(existingFileOnly.mediaCaptions, ['文件已生成。']);
  assert.equal(existingFileOnly.sentTexts.length, 0);
  assert.equal(existingFileOnly.row.status, 'sent');
});
