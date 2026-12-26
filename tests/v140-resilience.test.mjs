import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const bridgeSrc = fs.readFileSync(new URL('../bridge/bridge.js', import.meta.url), 'utf8');
const bash = process.env.BRIDGE_TEST_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');

// ===== 1. PROFILE label correctly distinguishes family2 from family =====
test('PROFILE label resolves main, family, family2, and custom profiles accurately', () => {
  const fnCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function getProfileLabel()'),
    bridgeSrc.indexOf('const OLD_BRIDGE_STATE'),
  );
  for (const [dir, want] of [
    ['/srv/wechat-muse-bridge/bridge', 'main'],
    ['/srv/wechat-muse-bridge/bridge/profiles/family', 'family'],
    ['/srv/wechat-muse-bridge/bridge/profiles/family2', 'family2'],
    ['/srv/wechat-muse-bridge/bridge/profiles/custom_acct', 'custom_acct'],
  ]) {
    const scope = vm.createContext({ BRIDGE_DIR: dir });
    vm.runInContext(fnCode + '; globalThis.OUT = PROFILE;', scope);
    assert.equal(scope.OUT, want);
  }
});

// ===== 2. runTask & runTaskInner never silently black-hole failures; distinguish 401 vs transient =====
test('runTaskInner notifies user clearly on 401 auth failure and transient getMaxSeq/send failures', async () => {
  const dbCode = bridgeSrc.slice(bridgeSrc.indexOf('function openDb'), bridgeSrc.indexOf('// 附件媒体处理'));
  const authHelperCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function isTransientGatewayError'),
    bridgeSrc.indexOf('async function tryWakeMuseVm'),
  );
  const taskCode = bridgeSrc.slice(
    bridgeSrc.indexOf('async function runTaskInner'),
    bridgeSrc.indexOf('async function handleMessage'),
  );

  async function runScenario({ getMaxSeqImpl, execImpl }) {
    const notices = [];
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
      config: { muse_cli_path: 'mock' },
      markerFor: (id) => `任务${id}回复完毕。`,
      buildMuseText: (t) => t,
      getMaxSeq: getMaxSeqImpl,
      execFileAsync: execImpl,
      waitForReply: async () => ({ ok: true, text: 'ok' }),
      extractReturnedFilePath: () => [],
      isNetworkError: () => false,
      sendMediaReply: async () => {},
      sendOnce: async () => 'sent',
      sleep: async () => {},
      splitText: (t) => [t],
      sendNotice: async (_acc, _row, text) => { notices.push(text); return 'sent'; },
    });
    scope.runMuseCli = (args, opts) => scope.execFileAsync(scope.config.muse_cli_path, args, opts);
    vm.runInContext(dbCode + '\n' + authHelperCode + '\n' + taskCode, scope);
    scope.openDb();
    scope.db.prepare(
      'INSERT INTO tasks(message_id,status,text,from_user_id,context_token,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('t1', 'received', 'hello', 'u1', 'ctx1', 0, 0);
    await scope.runTaskInner('t1', {}, new AbortController().signal);
    const status = scope.db.prepare('SELECT status FROM tasks WHERE message_id = ?').get('t1').status;
    scope.db.close();
    return { status, notices };
  }

  // Case A: getMaxSeq throws 401 -> failed + explicit auth-expired notice
  const r1 = await runScenario({
    getMaxSeqImpl: async () => { throw new Error('AuthError: auth/check -> 401 (cookies expired)'); },
    execImpl: async () => ({ stdout: '{"stream":1}' }),
  });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.notices.length, 1);
  assert.ok(r1.notices[0].includes('登录已过期'));

  // Case B: getMaxSeq throws transient error -> failed + retryable notice (no silent drop)
  const r2 = await runScenario({
    getMaxSeqImpl: async () => { throw new Error('gateway status=502 Bad Gateway'); },
    execImpl: async () => ({ stdout: '{"stream":1}' }),
  });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.notices.length, 1);
  assert.ok(r2.notices[0].includes('重试'));

  // Case C: muse-cli send throws 401 -> failed + explicit auth-expired notice
  const r3 = await runScenario({
    getMaxSeqImpl: async () => 5,
    execImpl: async () => { throw new Error('AuthError: hatch/token -> 401'); },
  });
  assert.equal(r3.status, 'failed');
  assert.equal(r3.notices.length, 1);
  assert.ok(r3.notices[0].includes('登录已过期'));

  // Case D: muse-cli send throws transient error -> failed + notice (no silent drop)
  const r4 = await runScenario({
    getMaxSeqImpl: async () => 5,
    execImpl: async () => { throw new Error('ETIMEDOUT'); },
  });
  assert.equal(r4.status, 'failed');
  assert.equal(r4.notices.length, 1);
  assert.ok(r4.notices[0].includes('消息提交失败'));
});

// ===== 3. waitForReply aborts immediately on 401 without 5 retries =====
test('waitForReply fails fast on 401 auth error with 0 retries', async () => {
  const authHelperCode = bridgeSrc.slice(
    bridgeSrc.indexOf('function isTransientGatewayError'),
    bridgeSrc.indexOf('async function tryWakeMuseVm'),
  );
  const waitCode = bridgeSrc.slice(
    bridgeSrc.indexOf('async function waitForReply'),
    bridgeSrc.indexOf('// ---------------------------------------------------------------------------\n// 微信发送'),
  );
  let calls = 0;
  const sleeps = [];
  const scope = vm.createContext({
    config: { muse_timeout_ms: 60000, muse_poll_interval_ms: 4000 },
    stopping: false,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    log: () => {},
    redact: String,
    getHistoryRaw: async () => {
      calls++;
      throw new Error('AuthError: api/auth/check -> 401 unauthorized');
    },
    findMarkedReply: () => null,
    extractMarkedReply: () => ({ text: '', via: 'marker' }),
    sleep: async (ms) => { sleeps.push(ms); },
  });
  vm.runInContext(authHelperCode + '\n' + waitCode, scope);
  const res = await scope.waitForReply('t401', 0, null);
  assert.equal(res.ok, false);
  assert.equal(res.authExpired, true);
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

// ===== 4. direct-monitor.sh 4-layer health: Muse 401 + auto-recovery + WeChat -14 even while service is active =====
test('direct-monitor.sh alerts on Muse 401 and WeChat errcode=-14 while service is active, and notifies on recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(root, '.test-tmp-monitor4-'));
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
    const museCfgDir = path.join(tmp, 'muse-cfg');
    const envFile = path.join(tmp, 'monitor.env');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(unitDir, { recursive: true });
    fs.mkdirSync(path.join(bridgeBase, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(bridgeBase, 'state'), { recursive: true });
    fs.mkdirSync(museCfgDir, { recursive: true });

    fs.writeFileSync(unitDir + '/wechat-muse-bridge.service', '[Unit]\n');
    fs.writeFileSync(path.join(museCfgDir, 'cookies.txt'), 'hatch_sess=dummy; datr=abc', { mode: 0o600 });
    fs.writeFileSync(envFile, `TG_BOT_TOKEN=fake-tok\nTG_CHAT_ID=999\nMONITOR_PROFILES="default"\nMONITOR_LABEL="test-bridge"\n`);

    // Mock keepalive script controlled by a mode file
    const kaModeFile = path.join(tmp, 'ka-mode');
    fs.writeFileSync(kaModeFile, '401');
    const fakeKeepalive = path.join(bridgeBase, 'muse-auth-keepalive.py');
    fs.writeFileSync(fakeKeepalive, `#!/usr/bin/env python3
import json, sys
mode = open(${JSON.stringify(kaModeFile)}).read().strip()
if mode == "401":
    print(json.dumps({"ok": False, "status": "auth_expired", "circuit_open": True}))
    raise SystemExit(2)
elif mode == "ok":
    print(json.dumps({"ok": True, "status": "ok", "recovered": True}))
    raise SystemExit(0)
else:
    print(json.dumps({"ok": False, "status": "transient_error"}))
    raise SystemExit(1)
`, { mode: 0o755 });

    // Mock WeChat health file (errcode=-14 while systemd is still active!)
    const wxHealth = path.join(bridgeBase, 'state', 'wechat-health.json');
    fs.writeFileSync(wxHealth, JSON.stringify({ status: 'session_expired', errcode: -14 }));

    const sysCalls = path.join(tmp, 'sys-calls');
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "$*" >> "${sysCalls}"
if [[ "$1" == "is-active" ]]; then
  echo "active"
  exit 0
fi
exit 99
`, { mode: 0o755 });

    const script = path.join(root, 'deployments/direct/direct-monitor.sh');
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DIRECT_MONITOR_ENV: envFile,
      TG_API_BASE: `http://127.0.0.1:${port}`,
      SYSTEMD_UNIT_DIR: unitDir,
      MONITOR_STATE_DIR: stateDir,
      BRIDGE_BASE_DIR: bridgeBase,
      MUSE_CONFIG_DIR: museCfgDir,
      AUTH_KEEPALIVE_SCRIPT: fakeKeepalive,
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

    // Run 1: service is active, but BOTH WeChat (-14) and Muse (401) are expired -> 2 alerts!
    const r1 = await runMonitor();
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(sentMessages.length, 2);
    assert.ok(sentMessages.some((m) => m.includes('微信登录态已过期 (errcode=-14)')));
    assert.ok(sentMessages.some((m) => m.includes('Muse Cookie 已失效 (401)')));

    // Run 2: still expired -> deduped (0 new alerts)
    const r2 = await runMonitor();
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(sentMessages.length, 2);

    // Run 3: both recovered -> 2 recovery notifications and alert files cleaned
    fs.writeFileSync(kaModeFile, 'ok');
    fs.writeFileSync(wxHealth, JSON.stringify({ status: 'ok', errcode: 0 }));
    const r3 = await runMonitor();
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(sentMessages.length, 4);
    assert.ok(sentMessages.slice(2).some((m) => m.includes('微信登录态已恢复正常')));
    assert.ok(sentMessages.slice(2).some((m) => m.includes('Muse Cookie 验活通过')));
    assert.equal(fs.existsSync(path.join(stateDir, 'muse-auth.alerted')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'default.wechat-expired.alerted')), false);

    // Verify strictly read-only systemctl usage
    const calls = fs.readFileSync(sysCalls, 'utf8').trim().split('\n');
    assert.ok(calls.every((line) => line.startsWith('is-active ')));
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
