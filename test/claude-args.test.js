import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClaudeArgs,
  buildGuardSettings,
  shellQuote,
  BASE_DENY,
  WORK_ALLOWED,
  WORK_EXTRA_DENY,
  normalizeSettingSources,
} from '../src/claude-args.js';

const SP = '/tmp/ccmcp-guard-test.json';
const CODE_EXEC = ['Bash(node:*)', 'Bash(python3:*)', 'Bash(make:*)', 'Bash(go test:*)', 'Bash(go build:*)'];

function listAfter(args, flag) {
  const i = args.indexOf(flag);
  assert.ok(i >= 0, `${flag} present`);
  return args[i + 1].split(',');
}

test('read_only: no Write/Edit allowed, they are disallowed', () => {
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'read_only', prompt: 'review' });
  const allow = listAfter(args, '--allowedTools');
  const deny = listAfter(args, '--disallowedTools');
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.ok(!allow.includes(t), `${t} not allowed`);
    assert.ok(deny.includes(t), `${t} denied`);
  }
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(args.includes('--append-system-prompt'));
});

test('work mode uses acceptEdits and allows edits', () => {
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'do it' });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  const allow = listAfter(args, '--allowedTools');
  assert.ok(allow.includes('Edit') && allow.includes('Bash(git commit:*)'));
  assert.ok(!args.includes('--append-system-prompt'));
});

test('base deny list present in both modes', () => {
  for (const mode of ['read_only', 'work']) {
    const deny = listAfter(buildClaudeArgs({ settingsPath: SP, mode, prompt: 'x' }), '--disallowedTools');
    for (const t of BASE_DENY) assert.ok(deny.includes(t), `${mode}: ${t}`);
  }
});

test('never bypass permissions', () => {
  for (const mode of ['read_only', 'work']) {
    const args = buildClaudeArgs({ settingsPath: SP, mode, prompt: 'x', sessionId: 'abc', model: 'sonnet' });
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.some((a) => /bypassPermissions|dangerously/.test(a)));
  }
});

test('--resume added when continuing', () => {
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'read_only', prompt: 'x', sessionId: '1234-abcd' });
  assert.equal(args[args.indexOf('--resume') + 1], '1234-abcd');
  assert.ok(!buildClaudeArgs({ settingsPath: SP, mode: 'read_only', prompt: 'x' }).includes('--resume'));
});

test('config cannot remove base deny entries nor allow them', () => {
  const config = {
    extra_allowed_tools: ['Bash(rm:*)', 'Bash(git push:*)', 'Bash(cargo test:*)'],
    extra_disallowed_tools: ['Bash(docker:*)'],
  };
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', config });
  const allow = listAfter(args, '--allowedTools');
  const deny = listAfter(args, '--disallowedTools');
  for (const t of BASE_DENY) assert.ok(deny.includes(t));
  assert.ok(!allow.includes('Bash(rm:*)'));
  assert.ok(!allow.includes('Bash(git push:*)'));
  assert.ok(allow.includes('Bash(cargo test:*)'));
  assert.ok(deny.includes('Bash(docker:*)'));
  // extra_allowed_tools ignored in read_only
  const ro = listAfter(buildClaudeArgs({ settingsPath: SP, mode: 'read_only', prompt: 'x', config }), '--allowedTools');
  assert.ok(!ro.includes('Bash(cargo test:*)'));
});

test('prompt is not in argv (sent via stdin) and lists are single elements', () => {
  const prompt = '--dangerously-skip-permissions Write,Edit';
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt });
  assert.ok(!args.includes(prompt));
  assert.equal(args.filter((a) => a === '--allowedTools').length, 1);
  const i = args.indexOf('--allowedTools');
  assert.ok(args[i + 2].startsWith('--'), 'next element after the list is a flag');
});

test('invalid mode throws; model added', () => {
  assert.throws(() => buildClaudeArgs({ settingsPath: SP, mode: 'yolo', prompt: 'x' }), /modo inválido/);
  assert.throws(() => buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', model: 'a b' }), /model/);
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', config: { model: 'opus' } });
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
});

test('both modes: --permission-prompts none and --setting-sources user by default', () => {
  for (const mode of ['read_only', 'work']) {
    const args = buildClaudeArgs({ settingsPath: SP, mode, prompt: 'x' });
    assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.ok(!args.includes('default'));
  }
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', config: { setting_sources: 'user, project' } });
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user,project');
});

test('invalid setting_sources rejected', () => {
  for (const v of ['', 'user,', 'policy', 'user,user', 'user;project', 'user project']) {
    assert.equal(normalizeSettingSources(v), null, v);
    assert.throws(() => buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', config: { setting_sources: v } }), /setting_sources/);
  }
  assert.equal(normalizeSettingSources('user,project,local'), 'user,project,local');
});

test('settingsPath is required and passed with --settings', () => {
  for (const mode of ['read_only', 'work']) {
    assert.throws(() => buildClaudeArgs({ mode, prompt: 'x' }), /settingsPath/);
    assert.throws(() => buildClaudeArgs({ mode, prompt: 'x', settingsPath: '' }), /settingsPath/);
    assert.throws(() => buildClaudeArgs({ mode, prompt: 'x', settingsPath: '/a\nb' }), /settingsPath/);
    const args = buildClaudeArgs({ mode, prompt: 'x', settingsPath: SP });
    assert.equal(args[args.indexOf('--settings') + 1], SP);
    assert.equal(args.filter((a) => a === '--settings').length, 1);
  }
});

test('work mode: node/python3/make/go removed from allow and present in deny (deny wins over config)', () => {
  for (const t of CODE_EXEC) {
    assert.ok(!WORK_ALLOWED.includes(t), t);
    assert.ok(WORK_EXTRA_DENY.includes(t), t);
  }
  const args = buildClaudeArgs({ settingsPath: SP, mode: 'work', prompt: 'x', config: { extra_allowed_tools: CODE_EXEC } });
  const allow = listAfter(args, '--allowedTools');
  const deny = listAfter(args, '--disallowedTools');
  for (const t of CODE_EXEC) {
    assert.ok(!allow.includes(t), `${t} not allowed`);
    assert.ok(deny.includes(t), `${t} denied`);
  }
  assert.ok(allow.includes('Bash(npm test:*)'));
});

test('buildGuardSettings: PreToolUse hook with safe shell quoting, fail-closed', () => {
  const repo = "/tmp/it's a repo";
  const s = buildGuardSettings({ repo, nodeBin: '/usr/local/bin/node', hookPath: '/opt/x/path-guard-hook.js' });
  assert.equal(s.disableAllHooks, false);
  const group = s.hooks.PreToolUse[0];
  assert.equal(group.matcher, 'Read|Write|Edit|MultiEdit|NotebookEdit|LS|Glob|Grep|Bash');
  const h = group.hooks[0];
  assert.equal(h.type, 'command');
  assert.equal(h.timeout, 15);
  assert.equal(h.onFailure, 'block');
  assert.equal(h.command, `'/usr/local/bin/node' '/opt/x/path-guard-hook.js' --repo '/tmp/it'\\''s a repo'`);
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  // default nodeBin is the current node
  assert.ok(buildGuardSettings({ repo: '/r', hookPath: '/h.js' }).hooks.PreToolUse[0].hooks[0].command.startsWith(shellQuote(process.execPath)));
  assert.throws(() => buildGuardSettings({ repo: 'rel', hookPath: '/h.js' }), /repo/);
  assert.throws(() => buildGuardSettings({ repo: '/r' }), /hookPath/);
});

test('buildGuardSettings: quoted command survives /bin/sh', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = "/tmp/a b'c$(x)`y`";
  const s = buildGuardSettings({ repo, nodeBin: '/bin/echo', hookPath: '/h.js' });
  const out = execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${s.hooks.PreToolUse[0].hooks[0].command.replace(/^'\/bin\/echo' /, '')}`], { encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n'), ['/h.js', '--repo', repo]);
});
