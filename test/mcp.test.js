import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/store.js';
import { createTools } from '../src/tools.js';
import { createMcpServer, createHttpTransport } from '../src/mcp.js';
import { makeEnv, waitFor } from './helpers.js';

const HTTP_TOKEN = 'http-token-for-tests-only-0123456789';
let env, server, store, config;

before(() => {
  env = makeEnv({ http_token: HTTP_TOKEN });
  process.env.CLAUDE_CODE_MCP_HOME = env.home;
  process.env.FAKE_CLAUDE_STATE_DIR = env.state;
  config = loadConfig(env.home);
  store = new JobStore(env.home);
  server = createMcpServer({ tools: createTools({ home: env.home, config, store }), config });
});
after(() => env.cleanup());

const call = (name, args, id = 1) => server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize negotiates protocol version', async () => {
  for (const v of ['2024-11-05', '2025-03-26', '2025-06-18']) {
    const r = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v, capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(r.result.protocolVersion, v);
    assert.deepEqual(r.result.capabilities, { tools: {} });
    assert.equal(r.result.serverInfo.name, 'claude-code-mcp');
  }
  const r = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await server.handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
});

test('tools/list returns the 4 tools', async () => {
  const r = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(r.result.tools.map((t) => t.name).sort(), ['claude_continue_task', 'claude_get_task', 'claude_list_tasks', 'claude_start_task']);
  for (const t of r.result.tools) assert.equal(t.inputSchema.type, 'object');
});

test('unknown method, parse error, invalid request', async () => {
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 1, method: 'nope' })).error.code, -32601);
  assert.equal((await server.handleText('{bad json')).error.code, -32700);
  assert.equal((await server.handle({ id: 1, method: 'ping' })).error.code, -32600);
  const batch = await server.handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(batch.length, 1);
});

test('tools/call validation errors', async () => {
  assert.equal((await call('no_such_tool', {})).error.code, -32602);
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })).error.code, -32602);
  const cases = [
    ['claude_start_task', { request: 'x' }, /repository/],
    ['claude_start_task', { repository: 'repo' }, /request/],
    ['claude_start_task', { repository: 'repo', request: 'x', mode: 'yolo' }, /mode/],
    ['claude_start_task', { repository: 'repo', request: 'x'.repeat(50001) }, /50000/],
    ['claude_start_task', { repository: 'repo', request: 'x', extra: 1 }, /unknown parameter/],
    ['claude_start_task', { repository: '/etc', request: 'x' }, /outside the allowed roots/],
    ['claude_start_task', { repository: '../x', request: 'x' }, /\.\./],
    ['claude_get_task', { job_id: '../../etc/passwd' }, /invalid job_id/],
    ['claude_get_task', { job_id: 'job_doesnotexist' }, /not found/],
    ['claude_list_tasks', { status: 'weird' }, /status/],
  ];
  for (const [name, args, re] of cases) {
    const r = await call(name, args);
    assert.equal(r.result.isError, true, `${name} ${JSON.stringify(args).slice(0, 80)}`);
    assert.match(r.result.content[0].text, re);
  }
});

test('tools/call happy path: start, get, list', async () => {
  const r = await call('claude_start_task', { repository: 'repo', request: 'hi there', timeout_seconds: 999999 });
  assert.ok(!r.result.isError, r.result.content[0].text);
  const s = r.result.structuredContent;
  assert.equal(s.status, 'queued');
  assert.equal(s.timeout_seconds, 7200, 'clamped');
  assert.deepEqual(JSON.parse(r.result.content[0].text), s);
  const done = await waitFor(async () => {
    const g = (await call('claude_get_task', { job_id: s.job_id, max_result_chars: 5 })).result.structuredContent;
    return g.status === 'completed' ? g : null;
  }, { timeoutMs: 60000 });
  assert.equal(done.result.length, 5);
  assert.equal(done.result_truncated, true);
  const noRes = (await call('claude_get_task', { job_id: s.job_id, include_result: false })).result.structuredContent;
  assert.equal(noRes.result, undefined);
  const list = (await call('claude_list_tasks', { limit: 5 })).result.structuredContent;
  assert.equal(list.jobs[0].job_id, s.job_id);
  assert.equal(list.jobs[0].request_preview, 'hi there');
});

test('stdio transport speaks newline-delimited JSON', async () => {
  const bin = fileURLToPath(new URL('../bin/claude-code-mcp.js', import.meta.url));
  const child = spawn(process.execPath, [bin, 'stdio'], { env: { ...process.env, CLAUDE_CODE_MCP_HOME: env.home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  try {
    await waitFor(() => out.split('\n').filter(Boolean).length >= 2, { timeoutMs: 60000 });
  } finally {
    child.kill();
  }
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[0].result.protocolVersion, '2025-03-26');
  assert.equal(lines[1].result.tools.length, 4);
});

test('http transport: auth, health, binding', async () => {
  assert.throws(() => createHttpTransport(server, { token: HTTP_TOKEN, host: '0.0.0.0' }), /127\.0\.0\.1/);
  assert.throws(() => createHttpTransport(server, { token: null }), /http_token/);
  const t = createHttpTransport(server, { token: HTTP_TOKEN, port: 0 });
  const addr = await t.listen();
  assert.equal(addr.address, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const post = (headers, b = body) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: b });
  try {
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });

    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await post({ Authorization: `Basic ${HTTP_TOKEN}` })).status, 401);
    const ok = await post({ Authorization: `Bearer ${HTTP_TOKEN}` });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /application\/json/);
    assert.equal((await ok.json()).result.tools.length, 4);

    const notif = await post({ Authorization: `Bearer ${HTTP_TOKEN}` }, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    assert.equal(notif.status, 202);
    const big = await post({ Authorization: `Bearer ${HTTP_TOKEN}` }, 'x'.repeat(1024 * 1024 + 10)).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    assert.equal((await post({ Authorization: `Bearer ${HTTP_TOKEN}`, Origin: 'https://evil.example' })).status, 403);
  } finally {
    await t.close();
  }
});
