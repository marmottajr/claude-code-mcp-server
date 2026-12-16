// Shared test helpers (not a test file itself).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.js', import.meta.url));
export const FAKE_UPDATER = fileURLToPath(new URL('./fixtures/fake-updater.js', import.meta.url));

export function tmpDir(prefix = 'ccmcp-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

const G = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

export function makeGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', [...G, 'add', '.'], { cwd: dir });
  execFileSync('git', [...G, 'commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

export function writeConfig(home, cfg, mode = 0o600) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  fs.chmodSync(file, mode);
  return file;
}

/** Temp env: home (data dir), root (allowed root) with a git repo "repo". */
export function makeEnv(extraConfig = {}) {
  fs.chmodSync(FAKE_CLAUDE, 0o755);
  fs.chmodSync(FAKE_UPDATER, 0o755);
  const base = tmpDir();
  const home = path.join(base, 'home');
  const root = path.join(base, 'projetos');
  const state = path.join(base, 'state');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const repo = makeGitRepo(path.join(root, 'repo'));
  // Auto-update is off by default in tests (only updater.test.js turns it on, always
  // with the fake updater via update_command); never the real `claude update`.
  const config = {
    allowed_roots: [root],
    claude_bin: FAKE_CLAUDE,
    max_concurrent: 2,
    auto_update: false,
    update_command: [FAKE_UPDATER, state],
    ...extraConfig,
  };
  writeConfig(home, config);
  return { base, home, root, repo, state, config, cleanup: () => rmrf(base) };
}

export async function waitFor(fn, { timeoutMs = 30000, intervalMs = 50 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(intervalMs);
  }
}

export function invocations(stateDir) {
  const f = path.join(stateDir, 'invocations.log');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function updaterCalls(stateDir) {
  const f = path.join(stateDir, 'updater-calls.log');
  if (!fs.existsSync(f)) return 0;
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length;
}
