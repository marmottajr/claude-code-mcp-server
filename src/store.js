import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dirs, ensureDirs } from './config.js';

export const JOB_ID_RE = /^job_[A-Za-z0-9_-]{6,64}$/;
export const STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed']);

export function isValidJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id);
}

export function assertJobId(id) {
  if (!isValidJobId(id)) throw new Error('job_id inválido');
  return id;
}

export function newJobId(now = new Date()) {
  const ts = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 17); // YYYYMMDDHHMMSSmmm
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `job_${ts}_${rand}`;
}

/** Write JSON atomically: tmp file (mode 600) + fsync + rename. */
export function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const data = JSON.stringify(obj, null, 2) + '\n';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function emptyWebhookState(configured) {
  return {
    status: configured ? 'pending' : 'not_configured',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    delivered_at: null,
    last_attempt_at: null,
  };
}

export class JobStore {
  /**
   * @param {string} home data dir
   * @param {{staleGraceMs?: number, workerStartGraceMs?: number}} [opts]
   */
  constructor(home, opts = {}) {
    this.home = home;
    this.dirs = ensureDirs(home);
    this.staleGraceMs = opts.staleGraceMs ?? 10_000;
    this.workerStartGraceMs = opts.workerStartGraceMs ?? 120_000;
  }

  jobPath(id) {
    assertJobId(id);
    return path.join(this.dirs.jobs, `${id}.json`);
  }

  logPaths(id) {
    assertJobId(id);
    return {
      stdout: path.join(this.dirs.logs, `${id}.stdout.log`),
      stderr: path.join(this.dirs.logs, `${id}.stderr.log`),
    };
  }

  create(fields) {
    const job_id = fields.job_id ?? newJobId();
    assertJobId(job_id);
    const logs = this.logPaths(job_id);
    const job = {
      job_id,
      status: 'queued',
      mode: fields.mode,
      repository: fields.repository,
      request: fields.request,
      model: fields.model ?? null,
      parent_job_id: fields.parent_job_id ?? null,
      resumed_session_id: fields.resumed_session_id ?? null,
      session_id: null,
      result: null,
      is_error: null,
      exit_code: null,
      signal: null,
      error: null,
      cost_usd: null,
      num_turns: null,
      duration_ms: null,
      changed_files: [],
      permission_denials: [],
      git_head_before: null,
      git_head_after: null,
      created_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
      timeout_seconds: fields.timeout_seconds,
      worker_pid: null,
      claude_pid: null,
      stdout_log: logs.stdout,
      stderr_log: logs.stderr,
      webhook: emptyWebhookState(Boolean(fields.webhook_configured)),
      claude_update: null,
    };
    const file = this.jobPath(job_id);
    if (fs.existsSync(file)) throw new Error('job_id duplicado');
    writeJsonAtomic(file, job);
    return job;
  }

  save(job) {
    writeJsonAtomic(this.jobPath(job.job_id), job);
    return job;
  }

  /** Raw read, no stale detection. Returns null if missing. */
  read(id) {
    const file = this.jobPath(id);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    return JSON.parse(text);
  }

  /** Read with stale detection (queued/running job whose worker died). */
  get(id) {
    const job = this.read(id);
    if (!job) return null;
    return this.#checkStale(job);
  }

  #checkStale(job) {
    if (job.status !== 'queued' && job.status !== 'running') return job;
    const now = Date.now();
    const created = Date.parse(job.created_at) || now;
    const ref = Date.parse(job.started_at || '') || created;
    let reason = null;
    if (job.worker_pid) {
      if (now - ref >= this.staleGraceMs && !isPidAlive(job.worker_pid)) {
        reason = 'worker process died';
      }
    } else if (now - created >= this.workerStartGraceMs) {
      reason = 'worker process never started';
    }
    if (!reason) return job;
    // Re-read after the liveness check: the worker writes its final state
    // before exiting, so this closes the read/exit race.
    const fresh = this.read(job.job_id);
    if (!fresh || (fresh.status !== 'queued' && fresh.status !== 'running')) return fresh;
    fresh.status = 'failed';
    fresh.error = reason;
    fresh.finished_at = new Date().toISOString();
    this.save(fresh);
    return fresh;
  }

  list({ limit = 20, status } = {}) {
    const n = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 20));
    if (status !== undefined && status !== null && !STATUSES.includes(status)) {
      throw new Error('status inválido');
    }
    let names;
    try {
      names = fs.readdirSync(this.dirs.jobs);
    } catch {
      return [];
    }
    const jobs = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isValidJobId(id)) continue;
      try {
        const job = this.get(id);
        if (job) jobs.push(job);
      } catch {
        /* skip unreadable */
      }
    }
    jobs.sort((a, b) => {
      const c = String(b.created_at).localeCompare(String(a.created_at));
      return c !== 0 ? c : b.job_id.localeCompare(a.job_id);
    });
    return jobs.filter((j) => !status || j.status === status).slice(0, n);
  }
}
