import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig, getHome, redactSecrets } from './config.js';
import { childPath, childEnv, resolveExecutable } from './proc.js';
import { maybeUpdateClaude, isUpdateLockActive } from './updater.js';
import { JobStore, isPidAlive, emptyWebhookState } from './store.js';
import { buildClaudeArgs, buildGuardSettings } from './claude-args.js';
import { deliverWebhook } from './webhook.js';

const KILL_GRACE_MS = 10_000;
const SLOT_POLL_MS = 1000;
const MAX_HASH_FILES = 5000;
const MAX_HASH_BYTES = 20 * 1024 * 1024;
const MAX_STDOUT_READ = 50 * 1024 * 1024;
export const GUARD_HOOK_PATH = fileURLToPath(new URL('./path-guard-hook.js', import.meta.url));

export { childPath, childEnv, resolveExecutable };

// ---------------------------------------------------------------- slots

function slotFile(slotsDir, i) {
  return path.join(slotsDir, `slot-${i}.lock`);
}

function readPid(file) {
  try {
    return parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
  } catch {
    return NaN;
  }
}

function tryAcquire(slotsDir, max) {
  for (let i = 0; i < max; i++) {
    const file = slotFile(slotsDir, i);
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return file;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const pid = readPid(file);
    if (Number.isInteger(pid) && isPidAlive(pid)) continue;
    // Stale lock: move it aside atomically, verify it is the stale one.
    const aside = `${file}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      continue;
    }
    const movedPid = readPid(aside);
    if (Number.isInteger(movedPid) && isPidAlive(movedPid)) {
      // Raced with another reclaimer; put it back if the slot is still free.
      try {
        fs.linkSync(aside, file);
      } catch {
        /* ignore */
      }
      fs.rmSync(aside, { force: true });
      continue;
    }
    fs.rmSync(aside, { force: true });
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return file;
    } catch {
      /* someone else got it */
    }
  }
  return null;
}

/**
 * Waits for a free slot. If `updateLocked` is given, never takes a slot while it
 * returns true; the check is repeated after the slot file is created (the updater
 * checks slots after taking its lock), so a claude job never starts mid-update.
 */
export async function acquireSlot(slotsDir, max, { pollMs = SLOT_POLL_MS, updateLocked = null } = {}) {
  for (;;) {
    if (!updateLocked?.()) {
      const f = tryAcquire(slotsDir, max);
      if (f) {
        if (!updateLocked?.()) return f;
        releaseSlot(f);
      }
    }
    await sleep(pollMs);
  }
}

export function releaseSlot(file) {
  if (!file) return;
  if (readPid(file) === process.pid) fs.rmSync(file, { force: true });
}

// ---------------------------------------------------------------- git

function git(repo, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (e) {
    if (allowFail) return null;
    throw e;
  }
}

/** Parses `git status --porcelain=v1 -z` into Map(path -> "XY"). */
export function parsePorcelainZ(out) {
  const map = new Map();
  if (!out) return map;
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const p = entry.slice(3);
    map.set(p, xy);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // skip the "from" path
  }
  return map;
}

function hashFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    if (!st.isFile()) return `type:${st.mode & 0o170000}`;
    if (st.size > MAX_HASH_BYTES) return `big:${st.size}:${st.mtimeMs}`;
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

export function gitSnapshot(repo) {
  const headOut = git(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
  const head = headOut ? headOut.trim() || null : null;
  const top = (git(repo, ['rev-parse', '--show-toplevel'], { allowFail: true }) || '').trim() || repo;
  const statusOut = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFail: true }) || '';
  const status = parsePorcelainZ(statusOut);
  const hashes = new Map();
  let n = 0;
  for (const p of status.keys()) {
    if (n++ >= MAX_HASH_FILES) break;
    hashes.set(p, hashFile(path.join(top, p)));
  }
  return { head, top, status, hashes };
}

export function computeChangedFiles(repo, before, after) {
  const out = new Map();
  if (before.head && after.head && before.head !== after.head) {
    const diff = git(repo, ['diff', '--name-status', '-z', '--no-renames', before.head, after.head], { allowFail: true }) || '';
    const parts = diff.split('\0').filter((s) => s !== '');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      out.set(parts[i + 1], { path: parts[i + 1], change: `committed:${parts[i]}` });
    }
  } else if (!before.head && after.head) {
    const files = git(repo, ['show', '--name-status', '-z', '--format=', '--no-renames', after.head], { allowFail: true }) || '';
    const parts = files.split('\0').filter((s) => s !== '');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      out.set(parts[i + 1], { path: parts[i + 1], change: `committed:${parts[i]}` });
    }
  }
  const paths = new Set([...before.status.keys(), ...after.status.keys()]);
  for (const p of paths) {
    const sb = before.status.get(p);
    const sa = after.status.get(p);
    const hb = before.hashes.get(p);
    const ha = after.hashes.get(p);
    if (sb === sa && hb === ha) continue;
    const change = sa ? sa.trim() || 'modified' : 'clean';
    if (!out.has(p) || sa) out.set(p, { path: p, change });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------- output

export const MAX_DENIALS = 50;
export const DENIAL_PREVIEW_CHARS = 200;

/**
 * Summarizes claude's `permission_denials` ([{tool_name, tool_use_id, tool_input}])
 * into at most MAX_DENIALS entries of {tool_name, input_preview}.
 * input_preview = tool_input.command for Bash, else the tool_input JSON; truncated.
 */
export function summarizeDenials(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list) {
    if (out.length >= MAX_DENIALS) break;
    if (!d || typeof d !== 'object') continue;
    const tool_name = typeof d.tool_name === 'string' ? d.tool_name.slice(0, 200) : 'unknown';
    const input = d.tool_input;
    let preview;
    if (tool_name === 'Bash' && input && typeof input.command === 'string') {
      preview = input.command;
    } else {
      try {
        preview = JSON.stringify(input ?? null) ?? '';
      } catch {
        preview = '';
      }
    }
    out.push({ tool_name, input_preview: preview.slice(0, DENIAL_PREVIEW_CHARS) });
  }
  return out;
}

/** Tolerant parser for `claude --output-format json` stdout. */
export function parseClaudeOutput(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  const pick = (v) => {
    if (Array.isArray(v)) {
      const results = v.filter((x) => x && typeof x === 'object' && x.type === 'result');
      return results.length ? results[results.length - 1] : v.length ? v[v.length - 1] : null;
    }
    return v && typeof v === 'object' ? v : null;
  };
  try {
    return pick(JSON.parse(t));
  } catch {
    /* try line by line */
  }
  const lines = t.split(/\r?\n/).reverse();
  for (const line of lines) {
    const l = line.trim();
    if (!l.startsWith('{') && !l.startsWith('[')) continue;
    try {
      const v = pick(JSON.parse(l));
      if (v) return v;
    } catch {
      /* continue */
    }
  }
  return null;
}

function readTail(file, bytes) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(bytes, st.size);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readHead(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- path guard settings

/**
 * Writes the --settings file with the path guard hook to <home>/tmp (dir 700,
 * file 600, exclusive create). Returns its path. The repo is passed by real path.
 */
export function writeGuardSettings(home, jobId, repo) {
  const dir = path.join(home, 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const realRepo = fs.realpathSync.native(repo);
  const settings = buildGuardSettings({ repo: realRepo, nodeBin: process.execPath, hookPath: GUARD_HOOK_PATH, mcpHome: home });
  const file = path.join(dir, `guard-${jobId}-${crypto.randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
  return file;
}

export function removeGuardSettings(file) {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------- run claude

function killGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* gone */
    }
  }
}

function runClaude({ bin, args, cwd, env, prompt, stdoutFile, stderrFile, timeoutMs, onSpawn }) {
  return new Promise((resolve) => {
    const outFd = fs.openSync(stdoutFile, 'w', 0o600);
    const errFd = fs.openSync(stderrFile, 'w', 0o600);
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['pipe', outFd, errFd], detached: true });
    } catch (e) {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      resolve({ code: null, signal: null, timedOut: false, spawnError: e.message });
      return;
    }
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    let timedOut = false;
    let killTimer = null;
    let done = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS);
    }, timeoutMs);
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(r);
    };
    child.on('error', (e) => finish({ code: null, signal: null, timedOut, spawnError: e.message }));
    child.on('exit', (code, signal) => finish({ code, signal, timedOut }));
    if (child.pid) onSpawn?.(child.pid);
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

/**
 * Runs the job end to end. Never re-runs claude because of a webhook failure.
 * @param {string} jobId
 * @param {{home?: string, webhookDelaysMs?: number[]}} [opts]
 */
export async function runWorker(jobId, opts = {}) {
  const home = opts.home ?? getHome();
  const store = new JobStore(home);
  const job = store.read(jobId);
  if (!job) throw new Error('job não encontrado');
  if (job.status !== 'queued') return job;

  job.worker_pid = process.pid;
  store.save(job);

  let config = null;
  const fail = (msg) => {
    job.status = 'failed';
    job.error = redactSecrets(msg, config);
    job.finished_at = new Date().toISOString();
    store.save(job);
  };

  try {
    config = loadConfig(home);
  } catch (e) {
    fail(`config error: ${e.message}`);
    return job;
  }

  // Automatic Claude Code update check: first thing, before taking a slot.
  // Never blocks or fails the job (maybeUpdateClaude never throws).
  try {
    job.claude_update = await maybeUpdateClaude({ home, config });
  } catch (e) {
    job.claude_update = { checked: true, result: 'failed', version_before: null, version_after: null, error: redactSecrets(String(e?.message || e), config).slice(0, 1000) };
  }
  store.save(job);

  let slot = null;
  let settingsPath = null;
  try {
    slot = await acquireSlot(store.dirs.slots, config.max_concurrent, {
      pollMs: opts.slotPollMs,
      updateLocked: () => {
        try {
          return isUpdateLockActive(home, config);
        } catch {
          return false;
        }
      },
    });
    job.status = 'running';
    job.started_at = new Date().toISOString();
    store.save(job);

    const env = childEnv();
    const bin = resolveExecutable(config.claude_bin, env.PATH);
    settingsPath = writeGuardSettings(home, job.job_id, job.repository);
    const args = buildClaudeArgs({
      settingsPath,
      mode: job.mode,
      prompt: job.request,
      sessionId: job.resumed_session_id,
      model: job.model,
      config,
    });

    const before = gitSnapshot(job.repository);
    job.git_head_before = before.head;
    store.save(job);

    const r = await runClaude({
      bin,
      args,
      cwd: job.repository,
      env,
      prompt: job.request,
      stdoutFile: job.stdout_log,
      stderrFile: job.stderr_log,
      timeoutMs: job.timeout_seconds * 1000,
      onSpawn: (pid) => {
        job.claude_pid = pid;
        store.save(job);
      },
    });

    const after = gitSnapshot(job.repository);
    job.git_head_after = after.head;
    job.changed_files = computeChangedFiles(job.repository, before, after);

    let stdout = readHead(job.stdout_log, MAX_STDOUT_READ);
    const parsed = parseClaudeOutput(stdout);
    stdout = null;
    if (parsed) {
      if (typeof parsed.session_id === 'string') job.session_id = parsed.session_id;
      if (typeof parsed.result === 'string') job.result = parsed.result;
      job.is_error = parsed.is_error === true || (typeof parsed.subtype === 'string' && parsed.subtype.startsWith('error'));
      job.cost_usd = parsed.total_cost_usd ?? parsed.cost_usd ?? null;
      job.num_turns = parsed.num_turns ?? null;
      job.duration_ms = parsed.duration_ms ?? null;
      job.permission_denials = summarizeDenials(parsed.permission_denials);
    }
    job.exit_code = r.code;
    job.signal = r.signal;
    job.finished_at = new Date().toISOString();

    if (r.code === 0 && !r.timedOut && parsed && !job.is_error) {
      job.status = 'completed';
      job.error = null;
    } else {
      const parts = [];
      if (r.spawnError) parts.push(`failed to start claude: ${r.spawnError}`);
      if (r.timedOut) parts.push(`timeout after ${job.timeout_seconds}s`);
      if (r.code !== null && r.code !== 0) parts.push(`claude exited with code ${r.code}`);
      if (r.signal) parts.push(`claude killed by signal ${r.signal}`);
      if (!parsed && !r.spawnError) parts.push('could not parse claude JSON output');
      if (job.is_error) parts.push(`claude reported error: ${String(job.result ?? parsed?.subtype ?? '').slice(0, 500)}`);
      const tail = readTail(job.stderr_log, 2000).trim();
      if (tail) parts.push(`stderr: ${tail}`);
      job.status = 'failed';
      job.error = redactSecrets(parts.join('; ') || 'unknown failure', config);
    }
    store.save(job);
  } catch (e) {
    fail(e?.message || String(e));
  } finally {
    // After claude has finished (success, error or timeout) or failed to start.
    removeGuardSettings(settingsPath);
    releaseSlot(slot);
  }

  // Webhook: after the job is final. Failure never re-runs claude.
  if (config.webhook_url) {
    job.webhook = { ...emptyWebhookState(true) };
    store.save(job);
    const state = await deliverWebhook(job, config, {
      delaysMs: opts.webhookDelaysMs,
      onAttempt: (s) => {
        job.webhook = { ...s, last_error: redactSecrets(s.last_error, config) };
        store.save(job);
      },
    });
    job.webhook = { ...state, last_error: redactSecrets(state.last_error, config) };
    store.save(job);
  }
  return job;
}
