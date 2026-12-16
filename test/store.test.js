import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { JobStore, newJobId, isValidJobId, writeJsonAtomic } from '../src/store.js';
import { tmpDir, rmrf } from './helpers.js';

let home;
before(() => {
  home = tmpDir();
});
after(() => rmrf(home));

const fields = (extra = {}) => ({ mode: 'read_only', repository: '/x/repo', request: 'hi', timeout_seconds: 60, ...extra });

test('job_id format and validation', () => {
  const id = newJobId();
  assert.ok(isValidJobId(id), id);
  for (const bad of ['', 'job_', 'job_../../etc', 'job_a/b/c/d', 'xjob_123456', 'job_12345', `job_${'a'.repeat(65)}`, null, 42]) {
    assert.equal(isValidJobId(bad), false, String(bad));
  }
  const store = new JobStore(home);
  assert.throws(() => store.read('../../etc/passwd'), /job_id/);
  assert.throws(() => store.read('job_../../x'), /job_id/);
});

test('persistence and file modes', () => {
  const store = new JobStore(home);
  const job = store.create(fields());
  assert.equal(job.status, 'queued');
  const file = store.jobPath(job.job_id);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(home, 'jobs')).mode & 0o777, 0o700);
  const again = new JobStore(home).read(job.job_id);
  assert.deepEqual(again, job);
  assert.equal(again.webhook.status, 'not_configured');
});

test('atomic write leaves no temp files and replaces content', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'x.json');
  writeJsonAtomic(f, { a: 1 });
  writeJsonAtomic(f, { a: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['x.json']);
  rmrf(dir);
});

test('list newest first, limit and status filter', async () => {
  const h = tmpDir();
  const store = new JobStore(h);
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const j = store.create(fields());
    ids.push(j.job_id);
    await new Promise((r) => setTimeout(r, 5));
  }
  const done = store.read(ids[1]);
  done.status = 'completed';
  store.save(done);
  const all = store.list({});
  assert.deepEqual(all.map((j) => j.job_id), [...ids].reverse());
  assert.equal(store.list({ limit: 2 }).length, 2);
  assert.deepEqual(store.list({ status: 'completed' }).map((j) => j.job_id), [ids[1]]);
  assert.throws(() => store.list({ status: 'bogus' }));
  rmrf(h);
});

test('stale detection marks dead worker as failed', () => {
  const store = new JobStore(home, { staleGraceMs: 0 });
  const r = spawnSync(process.execPath, ['-e', '0']);
  const deadPid = r.pid;
  const job = store.create(fields());
  job.status = 'running';
  job.worker_pid = deadPid;
  job.started_at = new Date(Date.now() - 60_000).toISOString();
  store.save(job);
  const got = store.get(job.job_id);
  assert.equal(got.status, 'failed');
  assert.equal(got.error, 'worker process died');
  assert.equal(store.read(job.job_id).status, 'failed', 'persisted');

  // alive worker is left alone
  const live = store.create(fields());
  live.status = 'running';
  live.worker_pid = process.pid;
  store.save(live);
  assert.equal(store.get(live.job_id).status, 'running');

  // queued job never picked up by a worker
  const s2 = new JobStore(home, { workerStartGraceMs: 0 });
  const q = s2.create(fields());
  assert.equal(s2.get(q.job_id).status, 'failed');
});
