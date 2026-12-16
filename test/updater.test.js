// Automatic Claude Code updates. Only fake binaries: fake-claude (--version reads
// <state>/version.txt) and fake-updater (configured via update_command). The real
// `claude update` is never run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, normalizeConfig, ConfigError } from '../src/config.js';
import { JobStore } from '../src/store.js';
import { startJob, continueJob } from '../src/runner.js';
import { createTools } from '../src/tools.js';
import {
  isUpdateDue,
  parseVersion,
  readUpdateState,
  maybeUpdateClaude,
  tryAcquireUpdateLock,
  releaseUpdateLock,
  updateArgv,
} from '../src/updater.js';
import { makeEnv, waitFor, invocations, updaterCalls, writeConfig } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/claude-code-mcp.js', import.meta.url));
const envs = [];
after(() => envs.forEach((e) => e.cleanup()));

function setup(extra = {}, { version = '2.1.0', mode = 'bump' } = {}) {
  const env = makeEnv({ auto_update: true, ...extra });
  envs.push(env);
  process.env.CLAUDE_CODE_MCP_HOME = env.home;
  process.env.FAKE_CLAUDE_STATE_DIR = env.state;
  fs.writeFileSync(path.join(env.state, 'version.txt'), `${version}\n`);
  fs.writeFileSync(path.join(env.state, 'updater-mode'), mode);
  const config = loadConfig(env.home);
  const store = new JobStore(env.home);
  const stateFile = path.join(env.home, 'update-state.json');
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')); // always fresh from disk
  return { env, config, store, stateFile, readState };
}

const finished = (store, id) =>
  waitFor(() => {
    const j = store.get(id);
    return j && (j.status === 'completed' || j.status === 'failed') ? j : null;
  }, { timeoutMs: 60000 });

async function runTask(ctx, request = 'hello') {
  const job = startJob({ store: ctx.store, config: ctx.config, home: ctx.env.home, repository: 'repo', request });
  return finished(ctx.store, job.job_id);
}

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', '']);
  return r.pid;
}

// ---------------------------------------------------------------- unit

test('config: update defaults and validation', () => {
  const c = normalizeConfig({});
  assert.equal(c.auto_update, true);
  assert.equal(c.update_check_interval_hours, 8);
  assert.equal(c.update_timeout_seconds, 300);
  assert.equal(c.update_command, null);
  assert.deepEqual(updateArgv(c), ['claude', 'update']);
  assert.deepEqual(updateArgv({ ...c, claude_bin: '/x/claude' }), ['/x/claude', 'update']);
  assert.deepEqual(updateArgv({ ...c, update_command: ['a', 'b'] }), ['a', 'b']);
  for (const bad of [
    { auto_update: 'yes' },
    { update_check_interval_hours: 0.5 },
    { update_check_interval_hours: '8' },
    { update_timeout_seconds: 0 },
    { update_command: 'claude update' },
    { update_command: [] },
    { update_command: [''] },
    { update_command: ['claude', 3] },
  ]) {
    assert.throws(() => normalizeConfig(bad), ConfigError, JSON.stringify(bad));
  }
  assert.equal(normalizeConfig({ update_check_interval_hours: 1 }).update_check_interval_hours, 1);
});

test('isUpdateDue and parseVersion', () => {
  const cfg = { update_check_interval_hours: 8 };
  const now = Date.parse('2026-12-08T12:00:00Z');
  assert.equal(isUpdateDue({ last_check_at: null }, cfg, now), true);
  assert.equal(isUpdateDue({ last_check_at: 'garbage' }, cfg, now), true);
  assert.equal(isUpdateDue({ last_check_at: '2026-12-08T05:00:00Z' }, cfg, now), false);
  assert.equal(isUpdateDue({ last_check_at: '2026-12-08T04:00:00Z' }, cfg, now), true);
  assert.equal(isUpdateDue({ last_check_at: '2026-12-09T12:00:00Z' }, cfg, now), true, 'future -> due');
  assert.equal(parseVersion('2.1.34 (Claude Code)'), '2.1.34');
  assert.equal(parseVersion('nope'), null);
});

test('update lock: exclusive, stale lock (dead pid) reclaimed', () => {
  const { env, config } = setup();
  const lockFile = path.join(env.home, 'update.lock');
  const a = tryAcquireUpdateLock(env.home, config);
  assert.equal(a, lockFile);
  assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600);
  assert.equal(tryAcquireUpdateLock(env.home, config), null, 'held by a live pid');
  releaseUpdateLock(a);
  assert.ok(!fs.existsSync(lockFile));
  fs.writeFileSync(lockFile, String(deadPid()));
  const b = tryAcquireUpdateLock(env.home, config);
  assert.equal(b, lockFile, 'stale lock reclaimed');
  assert.equal(fs.readFileSync(lockFile, 'utf8'), String(process.pid));
  releaseUpdateLock(b);
});

// ---------------------------------------------------------------- end to end (worker)

test('due -> updater invoked once before claude; state persisted (updated + versions); job.claude_update', async () => {
  const ctx = setup();
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.equal(updaterCalls(ctx.env.state), 1);
  assert.deepEqual(j.claude_update, { checked: true, result: 'updated', version_before: '2.1.0', version_after: '2.1.1', error: null });
  const inv = invocations(ctx.env.state);
  assert.equal(inv.length, 1, 'claude ran exactly once');
  assert.equal(inv[0].updating, false, 'claude never ran during the update');

  const s = ctx.readState();
  assert.equal(fs.statSync(ctx.stateFile).mode & 0o777, 0o600);
  assert.equal(s.last_result, 'updated');
  assert.equal(s.version_before, '2.1.0');
  assert.equal(s.version_after, '2.1.1');
  assert.equal(s.last_error, null);
  assert.equal(s.consecutive_failures, 0);
  assert.ok(s.last_check_at && s.last_attempt_at && s.last_success_at);
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].result, 'updated');
  assert.ok(!fs.existsSync(path.join(ctx.env.home, 'update.lock')), 'lock released');

  // get_task returns it
  const tools = createTools({ store: ctx.store, home: ctx.env.home, config: ctx.config });
  const payload = await tools.find((t) => t.name === 'claude_get_task').handler({ job_id: j.job_id });
  assert.equal(payload.claude_update.result, 'updated');

  // next task (continue) is not due: updater not invoked again
  const c = continueJob({ store: ctx.store, config: ctx.config, home: ctx.env.home, job_id: j.job_id, request: 'again' });
  const cj = await finished(ctx.store, c.job_id);
  assert.equal(cj.status, 'completed', cj.error);
  assert.deepEqual(cj.claude_update, { checked: false, reason: 'not_due' });
  assert.equal(updaterCalls(ctx.env.state), 1);
});

test('not due -> updater not invoked', async () => {
  const ctx = setup();
  fs.writeFileSync(ctx.stateFile, JSON.stringify({ last_check_at: new Date(Date.now() - 3600_000).toISOString(), last_result: 'up_to_date', history: [] }), { mode: 0o600 });
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.deepEqual(j.claude_update, { checked: false, reason: 'not_due' });
  assert.equal(updaterCalls(ctx.env.state), 0);
  // interval elapsed -> due again
  const s = ctx.readState();
  s.last_check_at = new Date(Date.now() - 9 * 3600_000).toISOString();
  fs.writeFileSync(ctx.stateFile, JSON.stringify(s), { mode: 0o600 });
  const j2 = await runTask(ctx);
  assert.equal(j2.claude_update.checked, true);
  assert.equal(updaterCalls(ctx.env.state), 1);
});

test('up_to_date path', async () => {
  const ctx = setup({}, { mode: 'noop', version: '2.1.40' });
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.deepEqual(j.claude_update, { checked: true, result: 'up_to_date', version_before: '2.1.40', version_after: '2.1.40', error: null });
  const s = ctx.readState();
  assert.equal(s.last_result, 'up_to_date');
  assert.ok(s.last_success_at);
});

test('failure is recorded, counts as a check, job still completes with claude run exactly once', async () => {
  const ctx = setup({ webhook_secret: 'very-secret-value-123' }, { mode: 'fail' });
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.equal(j.claude_update.checked, true);
  assert.equal(j.claude_update.result, 'failed');
  assert.match(j.claude_update.error, /código 1/);
  assert.match(j.claude_update.error, /network unreachable/);
  assert.equal(invocations(ctx.env.state).length, 1);
  const s = ctx.readState();
  assert.equal(s.last_result, 'failed');
  assert.ok(s.last_check_at, 'failed check sets last_check_at');
  assert.equal(s.last_success_at, null);
  assert.equal(s.consecutive_failures, 1);
  assert.ok(s.last_error.length <= 1000);
  assert.ok(!fs.readFileSync(ctx.stateFile, 'utf8').includes('very-secret-value-123'));
  // not retried on the next task (interval not elapsed)
  const j2 = await runTask(ctx);
  assert.deepEqual(j2.claude_update, { checked: false, reason: 'not_due' });
  assert.equal(updaterCalls(ctx.env.state), 1);
});

test('missing update binary is a recorded failure, never a job failure', async () => {
  const ctx = setup({ update_command: ['/nonexistent/claude-updater-xyz'] });
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.equal(j.claude_update.result, 'failed');
  assert.equal(ctx.readState().last_result, 'failed');
});

test('timeout -> killed and recorded as failed; job completes', async () => {
  const ctx = setup({ update_timeout_seconds: 1 }, { mode: 'sleep' });
  const t0 = Date.now();
  const j = await runTask(ctx);
  assert.equal(j.status, 'completed', j.error);
  assert.equal(j.claude_update.result, 'failed');
  assert.match(j.claude_update.error, /timeout após 1s/);
  assert.ok(Date.now() - t0 < 30000, 'did not wait for the 60 s sleep');
  assert.equal(ctx.readState().last_result, 'failed');
  assert.equal(invocations(ctx.env.state).length, 1);
  // the updater process group was killed
  await waitFor(() => !fs.existsSync(path.join(ctx.env.state, 'updating')));
});

test('busy (live slot held) -> skipped_busy, updater not invoked, last_check_at unchanged', async () => {
  const ctx = setup();
  const slot = path.join(ctx.env.home, 'slots', 'slot-0.lock');
  fs.writeFileSync(slot, String(process.pid), { mode: 0o600 }); // a "running" job: this live process
  try {
    const j = await runTask(ctx);
    assert.equal(j.status, 'completed', j.error);
    assert.deepEqual(j.claude_update, { checked: false, reason: 'busy' });
    assert.equal(updaterCalls(ctx.env.state), 0);
    const s = ctx.readState();
    assert.equal(s.last_result, 'skipped_busy');
    assert.ok(s.last_attempt_at);
    assert.equal(s.last_check_at, null, 'next task retries');
  } finally {
    fs.rmSync(slot, { force: true });
  }
  // next task, nothing running -> the update happens
  const j2 = await runTask(ctx);
  assert.equal(j2.claude_update.result, 'updated');
  assert.equal(updaterCalls(ctx.env.state), 1);
});

test('workers wait for a live update.lock before taking a slot', async () => {
  const ctx = setup({ auto_update: false });
  const lockFile = path.join(ctx.env.home, 'update.lock');
  fs.writeFileSync(lockFile, String(process.pid), { mode: 0o600 });
  const job = startJob({ store: ctx.store, config: ctx.config, home: ctx.env.home, repository: 'repo', request: 'x' });
  try {
    await waitFor(() => ctx.store.get(job.job_id)?.claude_update); // worker passed the update step
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(ctx.store.get(job.job_id).status, 'queued', 'no slot while updating');
    assert.equal(invocations(ctx.env.state).length, 0);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  const j = await finished(ctx.store, job.job_id);
  assert.equal(j.status, 'completed', j.error);
});

test('two concurrent tasks -> updater invoked at most once, no claude during update', async () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.env.state, 'updater-delay-ms'), '1500');
  const a = startJob({ store: ctx.store, config: ctx.config, home: ctx.env.home, repository: 'repo', request: 'a' });
  const b = startJob({ store: ctx.store, config: ctx.config, home: ctx.env.home, repository: 'repo', request: 'b' });
  const [ja, jb] = await Promise.all([finished(ctx.store, a.job_id), finished(ctx.store, b.job_id)]);
  assert.equal(ja.status, 'completed', ja.error);
  assert.equal(jb.status, 'completed', jb.error);
  assert.equal(updaterCalls(ctx.env.state), 1);
  const results = [ja.claude_update, jb.claude_update];
  assert.equal(results.filter((r) => r.checked).length, 1);
  for (const r of results.filter((x) => !x.checked)) assert.ok(['locked', 'not_due'].includes(r.reason), r.reason);
  const inv = invocations(ctx.env.state);
  assert.equal(inv.length, 2);
  assert.ok(inv.every((i) => i.updating === false), 'no claude started mid-update');
  assert.equal(ctx.readState().history.length, 1);
});

test('auto_update false -> never invoked; state says disabled', async () => {
  const ctx = setup({ auto_update: false });
  const j = await runTask(ctx);
  const j2 = await runTask(ctx);
  assert.deepEqual(j.claude_update, { checked: false, reason: 'disabled' });
  assert.deepEqual(j2.claude_update, { checked: false, reason: 'disabled' });
  assert.equal(updaterCalls(ctx.env.state), 0);
  assert.equal(ctx.readState().last_result, 'disabled');
});

test('maybeUpdateClaude never throws (broken data dir)', async () => {
  const ctx = setup();
  const blocker = path.join(ctx.env.base, 'plain-file');
  fs.writeFileSync(blocker, 'x');
  const r = await maybeUpdateClaude({ home: path.join(blocker, 'home'), config: ctx.config });
  assert.equal(r.checked, true);
  assert.equal(r.result, 'failed');
  assert.equal(updaterCalls(ctx.env.state), 0);
});

// ---------------------------------------------------------------- CLI (separate processes)

test('CLI update-check / update-status; state persists across processes', () => {
  const ctx = setup();
  const env = { ...process.env, CLAUDE_CODE_MCP_HOME: ctx.env.home, FAKE_CLAUDE_STATE_DIR: ctx.env.state };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8' }));

  const first = cli('update-check');
  assert.equal(first.outcome.result, 'updated');
  assert.equal(updaterCalls(ctx.env.state), 1);

  const second = cli('update-check');
  assert.deepEqual(second.outcome, { checked: false, reason: 'not_due' });
  assert.equal(updaterCalls(ctx.env.state), 1);

  const forced = cli('update-check', '--force');
  assert.equal(forced.outcome.result, 'updated');
  assert.equal(forced.outcome.version_after, '2.1.2');
  assert.equal(updaterCalls(ctx.env.state), 2);

  // --force still respects the busy rule
  const slot = path.join(ctx.env.home, 'slots', 'slot-1.lock');
  fs.writeFileSync(slot, String(process.pid), { mode: 0o600 });
  try {
    assert.deepEqual(cli('update-check', '--force').outcome, { checked: false, reason: 'busy' });
  } finally {
    fs.rmSync(slot, { force: true });
  }
  assert.equal(updaterCalls(ctx.env.state), 2);

  const status = cli('update-status');
  assert.equal(status.state_file, ctx.stateFile);
  assert.equal(status.auto_update, true);
  assert.deepEqual(status.update_command, ctx.config.update_command);
  assert.equal(status.last_result, 'skipped_busy');
  assert.equal(status.version_after, '2.1.2');
  assert.equal(status.history.length, 3);
  assert.deepEqual(readUpdateState(ctx.env.home).history.map((h) => h.result), ['updated', 'updated', 'skipped_busy']);
});

test('history keeps the last 20 entries', () => {
  const ctx = setup();
  const env = { ...process.env, CLAUDE_CODE_MCP_HOME: ctx.env.home, FAKE_CLAUDE_STATE_DIR: ctx.env.state };
  const history = Array.from({ length: 20 }, (_, i) => ({ at: new Date(i * 1000).toISOString(), result: 'up_to_date' }));
  fs.writeFileSync(ctx.stateFile, JSON.stringify({ history }), { mode: 0o600 });
  execFileSync(process.execPath, [BIN, 'update-check', '--force'], { env });
  const s = ctx.readState();
  assert.equal(s.history.length, 20);
  assert.equal(s.history.at(-1).result, 'updated');
  assert.equal(s.history[0].at, history[1].at);
});

test('config file with update keys loads (example config is valid)', () => {
  const ctx = setup();
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeConfig(ctx.env.home, { ...example, allowed_roots: [ctx.env.root] });
  const c = loadConfig(ctx.env.home);
  assert.equal(c.auto_update, true);
  assert.equal(c.update_check_interval_hours, 8);
  assert.equal(c.update_timeout_seconds, 300);
  assert.equal(c.update_command, null);
});
