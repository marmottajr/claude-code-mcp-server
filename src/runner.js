import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRepository } from './paths.js';
import { MODES } from './claude-args.js';

export const BIN_PATH = fileURLToPath(new URL('../bin/claude-code-mcp.js', import.meta.url));

export class JobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JobError';
  }
}

export function clampTimeout(value, config) {
  if (value === undefined || value === null) {
    return Math.min(config.default_timeout_seconds, config.max_timeout_seconds);
  }
  if (!Number.isInteger(value) || value < 1) throw new JobError('timeout_seconds deve ser inteiro >= 1');
  return Math.min(value, config.max_timeout_seconds);
}

/**
 * Spawns the detached worker (`node bin/claude-code-mcp.js worker <id>`).
 * The worker records its own pid in the job file (avoids a write race here).
 */
export function spawnWorker(jobId, { home, env = process.env } = {}) {
  const child = spawn(process.execPath, [BIN_PATH, 'worker', jobId], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, CLAUDE_CODE_MCP_HOME: home },
    cwd: home,
  });
  child.on('error', () => {
    /* stale detection will mark the job failed */
  });
  child.unref();
  return child.pid ?? null;
}

/** Creates a queued job and starts its worker. Returns immediately. */
export function startJob({ store, config, home, repository, request, mode = 'read_only', timeout_seconds, model = null, parent = null }) {
  if (!MODES.includes(mode)) throw new JobError(`mode inválido: ${mode}`);
  if (typeof request !== 'string' || request.trim() === '') throw new JobError('request é obrigatório');
  if (request.length > 50000) throw new JobError('request excede 50000 caracteres');
  const repo = resolveRepository(repository, config);
  const job = store.create({
    mode,
    repository: repo,
    request,
    model: model ?? null,
    parent_job_id: parent?.job_id ?? null,
    resumed_session_id: parent?.session_id ?? null,
    timeout_seconds: clampTimeout(timeout_seconds, config),
    webhook_configured: Boolean(config.webhook_url),
  });
  const pid = spawnWorker(job.job_id, { home });
  if (!pid) {
    job.status = 'failed';
    job.error = 'failed to spawn worker process';
    job.finished_at = new Date().toISOString();
    store.save(job);
  }
  return job;
}

/** Continues a finished job (new job with --resume <session_id>). */
export function continueJob({ store, config, home, job_id, request, mode, timeout_seconds }) {
  const parent = store.get(job_id);
  if (!parent) throw new JobError('job não encontrado');
  if (parent.status === 'queued' || parent.status === 'running') {
    throw new JobError(`job ${job_id} ainda está ${parent.status}; aguarde terminar`);
  }
  if (!parent.session_id) throw new JobError(`job ${job_id} não tem session_id para retomar`);
  return startJob({
    store,
    config,
    home,
    repository: parent.repository,
    request,
    mode: mode ?? parent.mode,
    timeout_seconds,
    model: parent.model ?? null,
    parent,
  });
}
