import crypto from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { VERSION } from './config.js';

export const DEFAULT_DELAYS_MS = Object.freeze([1000, 3000, 9000]);

/** Minimal body: no result text, no full paths. */
export function buildWebhookBody(job) {
  return {
    event: 'job.finished',
    job_id: job.job_id,
    status: job.status,
    exit_code: job.exit_code ?? null,
    mode: job.mode,
    repository_name: job.repository ? path.basename(job.repository) : null,
    parent_job_id: job.parent_job_id ?? null,
    finished_at: job.finished_at ?? null,
    is_error: job.is_error ?? null,
  };
}

export function signPayload(secret, timestamp, rawBody) {
  const mac = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${mac}`;
}

/**
 * Verifies X-Claude-MCP-Signature. rawBody must be the exact bytes received.
 * Rejects timestamps older/newer than toleranceSeconds (replay protection).
 */
export function verifySignature({ secret, timestamp, rawBody, signature, toleranceSeconds = 300, now = Date.now() }) {
  if (!secret || !timestamp || typeof signature !== 'string' || rawBody === undefined) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return false;
  if (toleranceSeconds > 0 && Math.abs(Math.floor(now / 1000) - ts) > toleranceSeconds) return false;
  const expected = Buffer.from(signPayload(secret, String(timestamp), String(rawBody)));
  const got = Buffer.from(signature);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/**
 * GitHub-style signature (X-Hub-Signature-256): HMAC-SHA256 over the raw body
 * only, no timestamp. rawBody must be the exact string/bytes sent.
 */
export function signGithubPayload(secret, rawBody) {
  const mac = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${mac}`;
}

/** Verifies X-Hub-Signature-256 in constant time. rawBody must be the exact bytes received. */
export function verifyGithubSignature({ secret, rawBody, signature }) {
  if (!secret || typeof signature !== 'string' || rawBody === undefined || rawBody === null) return false;
  const expected = Buffer.from(signGithubPayload(secret, Buffer.isBuffer(rawBody) ? rawBody : String(rawBody)));
  const got = Buffer.from(signature);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

export function isAllowedWebhookUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function describeError(e) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  const code = e?.cause?.code || e?.code;
  return code ? `${e.message} (${code})` : String(e?.message || e);
}

/**
 * Delivers the job.finished webhook with retries. Never throws.
 * @param {object} job
 * @param {object} config
 * @param {{delaysMs?: number[], fetchImpl?: Function, sleep?: Function, onAttempt?: Function}} [opts]
 * @returns {Promise<object>} webhook state
 */
export async function deliverWebhook(job, config, opts = {}) {
  const state = {
    status: 'not_configured',
    attempts: 0,
    last_status_code: null,
    last_error: null,
    delivered_at: null,
    last_attempt_at: null,
  };
  if (!config.webhook_url) return state;
  if (!isAllowedWebhookUrl(config.webhook_url)) {
    state.status = 'failed';
    state.last_error = 'webhook_url must be http(s)';
    return state;
  }
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleep = opts.sleep ?? sleepMs;
  const maxAttempts = Math.max(1, config.webhook_max_attempts ?? 3);
  const timeoutMs = Math.max(1, config.webhook_timeout_seconds ?? 10) * 1000;
  const rawBody = JSON.stringify(buildWebhookBody(job));
  const deliveryId = crypto.randomUUID();
  state.status = 'pending';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': `claude-code-mcp/${VERSION}`,
      'X-Claude-MCP-Event': 'job.finished',
      'X-Claude-MCP-Delivery': deliveryId,
      'X-Claude-MCP-Timestamp': timestamp,
    };
    if (config.webhook_secret) {
      headers['X-Claude-MCP-Signature'] = signPayload(config.webhook_secret, timestamp, rawBody);
      headers['X-Hub-Signature-256'] = signGithubPayload(config.webhook_secret, rawBody);
    }
    if (config.webhook_token) headers.Authorization = `Bearer ${config.webhook_token}`;

    state.attempts = attempt;
    state.last_attempt_at = new Date().toISOString();
    try {
      const res = await fetchImpl(config.webhook_url, {
        method: 'POST',
        headers,
        body: rawBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      state.last_status_code = res.status;
      try {
        await res.arrayBuffer();
      } catch {
        /* ignore body */
      }
      if (res.status >= 200 && res.status < 300) {
        state.status = 'delivered';
        state.last_error = null;
        state.delivered_at = new Date().toISOString();
        await opts.onAttempt?.({ ...state });
        return state;
      }
      state.last_error = `HTTP ${res.status}`;
    } catch (e) {
      state.last_status_code = null;
      state.last_error = describeError(e);
    }
    const last = attempt === maxAttempts;
    if (last) state.status = 'failed';
    await opts.onAttempt?.({ ...state });
    if (!last) await sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 0);
  }
  return state;
}
