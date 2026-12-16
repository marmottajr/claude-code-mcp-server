import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/store.js';
import { startJob } from '../src/runner.js';
import crypto from 'node:crypto';
import { deliverWebhook, verifySignature, signPayload, buildWebhookBody, signGithubPayload, verifyGithubSignature } from '../src/webhook.js';
import { makeEnv, waitFor, invocations } from './helpers.js';

const SECRET = 'test-secret-not-real';
const TOKEN = 'test-token-not-real';
const envs = [];
after(() => envs.forEach((e) => e.cleanup()));

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('end-to-end: local server receives signed webhook', async () => {
  const received = [];
  const srv = await listen((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(204).end();
    });
  });
  const env = makeEnv({
    webhook_url: `http://127.0.0.1:${srv.address().port}/hook`,
    webhook_secret: SECRET,
    webhook_token: TOKEN,
  });
  envs.push(env);
  process.env.CLAUDE_CODE_MCP_HOME = env.home;
  process.env.FAKE_CLAUDE_STATE_DIR = env.state;
  const config = loadConfig(env.home);
  const store = new JobStore(env.home);
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'hello' });
  assert.equal(job.webhook.status, 'pending');
  const j = await waitFor(() => {
    const x = store.get(job.job_id);
    return x.webhook.status === 'delivered' ? x : null;
  }, { timeoutMs: 60000 });
  srv.close();
  assert.equal(j.status, 'completed');
  assert.equal(j.webhook.attempts, 1);
  assert.equal(j.webhook.last_status_code, 204);
  assert.equal(received.length, 1);
  const { headers, raw } = received[0];
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-claude-mcp-event'], 'job.finished');
  assert.match(headers['user-agent'], /^claude-code-mcp\//);
  assert.ok(headers['x-claude-mcp-delivery']);
  assert.equal(headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(verifySignature({ secret: SECRET, timestamp: headers['x-claude-mcp-timestamp'], rawBody: raw, signature: headers['x-claude-mcp-signature'] }));
  assert.ok(!verifySignature({ secret: 'wrong', timestamp: headers['x-claude-mcp-timestamp'], rawBody: raw, signature: headers['x-claude-mcp-signature'] }));
  const hubExpected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  assert.equal(headers['x-hub-signature-256'], hubExpected);
  assert.ok(verifyGithubSignature({ secret: SECRET, rawBody: raw, signature: headers['x-hub-signature-256'] }));
  const body = JSON.parse(raw);
  assert.deepEqual(Object.keys(body).sort(), ['event', 'exit_code', 'finished_at', 'is_error', 'job_id', 'mode', 'parent_job_id', 'repository_name', 'status'].sort());
  assert.equal(body.repository_name, 'repo');
  assert.equal(body.job_id, job.job_id);
  assert.ok(!raw.includes(env.repo), 'no full path');
  assert.ok(!raw.includes('fake result'), 'no result text');
});

test('unreachable webhook: failed after max attempts, job completed, claude ran once', async () => {
  // Deterministic "unreachable": an ephemeral local server (listen(0)) that drops
  // every connection, instead of relying on a fixed port being closed.
  const srv = await listen((req) => req.socket.destroy());
  srv.on('connection', (s) => s.destroy());
  const env = makeEnv({ webhook_url: `http://127.0.0.1:${srv.address().port}/hook`, webhook_secret: SECRET, webhook_max_attempts: 3, webhook_timeout_seconds: 2 });
  envs.push(env);
  process.env.CLAUDE_CODE_MCP_HOME = env.home;
  process.env.FAKE_CLAUDE_STATE_DIR = env.state;
  const config = loadConfig(env.home);
  const store = new JobStore(env.home);
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'hello' });
  // default backoff 1s + 3s between attempts
  const j = await waitFor(() => {
    const x = store.get(job.job_id);
    return x.webhook.status === 'failed' ? x : null;
  }, { timeoutMs: 60000 });
  srv.close();
  assert.equal(j.status, 'completed');
  assert.equal(j.webhook.attempts, 3);
  assert.ok(j.webhook.last_error);
  assert.ok(!JSON.stringify(j).includes(SECRET));
  assert.equal(invocations(env.state).length, 1, 'claude invoked exactly once');
});

test('deliverWebhook retries with injected delays and records attempts', async () => {
  const calls = [];
  const slept = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    return { status: calls.length < 3 ? 500 : 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const attempts = [];
  const state = await deliverWebhook(
    { job_id: 'job_123456', status: 'completed', mode: 'work', repository: '/a/b/repo' },
    { webhook_url: 'https://example.invalid/hook', webhook_secret: SECRET, webhook_max_attempts: 5, webhook_timeout_seconds: 1 },
    { fetchImpl, sleep: async (ms) => slept.push(ms), onAttempt: (s) => attempts.push(s) },
  );
  assert.equal(state.status, 'delivered');
  assert.equal(state.attempts, 3);
  assert.deepEqual(slept, [1000, 3000]);
  assert.equal(attempts.length, 3);
  assert.equal(calls[0].headers['X-Claude-MCP-Delivery'], calls[2].headers['X-Claude-MCP-Delivery']);
});

test('non-http urls are refused; not configured is a no-op', async () => {
  const s = await deliverWebhook({ job_id: 'job_123456' }, { webhook_url: 'ftp://x/y' }, { fetchImpl: () => assert.fail('no fetch') });
  assert.equal(s.status, 'failed');
  const n = await deliverWebhook({ job_id: 'job_123456' }, { webhook_url: null });
  assert.equal(n.status, 'not_configured');
});

test('verifySignature rejects stale timestamps and tampering', () => {
  const body = JSON.stringify(buildWebhookBody({ job_id: 'job_123456', status: 'completed', mode: 'work', repository: '/x/r' }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signPayload(SECRET, ts, body);
  assert.ok(verifySignature({ secret: SECRET, timestamp: ts, rawBody: body, signature: sig }));
  assert.ok(!verifySignature({ secret: SECRET, timestamp: ts, rawBody: body + ' ', signature: sig }));
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  assert.ok(!verifySignature({ secret: SECRET, timestamp: old, rawBody: body, signature: signPayload(SECRET, old, body) }));
});

async function captureHeaders(job, config) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const state = await deliverWebhook(job, { webhook_url: 'https://example.invalid/hook', ...config }, { fetchImpl, sleep: async () => {} });
  assert.equal(state.status, 'delivered');
  assert.equal(calls.length, 1);
  return calls[0];
}

const JOB = { job_id: 'job_123456', status: 'completed', mode: 'work', repository: '/a/b/repo' };

test('X-Hub-Signature-256 is sent with a secret and matches HMAC-SHA256 of the raw body sent', async () => {
  const init = await captureHeaders(JOB, { webhook_secret: SECRET });
  const sig = init.headers['X-Hub-Signature-256'];
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(init.body).digest('hex');
  assert.equal(sig, expected);
  assert.equal(sig, signGithubPayload(SECRET, init.body));
  assert.ok(verifyGithubSignature({ secret: SECRET, rawBody: init.body, signature: sig }));
  assert.ok(verifyGithubSignature({ secret: SECRET, rawBody: Buffer.from(init.body), signature: sig }));
  assert.ok(!verifyGithubSignature({ secret: 'wrong', rawBody: init.body, signature: sig }));
  assert.ok(!verifyGithubSignature({ secret: SECRET, rawBody: init.body + ' ', signature: sig }));
  // No timestamp in the GitHub-style signature; MCP signature is still sent and differs.
  assert.ok(init.headers['X-Claude-MCP-Signature']);
  assert.notEqual(init.headers['X-Claude-MCP-Signature'], sig);
  assert.ok(verifySignature({ secret: SECRET, timestamp: init.headers['X-Claude-MCP-Timestamp'], rawBody: init.body, signature: init.headers['X-Claude-MCP-Signature'] }));
});

test('X-Hub-Signature-256 changes when the body changes', async () => {
  const a = await captureHeaders(JOB, { webhook_secret: SECRET });
  const b = await captureHeaders({ ...JOB, status: 'failed', exit_code: 1 }, { webhook_secret: SECRET });
  assert.notEqual(a.body, b.body);
  assert.notEqual(a.headers['X-Hub-Signature-256'], b.headers['X-Hub-Signature-256']);
  assert.notEqual(signGithubPayload(SECRET, '{"a":1}'), signGithubPayload(SECRET, '{"a":2}'));
});

test('no signature headers without a secret; no secret nor token still delivers', async () => {
  const init = await captureHeaders(JOB, {});
  assert.equal(init.headers['X-Hub-Signature-256'], undefined);
  assert.equal(init.headers['X-Claude-MCP-Signature'], undefined);
  assert.equal(init.headers.Authorization, undefined);
  const tokenOnly = await captureHeaders(JOB, { webhook_token: TOKEN });
  assert.equal(tokenOnly.headers['X-Hub-Signature-256'], undefined);
  assert.equal(tokenOnly.headers.Authorization, `Bearer ${TOKEN}`);
});

test('Bearer only when webhook_token is set; not sent with secret only', async () => {
  const secretOnly = await captureHeaders(JOB, { webhook_secret: SECRET, webhook_token: null });
  assert.equal(secretOnly.headers.Authorization, undefined);
  assert.ok(secretOnly.headers['X-Hub-Signature-256']);
  const emptyToken = await captureHeaders(JOB, { webhook_secret: SECRET, webhook_token: '' });
  assert.equal(emptyToken.headers.Authorization, undefined);
  const both = await captureHeaders(JOB, { webhook_secret: SECRET, webhook_token: TOKEN });
  assert.equal(both.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(both.headers['X-Hub-Signature-256']);
});
