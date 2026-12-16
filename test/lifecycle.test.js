import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/store.js';
import { startJob, continueJob, JobError } from '../src/runner.js';
import { parseClaudeOutput, summarizeDenials } from '../src/worker.js';
import { createTools } from '../src/tools.js';
import { makeEnv, waitFor, invocations } from './helpers.js';

let env, config, store;

before(() => {
  env = makeEnv();
  process.env.CLAUDE_CODE_MCP_HOME = env.home; // safety: never the real data dir
  process.env.FAKE_CLAUDE_STATE_DIR = env.state;
  config = loadConfig(env.home);
  store = new JobStore(env.home);
});
after(() => env.cleanup());

const guardFiles = (id) => {
  try {
    return fs.readdirSync(path.join(env.home, 'tmp')).filter((f) => f.startsWith(`guard-${id}-`));
  } catch {
    return [];
  }
};
const guardRemoved = (id) => waitFor(() => guardFiles(id).length === 0);

const finished = (id) => waitFor(() => {
  const j = store.get(id);
  return j && (j.status === 'completed' || j.status === 'failed') ? j : null;
}, { timeoutMs: 60000 });

test('start returns immediately queued; completes with result, session and changed files', async () => {
  const t0 = Date.now();
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'SLEEP:300 WRITE:new.txt please', mode: 'work' });
  // Generous bound: under a loaded parallel test run spawning can take a while;
  // what matters is that start does not wait for claude (SLEEP:300 + git work).
  assert.ok(Date.now() - t0 < 5000, 'returns fast');
  assert.equal(job.status, 'queued');
  assert.equal(job.repository, env.repo);

  // Do not require observing the short-lived "running" window (it can be missed
  // by polling on a busy machine); just require the worker to have picked it up.
  const picked = await waitFor(() => {
    const j = store.get(job.job_id);
    return j.status !== 'queued' && j.worker_pid ? j : null;
  });
  assert.ok(['running', 'completed'].includes(picked.status), picked.status);

  const done = await finished(job.job_id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.exit_code, 0);
  assert.match(done.result, /resumed=none; mode=acceptEdits/);
  assert.ok(done.session_id);
  assert.equal(done.cost_usd, 0.0123);
  assert.equal(done.num_turns, 2);
  assert.deepEqual(done.permission_denials, []);
  assert.deepEqual(done.changed_files, [{ path: 'new.txt', change: '??' }]);
  assert.ok(done.git_head_before && done.git_head_before === done.git_head_after);
  assert.ok(done.started_at && done.finished_at);
  assert.equal(done.webhook.status, 'not_configured');
  assert.equal(fs.statSync(done.stdout_log).mode & 0o777, 0o600);
  // persisted on disk
  const onDisk = JSON.parse(fs.readFileSync(path.join(env.home, 'jobs', `${job.job_id}.json`), 'utf8'));
  assert.equal(onDisk.session_id, done.session_id);
  // claude got the prompt via stdin and never a bypass flag
  const inv = invocations(env.state).at(-1);
  assert.match(inv.prompt, /WRITE:new\.txt/);
  assert.ok(!inv.args.includes('--dangerously-skip-permissions'));
  assert.equal(inv.args[inv.args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(inv.args[inv.args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(fs.realpathSync(inv.cwd), env.repo);
  // path guard: --settings file was mode 600 with the PreToolUse hook, removed afterwards
  assert.ok(inv.settings && !inv.settings.error, JSON.stringify(inv.settings));
  assert.equal(inv.args[inv.args.indexOf('--settings') + 1], inv.settings.path);
  assert.equal(inv.settings.mode, 0o600);
  assert.equal(path.dirname(inv.settings.path), path.join(env.home, 'tmp'));
  assert.match(path.basename(inv.settings.path), new RegExp(`^guard-${job.job_id}-[0-9a-f]+\\.json$`));
  const hook = inv.settings.content.hooks.PreToolUse[0];
  assert.match(hook.matcher, /Read\|Write\|Edit\|MultiEdit\|NotebookEdit\|LS\|Glob\|Grep\|Bash/);
  assert.match(hook.hooks[0].command, /path-guard-hook\.js' --repo '/);
  assert.ok(hook.hooks[0].command.includes(`'${env.repo}'`));
  assert.equal(fs.statSync(path.join(env.home, 'tmp')).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(inv.settings.path), 'settings file removed after the job');
  // slot released (the worker releases it right after saving the final state)
  await waitFor(() => fs.readdirSync(path.join(env.home, 'slots')).length === 0);
});

test('continue passes --resume and records parent', async () => {
  const parent = startJob({ store, config, home: env.home, repository: env.repo, request: 'first' });
  // refuse while still queued/running
  assert.throws(() => continueJob({ store, config, home: env.home, job_id: parent.job_id, request: 'too soon' }), JobError);
  const p = await finished(parent.job_id);
  assert.equal(p.status, 'completed');

  const child = continueJob({ store, config, home: env.home, job_id: parent.job_id, request: 'second' });
  assert.equal(child.parent_job_id, parent.job_id);
  assert.equal(child.resumed_session_id, p.session_id);
  assert.equal(child.mode, 'read_only');
  const c = await finished(child.job_id);
  assert.equal(c.status, 'completed', c.error);
  assert.match(c.result, new RegExp(`resumed=${p.session_id}`));
  assert.equal(c.session_id, p.session_id);
  const inv = invocations(env.state).at(-1);
  assert.equal(inv.args[inv.args.indexOf('--resume') + 1], p.session_id);
});

test('failure path records exit code, stderr and session id', async () => {
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'FAIL:3' });
  const j = await finished(job.job_id);
  assert.equal(j.status, 'failed');
  assert.equal(j.exit_code, 3);
  assert.equal(j.is_error, true);
  assert.match(j.error, /exited with code 3/);
  assert.match(j.error, /fake failure on stderr/);
  assert.ok(j.session_id, 'session saved even on failure');
  await guardRemoved(job.job_id);
  // a failed job with a session can be continued
  const c = continueJob({ store, config, home: env.home, job_id: job.job_id, request: 'retry' });
  assert.equal((await finished(c.job_id)).status, 'completed');
});

test('unparseable output fails', async () => {
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'GARBAGE' });
  const j = await finished(job.job_id);
  assert.equal(j.status, 'failed');
  assert.match(j.error, /parse/);
});

test('timeout kills claude', async () => {
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'SLEEP:30000', timeout_seconds: 1 });
  const j = await finished(job.job_id);
  assert.equal(j.status, 'failed');
  assert.match(j.error, /timeout after 1s/);
  assert.equal(j.signal, 'SIGTERM');
  await guardRemoved(job.job_id);
});

test('committed files are reported', async () => {
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'COMMIT:committed.txt', mode: 'work' });
  const j = await finished(job.job_id);
  assert.equal(j.status, 'completed', j.error);
  assert.notEqual(j.git_head_before, j.git_head_after);
  assert.deepEqual(j.changed_files, [{ path: 'committed.txt', change: 'committed:A' }]);
});

test('start rejects invalid repository before creating a job', () => {
  const before = store.list({ limit: 100 }).length;
  assert.throws(() => startJob({ store, config, home: env.home, repository: '/etc', request: 'x' }));
  assert.equal(store.list({ limit: 100 }).length, before);
});

test('parseClaudeOutput is tolerant', () => {
  assert.equal(parseClaudeOutput('{"result":"a"}').result, 'a');
  assert.equal(parseClaudeOutput('noise\n{"result":"b"}\n').result, 'b');
  assert.equal(parseClaudeOutput('[{"type":"system"},{"type":"result","result":"c"},{"type":"x"}]').result, 'c');
  assert.equal(parseClaudeOutput(''), null);
  assert.equal(parseClaudeOutput('nope'), null);
});

test('permission_denials summarized (max 50, 200-char previews, Bash command) and returned by get_task', async () => {
  const job = startJob({ store, config, home: env.home, repository: 'repo', request: 'DENY:60' });
  const j = await finished(job.job_id);
  assert.equal(j.status, 'completed', j.error);
  assert.match(j.result, /mode=dontAsk/);
  assert.equal(j.permission_denials.length, 50);
  const [bash, write] = j.permission_denials;
  assert.equal(bash.tool_name, 'Bash');
  assert.ok(bash.input_preview.startsWith('rm -rf /tmp/x0 aaa'));
  assert.equal(bash.input_preview.length, 200);
  assert.equal(write.tool_name, 'Write');
  assert.ok(write.input_preview.startsWith('{"file_path":"/tmp/f1.txt"'));
  assert.equal(write.input_preview.length, 200);
  for (const d of j.permission_denials) assert.deepEqual(Object.keys(d).sort(), ['input_preview', 'tool_name']);

  const tools = createTools({ store, home: env.home, config });
  const payload = await tools.find((t) => t.name === 'claude_get_task').handler({ job_id: job.job_id });
  assert.equal(payload.permission_denials.length, 50);
  assert.equal(payload.permission_denials[0].tool_name, 'Bash');
});

test('summarizeDenials is defensive', () => {
  assert.deepEqual(summarizeDenials(undefined), []);
  assert.deepEqual(summarizeDenials([null, 'x', { tool_input: { a: 1 } }]), [{ tool_name: 'unknown', input_preview: '{"a":1}' }]);
  assert.deepEqual(summarizeDenials([{ tool_name: 'Bash', tool_input: { command: 'ls' } }]), [{ tool_name: 'Bash', input_preview: 'ls' }]);
});
