import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ConfigError, initConfig, maskConfig, redactSecrets, getHome, DEFAULTS } from '../src/config.js';
import { tmpDir, rmrf, writeConfig } from './helpers.js';

test('missing config -> defaults without webhook', () => {
  const home = tmpDir();
  const c = loadConfig(home);
  assert.equal(c.webhook_url, null);
  assert.equal(c.max_concurrent, 2);
  assert.ok(path.isAbsolute(c.allowed_roots[0]));
  rmrf(home);
});

test('refuses group/other readable or writable config', () => {
  const home = tmpDir();
  for (const mode of [0o644, 0o640, 0o604, 0o620, 0o666]) {
    writeConfig(home, { webhook_secret: 'abcdefgh-secret' }, mode);
    assert.throws(() => loadConfig(home), (e) => e instanceof ConfigError && /chmod 600/.test(e.message) && !e.message.includes('abcdefgh-secret'));
  }
  writeConfig(home, { max_concurrent: 3 }, 0o600);
  assert.equal(loadConfig(home).max_concurrent, 3);
  rmrf(home);
});

test('invalid JSON error does not leak content', () => {
  const home = tmpDir();
  const f = path.join(home, 'config.json');
  fs.writeFileSync(f, '{"webhook_secret": "supersecret-value", oops', { mode: 0o600 });
  assert.throws(() => loadConfig(home), (e) => !e.message.includes('supersecret'));
  rmrf(home);
});

test('rejects non-http webhook urls; placeholders are treated as unset', () => {
  const home = tmpDir();
  writeConfig(home, { webhook_url: 'file:///etc/passwd' });
  assert.throws(() => loadConfig(home), /http/);
  writeConfig(home, { webhook_url: 'https://example.invalid/hook', webhook_secret: '<FILL_IN>' });
  assert.equal(loadConfig(home).webhook_secret, null);
  rmrf(home);
});

test('init creates 600 config and never overwrites', () => {
  const home = path.join(tmpDir(), 'data');
  const r1 = initConfig(home);
  assert.equal(r1.created, true);
  assert.equal(fs.statSync(r1.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  fs.writeFileSync(r1.file, '{"max_concurrent": 5}');
  const r2 = initConfig(home);
  assert.equal(r2.created, false);
  assert.equal(JSON.parse(fs.readFileSync(r1.file, 'utf8')).max_concurrent, 5);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(DEFAULTS))).sort(), Object.keys(loadConfig(home)).sort());
  rmrf(path.dirname(home));
});

test('mask and redact secrets', () => {
  const cfg = { webhook_secret: 'sekret-1234', webhook_token: 'tok-5678', http_token: null, webhook_url: 'https://x' };
  const m = maskConfig(cfg);
  assert.equal(m.webhook_secret, '***');
  assert.equal(m.webhook_token, '***');
  assert.equal(m.http_token, null);
  assert.equal(redactSecrets('a sekret-1234 b tok-5678', cfg), 'a *** b ***');
});

test('getHome honours CLAUDE_CODE_MCP_HOME', () => {
  assert.equal(getHome({ CLAUDE_CODE_MCP_HOME: '/tmp/x' }), '/tmp/x');
});

test('setting_sources: default user, valid lists accepted, invalid rejected', () => {
  const home = tmpDir();
  assert.equal(loadConfig(home).setting_sources, 'user');
  writeConfig(home, { setting_sources: 'user,local' });
  assert.equal(loadConfig(home).setting_sources, 'user,local');
  for (const v of ['policy', 'user,,project', 'user,user', 42, ['user']]) {
    writeConfig(home, { setting_sources: v });
    assert.throws(() => loadConfig(home), (e) => e instanceof ConfigError && /setting_sources/.test(e.message));
  }
  rmrf(home);
});
