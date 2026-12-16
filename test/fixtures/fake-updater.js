#!/usr/bin/env node
// Fake "claude update" for tests. Never touches the real Claude Code install.
// Usage: fake-updater.js <stateDir>
// Appends one line to <stateDir>/updater-calls.log per run. Behaviour from
// <stateDir>/updater-mode (default "bump"):
//   bump   -> increments the patch of <stateDir>/version.txt (read by fake-claude --version)
//   noop   -> leaves the version unchanged, exits 0
//   fail   -> prints an error and exits 1
//   sleep  -> sleeps 60 s (to exercise the timeout)
// Optional <stateDir>/updater-delay-ms: extra delay before finishing.
// While running, <stateDir>/updating exists (fake-claude records it).
import fs from 'node:fs';
import path from 'node:path';

if (process.env.NODE_TEST_CONTEXT && process.argv.length <= 2) process.exit(0); // picked up by the test runner

const stateDir = process.argv[2];
const f = (n) => path.join(stateDir, n);
const read = (n, d) => {
  try {
    return fs.readFileSync(f(n), 'utf8').trim() || d;
  } catch {
    return d;
  }
};

fs.appendFileSync(f('updater-calls.log'), JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n');
fs.writeFileSync(f('updating'), String(process.pid));
const done = (code) => {
  fs.rmSync(f('updating'), { force: true });
  process.exit(code);
};
process.on('SIGTERM', () => done(143));

const mode = read('updater-mode', 'bump');
const delay = Number(read('updater-delay-ms', '0'));
await new Promise((r) => setTimeout(r, mode === 'sleep' ? 60_000 : delay));

if (mode === 'fail') {
  process.stderr.write('fake update failure: network unreachable\n');
  done(1);
} else if (mode === 'bump') {
  const [a, b, c] = read('version.txt', '2.1.0').split('.').map(Number);
  fs.writeFileSync(f('version.txt'), `${a}.${b}.${c + 1}\n`);
  process.stdout.write(`Successfully updated to ${a}.${b}.${c + 1}\n`);
  done(0);
} else {
  process.stdout.write('Claude Code is up to date\n');
  done(0);
}
