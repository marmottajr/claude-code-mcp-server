#!/usr/bin/env node
// Fake `claude` CLI for tests. Never contacts any API.
// Reads the prompt from stdin and understands directives in it:
//   WRITE:<file>   writes <file> in cwd
//   COMMIT:<file>  writes <file> and commits it
//   SLEEP:<ms>     sleeps before answering
//   FAIL:<code>    exits with <code> after printing an error result
//   GARBAGE        prints non-JSON output
//   DENY:<n>       reports <n> permission_denials (alternating Bash / Write, long inputs)
// `--settings <file>` is recorded (mode + parsed content) in the invocation log.
// Env: FAKE_CLAUDE_STATE_DIR -> appends one line per invocation to invocations.log
//   (with `updating: true` if <state>/updating exists, i.e. a fake update is running)
// `--version` prints "<version.txt or 2.1.0> (Claude Code)"; `update` is a no-op
// ("up to date") so the real updater is never involved.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

if (process.env.NODE_TEST_CONTEXT && process.argv.length <= 2) process.exit(0); // picked up by the test runner

const args = process.argv.slice(2);
const stateDirEnv = process.env.FAKE_CLAUDE_STATE_DIR;
if (args[0] === '--version') {
  let v = '2.1.0';
  try {
    if (stateDirEnv) v = fs.readFileSync(path.join(stateDirEnv, 'version.txt'), 'utf8').trim() || v;
  } catch {
    /* default */
  }
  process.stdout.write(`${v} (Claude Code)\n`);
  process.exit(0);
}
if (args[0] === 'update') {
  process.stdout.write('Claude Code is up to date (fake)\n');
  process.exit(0);
}
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  const stateDir = process.env.FAKE_CLAUDE_STATE_DIR;
  if (stateDir) {
    let settings = null;
    const sp = argVal('--settings');
    if (sp) {
      try {
        settings = { path: sp, mode: fs.statSync(sp).mode & 0o777, content: JSON.parse(fs.readFileSync(sp, 'utf8')) };
      } catch (e) {
        settings = { path: sp, error: e.message };
      }
    }
    fs.appendFileSync(path.join(stateDir, 'invocations.log'), JSON.stringify({ args, prompt, cwd: process.cwd(), settings, updating: fs.existsSync(path.join(stateDir, 'updating')) }) + '\n');
  }
  const m = (re) => prompt.match(re)?.[1];
  const sleep = m(/SLEEP:(\d+)/);
  if (sleep) await new Promise((r) => setTimeout(r, Number(sleep)));
  const write = m(/WRITE:(\S+)/);
  if (write) fs.writeFileSync(path.join(process.cwd(), write), `written by fake claude\n${prompt}\n`);
  const commit = m(/COMMIT:(\S+)/);
  if (commit) {
    fs.writeFileSync(path.join(process.cwd(), commit), `committed by fake claude\n`);
    const g = ['-c', 'user.name=fake', '-c', 'user.email=fake@example.invalid', '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...g, 'add', commit]);
    execFileSync('git', [...g, 'commit', '-q', '-m', 'fake commit']);
  }
  const resumed = argVal('--resume');
  const sessionId = resumed || crypto.randomUUID();
  if (prompt.includes('GARBAGE')) {
    process.stdout.write('this is not json\n');
    process.exit(0);
  }
  const fail = m(/FAIL:(\d+)/);
  const out = {
    type: 'result',
    subtype: fail ? 'error_during_execution' : 'success',
    is_error: Boolean(fail),
    result: `fake result; resumed=${resumed ?? 'none'}; mode=${argVal('--permission-mode')}`,
    session_id: sessionId,
    total_cost_usd: 0.0123,
    num_turns: 2,
    duration_ms: 42,
    permission_denials: [],
  };
  const deny = Number(m(/DENY:(\d+)/) ?? 0);
  for (let i = 0; i < deny; i++) {
    out.permission_denials.push(
      i % 2 === 0
        ? { tool_name: 'Bash', tool_use_id: `toolu_${i}`, tool_input: { command: `rm -rf /tmp/x${i} ` + 'a'.repeat(300), description: 'd' } }
        : { tool_name: 'Write', tool_use_id: `toolu_${i}`, tool_input: { file_path: `/tmp/f${i}.txt`, content: 'b'.repeat(300) } },
    );
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  if (fail) {
    process.stderr.write('fake failure on stderr\n');
    process.exit(Number(fail));
  }
});
