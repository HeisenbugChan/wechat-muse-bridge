import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const bridgeSrc = fs.readFileSync(new URL('../bridge/bridge.js', import.meta.url), 'utf8');

test('ensureSessionUnarchived and getMaxSeq wake sleeping Muse VM once on 502 and survive 34s cold-wake window, while 401 aborts immediately', async () => {
  const archiveCode = bridgeSrc.slice(
    bridgeSrc.indexOf('const ARCHIVE_IDLE_DELAY_MS'),
    bridgeSrc.indexOf('/** 在 history 中找'),
  );
  const maxSeqCode = bridgeSrc.slice(
    bridgeSrc.indexOf('async function getHistoryRaw'),
    bridgeSrc.indexOf('/**\n * 启动预热'),
  );

  // 1) 4 consecutive 502s (simulating ~19s..30s VM cold boot), succeeds on 5th attempt
  {
    let rawTries = 0;
    let wakeCalls = 0;
    const sleeps = [];
    const scope = vm.createContext({
      config: { auto_archive: true, weixin_session_id: 'sess-sleep', history_limit: 50, history_call_timeout_ms: 5000 },
      db: { prepare: () => ({ get: () => ({ c: 0 }) }) },
      sleep: async (ms) => { sleeps.push(ms); },
      log: () => {},
      redact: String,
      stopping: false,
      Date,
      setTimeout,
      clearTimeout,
      runMuseCli: async (args) => {
        if (args[0] === 'wake') {
          wakeCalls++;
          return { stdout: JSON.stringify({ status: 200 }) };
        }
        if (rawTries < 4) {
          rawTries++;
          throw new Error('curl: (22) Refused WebSocket upgrade: 502');
        }
        if (args[0] === 'raw') return { stdout: JSON.stringify({ result: { archived: false } }) };
        return { stdout: JSON.stringify({ ok: true }) };
      },
    });
    vm.runInContext(maxSeqCode + '\n' + archiveCode, scope);

    const ok = await scope.ensureSessionUnarchived('t-cold');
    assert.equal(ok, true);
    assert.equal(wakeCalls, 1);
    assert.deepEqual(sleeps, [3000, 6000, 10000, 15000]);

    // getMaxSeq: wakes once on 502, recovers on 3rd attempt
    rawTries = 0;
    wakeCalls = 0;
    const maxSleeps = [];
    scope.sleep = async (ms) => { maxSleeps.push(ms); };
    let seqTries = 0;
    scope.runMuseCli = async (args) => {
      if (args[0] === 'wake') { wakeCalls++; return { stdout: '{}' }; }
      if (args[0] === 'history') {
        seqTries++;
        if (seqTries <= 2) throw new Error('502 Bad Gateway');
        return { stdout: JSON.stringify({ chat_events: [{ seq: 77 }] }) };
      }
      return { stdout: '{}' };
    };
    const seq = await scope.getMaxSeq(null, 'sess-sleep');
    assert.equal(seq, 77);
    assert.equal(wakeCalls, 1);
    assert.deepEqual(maxSleeps, [3000, 6000]);

    // getMaxSeq: 401 aborts immediately with 0 wakes and 0 sleeps
    wakeCalls = 0;
    const authSleeps = [];
    scope.sleep = async (ms) => { authSleeps.push(ms); };
    scope.runMuseCli = async () => { throw new Error('AuthError: api/session -> 401'); };
    await assert.rejects(() => scope.getMaxSeq(null, 'sess-sleep'), /401/);
    assert.equal(wakeCalls, 0);
    assert.deepEqual(authSleeps, []);
  }
});

test('pullRemoteFileFromMuse fetches chunked binary from Muse VM, validates task dir & size, and unblocks runTaskInner attachment delivery', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wmb-pull-'));
  try {
    const mediaDir = path.join(tmpHome, 'wechat-muse-bridge', 'bridge', 'media');
    const taskId = 'task-img-1';
    const taskDir = path.join(mediaDir, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const imgPath = path.join(taskDir, 'weather.png');
    const relExpected = path.relative(tmpHome, imgPath).replace(/\\/g, '/');

    // Fake multi-chunk PNG binary (~64 bytes split into 2 chunks)
    const fakePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('tianjin-weather-forecast-png-payload-v131'),
    ]);

    const dbCode = bridgeSrc.slice(bridgeSrc.indexOf('function openDb'), bridgeSrc.indexOf('// 附件媒体处理'));
    const pathGuards = bridgeSrc.slice(
      bridgeSrc.indexOf('function isPathInTaskDir'),
      bridgeSrc.indexOf('/**\n * 上传并发送文件到微信。'),
    );
    const pullCode = bridgeSrc.slice(
      bridgeSrc.indexOf('async function pullRemoteFileFromMuse'),
      bridgeSrc.indexOf('// ---------------------------------------------------------------------------\n// 任务执行'),
    );
    const replyCode = bridgeSrc.slice(bridgeSrc.indexOf('function cleanReplyForWechat'), bridgeSrc.indexOf('/** 通知类短消息'));
    const taskCode = bridgeSrc.slice(bridgeSrc.indexOf('async function runTaskInner'), bridgeSrc.indexOf('async function handleMessage'));

    const sentMedia = [];
    const sentTexts = [];
    const logs = [];
    const fsReadBodies = [];

    let remoteMode = 'multi-chunk';
    const scope = vm.createContext({
      db: undefined,
      DatabaseSync,
      DB_PATH: ':memory:',
      fs,
      path,
      os: { homedir: () => tmpHome, tmpdir: os.tmpdir },
      process,
      Buffer,
      MEDIA_DIR: mediaDir,
      MEDIA_MAX_BYTES: 1024,
      stopping: false,
      config: { muse_cli_path: 'mock', cli_reply_fastpath: false },
      log: (lvl, msg) => logs.push([lvl, msg]),
      redact: String,
      markerFor: (id) => `任务${id}回复完毕。`,
      buildMuseText: (t) => t,
      getMaxSeq: async () => 1,
      isNetworkError: () => false,
      sleep: async () => {},
      splitText: (t) => [t],
      sendMediaReply: async (_acc, _to, _ctx, _id, fp) => {
        sentMedia.push({ fp, bytes: fs.readFileSync(fp) });
      },
      sendOnce: async (_acc, _to, text) => {
        sentTexts.push(text);
        return 'sent';
      },
      sendNotice: async () => 'sent',
      waitForReply: async () => ({
        ok: true,
        via: 'marker',
        text: `未来一周降温。\n生成文件：${imgPath}\n任务${taskId}回复完毕。`,
      }),
      runMuseCli: async (args) => {
        if (args[0] === 'send') return { stdout: JSON.stringify({ stream: 1 }) };
        if (args[0] === 'raw' && args[1] === 'fs.read') {
          const body = JSON.parse(args[args.indexOf('--body') + 1]);
          fsReadBodies.push(body);
          if (remoteMode === 'missing') {
            return { stdout: JSON.stringify({ ok: false, error: { code: 'not_found' } }) };
          }
          if (remoteMode === 'too-big') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { eof: true, data_base64: Buffer.alloc(2048, 0x41).toString('base64') },
              }),
            };
          }
          if (body.offset === 0) {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { eof: false, data_base64: fakePng.subarray(0, 20).toString('base64') },
              }),
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { eof: true, data_base64: fakePng.subarray(20).toString('base64') },
            }),
          };
        }
        return { stdout: '{}' };
      },
    });

    vm.runInContext(dbCode + '\n' + pathGuards + '\n' + pullCode + '\n' + replyCode + '\n' + taskCode, scope);
    scope.openDb();

    // 1) Reject traversal outside taskDir / homedir
    assert.equal(await scope.pullRemoteFileFromMuse(path.join(tmpHome, 'other', 'secret.png'), taskId, null), false);
    assert.equal(fsReadBodies.length, 0);

    // 2) Reject payload exceeding MEDIA_MAX_BYTES without writing file
    remoteMode = 'too-big';
    assert.equal(await scope.pullRemoteFileFromMuse(imgPath, taskId, null), false);
    assert.equal(fs.existsSync(imgPath), false);

    // 3) Full runTaskInner: file is initially absent on bridge VPS -> pulled via fs.read in 2 chunks -> delivered to WeChat -> status='sent'
    remoteMode = 'multi-chunk';
    fsReadBodies.length = 0;
    scope.db.prepare(
      'INSERT INTO tasks(message_id,status,text,from_user_id,context_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run(taskId, 'received', '未来一周天气图', 'u1', 'ctx1', 0, 0);

    await scope.runTaskInner(taskId, {}, new AbortController().signal);

    assert.equal(fsReadBodies.length, 2);
    assert.equal(fsReadBodies[0].path, relExpected);
    assert.equal(fsReadBodies[0].offset, 0);
    assert.equal(fsReadBodies[1].offset, 20);
    assert.equal(fs.existsSync(imgPath), true);
    assert.deepEqual(fs.readFileSync(imgPath), fakePng);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(imgPath).mode & 0o777, 0o600);
    }
    assert.equal(sentMedia.length, 1);
    assert.deepEqual(sentMedia[0].bytes, fakePng);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0], '未来一周降温。');
    const row1 = scope.db.prepare('SELECT status, file_send_results FROM tasks WHERE message_id = ?').get(taskId);
    assert.equal(row1.status, 'sent');
    assert.deepEqual(JSON.parse(row1.file_send_results), [{ file: 'weather.png', status: 'ok' }]);

    // 4) Truly absent on Muse VM as well -> falls back to missing warning + status='failed'
    remoteMode = 'missing';
    const taskId2 = 'task-img-missing';
    const missingDir = path.join(mediaDir, taskId2);
    fs.mkdirSync(missingDir, { recursive: true });
    const missingPath = path.join(missingDir, 'absent.png');
    scope.waitForReply = async () => ({
      ok: true,
      via: 'marker',
      text: `文字摘要。\n生成文件：${missingPath}\n任务${taskId2}回复完毕。`,
    });
    scope.db.prepare(
      'INSERT INTO tasks(message_id,status,text,from_user_id,context_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run(taskId2, 'received', '生成图', 'u1', 'ctx1', 1, 1);

    await scope.runTaskInner(taskId2, {}, new AbortController().signal);

    const row2 = scope.db.prepare('SELECT status, file_send_results FROM tasks WHERE message_id = ?').get(taskId2);
    assert.equal(row2.status, 'failed');
    assert.equal(JSON.parse(row2.file_send_results)[0].reason, 'missing');
    assert.ok(sentTexts[1].includes('未同步到桥端本地'));

    scope.db.close();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
