import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'logs', 'media', 'state', '__pycache__']);
const SKIP_FILES = new Set([
  'bridge/package-lock.json',
  'tests/privacy-guard.test.mjs',
]);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.wasm', '.pdf', '.zip', '.db']);

function walk(dir, relBase = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.test-tmp-')) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...walk(full, rel));
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(rel)) continue;
      if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      out.push({ rel, full });
    }
  }
  return out;
}

const RULES = [
  {
    name: 'private key header',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    name: 'real cookie value assignment',
    regex: /\b(?:hatch_sess|hatch_native_auth_device)=[A-Za-z0-9._~%+/=-]{16,}/,
  },
  {
    name: 'non-placeholder home directory path',
    regex: /\/(?:home|Users)\/(?!YOUR_SERVICE_USER\b)[A-Za-z0-9._-]+\//,
  },
  {
    name: 'VPS / cloud provider name',
    regex: /\b(?:oracle|racknerd|raksmart|vultr|bandwagon|digitalocean|linode|hetzner|aliyun|contabo|hostdare|dmit|clawcloud|lightsail)\b|甲骨文|阿里云|腾讯云/i,
  },
  {
    name: 'internal/private dual-repo wording',
    regex: /内部库|私有库|两库\s*README|原私有开发历史/,
  },
  {
    name: 'personal email address',
    regex: /[A-Za-z0-9._%+-]+@(?!im\.wechat\b|im\.bot\b|example\.com\b|example\.invalid\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  },
];

test('repository contains no obvious leaked secrets, personal paths, emails, or VPS vendor names', () => {
  const violations = [];
  for (const { rel, full } of walk(ROOT)) {
    const content = fs.readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rule of RULES) {
        if (rule.regex.test(line)) {
          violations.push(`${rel}:${idx + 1} [${rule.name}] ${line.trim().slice(0, 100)}`);
        }
      }
    });
  }
  assert.deepEqual(violations, [], `Privacy guard found potential leaks:\n${violations.join('\n')}`);
});
