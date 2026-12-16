// Automatic Claude Code updates.
//
// Called by each worker BEFORE it takes a concurrency slot. At most once per
// `update_check_interval_hours` it runs the update command (default
// `[claude_bin, "update"]`, no shell) and compares `claude --version` before
// and after. Never throws: every failure is recorded in update-state.json and
// the task continues.
//
// Exclusion:
//  - update.lock (created with 'wx', contains the pid) => at most one updater.
//  - after taking the lock, if any slot is held by a live process (a claude job
//    is running) the update is skipped ("skipped_busy") without touching
//    last_check_at, so the next arriving task retries.
//  - workers wait in acquireSlot() while a live update.lock exists and re-check
//    the lock after creating their slot file, so no claude job starts mid-update.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirs, redactSecrets } from './config.js';
import { isPidAlive, writeJsonAtomic } from './store.js';
import { childEnv, resolveExecutable } from './proc.js';

export const HISTORY_MAX = 20;
export const ERROR_MAX = 1000;
const VERSION_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 5_000;
const OUTPUT_CAP = 64 * 1024;
const VERSION_RE = /(\d+\.\d+\.\d+)/;

export function emptyUpdateState() {
  return {
    last_check_at: null,
    last_attempt_at: null,
    last_result: null,
    version_before: null,
    version_after: null,
    last_error: null,
    last_success_at: null,
    consecutive_failures: 0,
    history: [],
  };
}

export function readUpdateState(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(dirs(home).updateState, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyUpdateState();
    const s = { ...emptyUpdateState(), ...raw };
    if (!Array.isArray(s.history)) s.history = [];
    if (!Number.isInteger(s.consecutive_failures) || s.consecutive_failures < 0) s.consecutive_failures = 0;
    return s;
  } catch {
    return emptyUpdateState();
  }
}

export function writeUpdateState(home, state) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJsonAtomic(dirs(home).updateState, state);
}

export function intervalMs(config) {
  return config.update_check_interval_hours * 3600 * 1000;
}

/** Due when never checked, unparseable, interval elapsed, or last_check_at is in the future (clock change). */
export function isUpdateDue(state, config, now = Date.now()) {
  const t = Date.parse(state?.last_check_at ?? '');
  if (!Number.isFinite(t)) return true;
  if (t > now + 60_000) return true;
  return now - t >= intervalMs(config);
}

export function parseVersion(text) {
  const m = typeof text === 'string' ? text.match(VERSION_RE) : null;
  return m ? m[1] : null;
}

function cleanError(msg, config) {
  const s = redactSecrets(String(msg ?? ''), config).replace(/\s+/g, ' ').trim();
  return s.length > ERROR_MAX ? s.slice(0, ERROR_MAX) : s;
}

// ---------------------------------------------------------------- lock

function readLockPid(file) {
  try {
    return parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
  } catch {
    return NaN;
  }
}

/** A lock older than this is stale even if its pid is alive (pid reuse). */
export function lockMaxAgeMs(config) {
  return (config.update_timeout_seconds + 2 * VERSION_TIMEOUT_MS / 1000 + 120) * 1000;
}

function lockIsLive(file, config) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return false;
  }
  const pid = readLockPid(file);
  if (!Number.isInteger(pid) || !isPidAlive(pid)) {
    // A freshly created lock may not have its pid written yet.
    return Number.isNaN(pid) && Date.now() - st.mtimeMs < 5_000;
  }
  return Date.now() - st.mtimeMs < lockMaxAgeMs(config);
}

/** True while another process holds a live update lock. */
export function isUpdateLockActive(home, config) {
  return lockIsLive(dirs(home).updateLock, config);
}

/** Takes update.lock ('wx'); reclaims a stale lock. Returns the path or null. */
export function tryAcquireUpdateLock(home, config) {
  const file = dirs(home).updateLock;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return file;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (lockIsLive(file, config)) return null;
    // Stale: move aside atomically, then retry 'wx' once.
    const aside = `${file}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      return null;
    }
    if (lockIsLive(aside, config)) {
      // Raced with a reclaimer that already re-created it; put it back.
      try {
        fs.linkSync(aside, file);
      } catch {
        /* ignore */
      }
      fs.rmSync(aside, { force: true });
      return null;
    }
    fs.rmSync(aside, { force: true });
  }
  return null;
}

export function releaseUpdateLock(file) {
  if (!file) return;
  if (readLockPid(file) === process.pid) fs.rmSync(file, { force: true });
}

/** Live pids holding concurrency slots (other than this process). */
export function busySlots(home) {
  const slotsDir = dirs(home).slots;
  let names;
  try {
    names = fs.readdirSync(slotsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!/^slot-\d+\.lock$/.test(n)) continue;
    const pid = readLockPid(path.join(slotsDir, n));
    if (Number.isInteger(pid) && pid !== process.pid && isPidAlive(pid)) out.push(pid);
  }
  return out;
}

// ---------------------------------------------------------------- commands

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

/** Runs argv without a shell; kills the process group on timeout. Never rejects. */
export function runCommand(bin, args, { timeoutMs, env, cwd }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut: false, stdout: '', stderr: '', spawnError: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const cap = (cur, chunk) => (cur.length >= OUTPUT_CAP ? cur : cur + chunk.toString('utf8').slice(0, OUTPUT_CAP - cur.length));
    child.stdout.on('data', (c) => (stdout = cap(stdout, c)));
    child.stderr.on('data', (c) => (stderr = cap(stderr, c)));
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
      resolve({ stdout, stderr, timedOut, ...r });
    };
    child.on('error', (e) => finish({ code: null, signal: null, spawnError: e.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

async function readClaudeVersion(bin, env, cwd) {
  const r = await runCommand(bin, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS, env, cwd });
  if (r.spawnError || r.timedOut || r.code !== 0) return null;
  return parseVersion(r.stdout) ?? parseVersion(r.stderr);
}

/** Effective update argv (for display and execution). */
export function updateArgv(config) {
  return config.update_command ? [...config.update_command] : [config.claude_bin, 'update'];
}

/**
 * Runs the update command and classifies the outcome. Does not touch state or locks.
 * @returns {Promise<{result: 'updated'|'up_to_date'|'failed', version_before, version_after, error}>}
 */
export async function performUpdate(config, { home }) {
  const env = childEnv();
  const cwd = home;
  const claudeBin = resolveExecutable(config.claude_bin, env.PATH);
  const [cmd, ...cmdArgs] = updateArgv(config);
  const updateBin = resolveExecutable(cmd, env.PATH);

  const version_before = await readClaudeVersion(claudeBin, env, cwd);
  const r = await runCommand(updateBin, cmdArgs, { timeoutMs: config.update_timeout_seconds * 1000, env, cwd });
  const version_after = await readClaudeVersion(claudeBin, env, cwd);

  const problems = [];
  if (r.spawnError) problems.push(`falha ao iniciar o comando de atualização: ${r.spawnError}`);
  if (r.timedOut) problems.push(`timeout após ${config.update_timeout_seconds}s (processo encerrado)`);
  else if (r.code !== 0 && !r.spawnError) problems.push(r.code === null ? `encerrado por sinal ${r.signal}` : `saiu com código ${r.code}`);
  if (problems.length === 0 && !version_after) problems.push('não foi possível ler a versão após a atualização (claude --version)');

  if (problems.length) {
    const tail = (r.stderr || r.stdout || '').trim().slice(-500);
    if (tail) problems.push(`saída: ${tail}`);
    return { result: 'failed', version_before, version_after, error: cleanError(problems.join('; '), config) };
  }
  const result = version_before && version_before !== version_after ? 'updated' : 'up_to_date';
  return { result, version_before, version_after, error: null };
}

function pushHistory(state, entry) {
  state.history = [...(state.history ?? []), entry].slice(-HISTORY_MAX);
}

/**
 * Entry point used by the worker (and the `update-check` CLI). Never throws.
 * Returns a short summary for job.claude_update:
 *   {checked:true, result, version_before, version_after, error}
 *   {checked:false, reason:"not_due"|"disabled"|"busy"|"locked"}
 * @param {{home: string, config: object, force?: boolean, now?: () => number}} opts
 */
export async function maybeUpdateClaude({ home, config, force = false, now = Date.now }) {
  let lock = null;
  try {
    if (!config.auto_update && !force) {
      try {
        if (readUpdateState(home).last_result !== 'disabled') {
          lock = tryAcquireUpdateLock(home, config);
          if (lock) {
            const fresh = readUpdateState(home);
            fresh.last_result = 'disabled';
            writeUpdateState(home, fresh);
          }
        }
      } catch {
        /* recording "disabled" is best effort */
      }
      return { checked: false, reason: 'disabled' };
    }
    if (!force && !isUpdateDue(readUpdateState(home), config, now())) return { checked: false, reason: 'not_due' };

    lock = tryAcquireUpdateLock(home, config);
    if (!lock) return { checked: false, reason: 'locked' };

    // Re-read under the lock: another worker may have just finished a check.
    const state = readUpdateState(home);
    if (!force && !isUpdateDue(state, config, now())) return { checked: false, reason: 'not_due' };

    const attemptAt = new Date(now()).toISOString();
    if (busySlots(home).length > 0) {
      state.last_attempt_at = attemptAt;
      state.last_result = 'skipped_busy';
      pushHistory(state, { at: attemptAt, result: 'skipped_busy', version_before: null, version_after: null, error: null, forced: force });
      writeUpdateState(home, state);
      return { checked: false, reason: 'busy' };
    }

    let out;
    try {
      out = await performUpdate(config, { home });
    } catch (e) {
      out = { result: 'failed', version_before: null, version_after: null, error: cleanError(e?.message || e, config) };
    }
    const finishedAt = new Date(now()).toISOString();
    const s2 = readUpdateState(home);
    s2.last_check_at = finishedAt; // a failed check still counts (retry at next interval)
    s2.last_attempt_at = attemptAt;
    s2.last_result = out.result;
    s2.version_before = out.version_before;
    s2.version_after = out.version_after;
    s2.last_error = out.error;
    if (out.result === 'failed') s2.consecutive_failures = (s2.consecutive_failures ?? 0) + 1;
    else {
      s2.consecutive_failures = 0;
      s2.last_success_at = finishedAt;
    }
    pushHistory(s2, { at: finishedAt, result: out.result, version_before: out.version_before, version_after: out.version_after, error: out.error, forced: force });
    writeUpdateState(home, s2);
    return { checked: true, result: out.result, version_before: out.version_before, version_after: out.version_after, error: out.error };
  } catch (e) {
    // Last resort: record the failure if we can, never propagate.
    const error = cleanError(e?.message || e, config);
    try {
      if (lock) {
        const s = readUpdateState(home);
        const at = new Date(now()).toISOString();
        s.last_check_at = at;
        s.last_attempt_at = at;
        s.last_result = 'failed';
        s.last_error = error;
        s.consecutive_failures = (s.consecutive_failures ?? 0) + 1;
        pushHistory(s, { at, result: 'failed', version_before: null, version_after: null, error, forced: force });
        writeUpdateState(home, s);
      }
    } catch {
      /* ignore */
    }
    return { checked: true, result: 'failed', version_before: null, version_after: null, error };
  } finally {
    try {
      releaseUpdateLock(lock);
    } catch {
      /* ignore */
    }
  }
}
