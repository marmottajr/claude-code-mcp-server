import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkToolUse, tokenizeShell, resolveReal } from '../src/path-guard-hook.js';

const HOOK = fileURLToPath(new URL('../src/path-guard-hook.js', import.meta.url));

let base, repo, outside, home, mcpHome;

before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ccmcp-guard-')));
  repo = path.join(base, 'repo');
  outside = path.join(base, 'outside');
  home = path.join(base, 'home');
  mcpHome = path.join(base, 'mcphome');
  for (const d of [repo, path.join(repo, 'sub'), outside, path.join(outside, 'dir'), path.join(home, '.ssh'), path.join(home, '.claude-code-mcp'), mcpHome]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(repo, 'a.txt'), 'inside\n');
  fs.writeFileSync(path.join(repo, 'sub', 'b.txt'), 'inside\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
  fs.writeFileSync(path.join(outside, 'dir', 'x.txt'), 'secret\n');
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'key\n');
  fs.writeFileSync(path.join(home, '.claude-code-mcp', 'config.json'), '{}\n');
  fs.writeFileSync(path.join(mcpHome, 'config.json'), '{}\n');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'linkfile'));
  fs.symlinkSync(outside, path.join(repo, 'linkdir'));
  fs.symlinkSync(path.join(outside, 'new.txt'), path.join(repo, 'dangling'));
  fs.symlinkSync('../outside/dir', path.join(repo, 'rellink'));
  fs.symlinkSync(path.join(home, '.ssh'), path.join(repo, 'sshlink'));
  fs.symlinkSync(mcpHome, path.join(repo, 'mcplink'));
  fs.symlinkSync(path.join(repo, 'sub'), path.join(repo, 'innerlink'));
});

after(() => fs.rmSync(base, { recursive: true, force: true }));

const run = (toolName, toolInput, extra = {}) =>
  checkToolUse({ toolName, toolInput, cwd: repo, repo, home, mcpHome, ...extra });

function denied(toolName, toolInput, extra) {
  const r = run(toolName, toolInput, extra);
  assert.equal(r.decision, 'deny', `${toolName} ${JSON.stringify(toolInput)} should be denied`);
  assert.ok(r.reason && r.reason.startsWith('path-guard:'), r.reason);
  return r;
}

function passes(toolName, toolInput, extra) {
  const r = run(toolName, toolInput, extra);
  assert.equal(r.decision, null, `${toolName} ${JSON.stringify(toolInput)}: ${r.reason}`);
}

test('Read: absolute path outside the repo is denied', () => {
  const r = denied('Read', { file_path: path.join(outside, 'secret.txt') });
  assert.match(r.reason, /outside the task repository/);
  denied('Read', { file_path: '/etc/hosts' });
});

test('Read: ../ escaping the repo is denied', () => {
  denied('Read', { file_path: '../outside/secret.txt' });
  denied('Read', { file_path: path.join(repo, 'sub', '..', '..', 'outside', 'secret.txt') });
  denied('Read', { file_path: 'sub/../../outside/secret.txt' });
});

test('Read: symlinks inside the repo pointing outside (file and directory) are denied', () => {
  denied('Read', { file_path: path.join(repo, 'linkfile') });
  denied('Read', { file_path: 'linkfile' });
  denied('Read', { file_path: path.join(repo, 'linkdir', 'secret.txt') });
  denied('Read', { file_path: 'linkdir/dir/x.txt' });
  denied('Read', { file_path: 'rellink/x.txt' });
  // link/.. goes where the OS goes (outside), not lexically back into the repo
  denied('Read', { file_path: 'linkdir/dir/../secret.txt' });
});

test('Read inside the repo has no objection (never "allow")', () => {
  passes('Read', { file_path: path.join(repo, 'a.txt') });
  passes('Read', { file_path: 'sub/b.txt' });
  passes('Read', { file_path: './sub/../a.txt' });
  passes('Read', { file_path: 'innerlink/b.txt' });
  passes('Read', { file_path: repo });
  passes('Read', { file_path: 'new/file/not/yet.txt' });
  passes('LS', { path: repo });
  passes('LS', {});
});

test('Glob: absolute pattern or path outside is denied; inside passes', () => {
  denied('Glob', { pattern: path.join(outside, '**/*.txt') });
  denied('Glob', { pattern: '/etc/*' });
  denied('Glob', { pattern: '~/.ssh/*' });
  denied('Glob', { pattern: '../outside/*' });
  denied('Glob', { pattern: '**/{..,x}/*' });
  denied('Glob', { pattern: 'linkdir/**' });
  denied('Glob', { pattern: '*.txt', path: outside });
  denied('Glob', { pattern: '*.txt', path: 'linkdir' });
  passes('Glob', { pattern: '**/*.txt' });
  passes('Glob', { pattern: 'sub/*.txt', path: repo });
  passes('Glob', { pattern: path.join(repo, 'sub', '*.txt') });
});

test('Grep: path or glob outside is denied; pattern is a regex, not a path', () => {
  denied('Grep', { pattern: 'secret', path: outside });
  denied('Grep', { pattern: 'secret', path: '../outside' });
  denied('Grep', { pattern: 'secret', path: 'linkfile' });
  denied('Grep', { pattern: 'secret', glob: '../outside/*.txt' });
  passes('Grep', { pattern: '../../etc/passwd' });
  passes('Grep', { pattern: 'x', path: 'sub', glob: '*.txt' });
});

test('Write/Edit/MultiEdit/NotebookEdit outside are denied (also via dangling symlink)', () => {
  denied('Write', { file_path: path.join(outside, 'new.txt'), content: 'x' });
  denied('Write', { file_path: 'dangling', content: 'x' });
  denied('Write', { file_path: 'linkdir/new.txt', content: 'x' });
  denied('Edit', { file_path: '../outside/secret.txt', old_string: 'a', new_string: 'b' });
  denied('MultiEdit', { file_path: path.join(outside, 'secret.txt'), edits: [] });
  denied('NotebookEdit', { notebook_path: path.join(outside, 'n.ipynb'), new_source: '' });
  denied('Write', { content: 'x' }); // missing file_path
  passes('Write', { file_path: 'sub/new.txt', content: 'x' });
  passes('Edit', { file_path: path.join(repo, 'a.txt'), old_string: 'a', new_string: 'b' });
});

test('~/.ssh and the data dir are always denied, even via symlink inside the repo', () => {
  denied('Read', { file_path: '~/.ssh/id_ed25519' });
  denied('Read', { file_path: path.join(home, '.claude-code-mcp', 'config.json') });
  denied('Read', { file_path: path.join(mcpHome, 'config.json') });
  const r = denied('Read', { file_path: 'sshlink/id_ed25519' });
  assert.match(r.reason, /protected directory/);
  denied('Read', { file_path: 'mcplink/config.json' });
  denied('Grep', { pattern: 'x', path: 'sshlink' });
  denied('Bash', { command: 'cat sshlink/id_ed25519' });
  // even if the repo itself were under a protected dir
  const inner = path.join(mcpHome, 'r');
  fs.mkdirSync(inner, { recursive: true });
  denied('Read', { file_path: path.join(inner, 'f') }, { repo: inner, cwd: inner });
});

test('Bash: paths outside are denied, inside pass', () => {
  denied('Bash', { command: 'cat /etc/hosts' });
  passes('Bash', { command: 'cat ./a.txt' });
  passes('Bash', { command: 'cat a.txt sub/b.txt | wc -l' });
  denied('Bash', { command: 'cat ../x' });
  denied('Bash', { command: 'cat a.txt && cat < /etc/hosts' });
  denied('Bash', { command: "cat '/etc/hosts'" });
  denied('Bash', { command: 'cat "../outside/secret.txt"' });
  denied('Bash', { command: 'cat \\.\\./outside/secret.txt' });
  denied('Bash', { command: 'cat ~/.ssh/id_ed25519' });
  denied('Bash', { command: 'cat linkfile' }); // simple token that is a symlink out
  denied('Bash', { command: 'git -C /etc status' });
  denied('Bash', { command: 'git diff --no-index --output=/tmp/x a.txt sub/b.txt' });
  denied('Bash', { command: 'cat *' }); // glob expands to the outward symlinks
  denied('Bash', { command: 'cat /e*/hosts' });
  denied('Bash', { command: 'cat .?/outside/secret.txt' });
  denied('Bash', { command: 'cat {..,x}/outside/secret.txt' });
  denied('Bash', { command: 'cd .. && cat outside/secret.txt' });
  denied('Bash', { command: 'cd; cat .ssh/id_ed25519' });
  denied('Bash', { command: 'cd - && ls' });
  denied('Bash', { command: 'pushd /tmp' });
  denied('Bash', { command: 'cat =ls' });
  passes('Bash', { command: 'git status 2>/dev/null && git log --oneline -5 origin/main' });
  passes('Bash', { command: 'ls sub/*.txt' });
  passes('Bash', { command: 'cd sub && cat b.txt' });
  passes('Bash', { command: 'npm test' });
  passes('Bash', { command: "git log --format='%H %s' -- sub" });
});

test('Bash: command substitution, backticks and variables are denied', () => {
  denied('Bash', { command: 'cat $(echo /etc/hosts)' });
  denied('Bash', { command: 'cat "$(pwd)/../x"' });
  denied('Bash', { command: 'cat `echo /etc/hosts`' });
  denied('Bash', { command: 'cat $HOME/.ssh/id_ed25519' });
  denied('Bash', { command: 'cat ${HOME}/x' });
  denied('Bash', { command: "cat $'\\x2e\\x2e/x'" });
  passes('Bash', { command: "echo '$HOME is literal here'" });
});

test('Bash: cwd outside the repo is denied; unknown tools get no decision', () => {
  denied('Bash', { command: 'ls' }, { cwd: outside });
  denied('Read', { file_path: 'secret.txt' }, { cwd: outside });
  assert.deepEqual(run('WebFetch', { url: 'https://example.invalid' }), { decision: null, reason: null });
  assert.deepEqual(run('TodoWrite', { todos: [] }), { decision: null, reason: null });
});

test('fail-closed: missing or nonexistent repo', () => {
  assert.equal(checkToolUse({ toolName: 'Read', toolInput: { file_path: 'a.txt' }, cwd: repo, home }).decision, 'deny');
  assert.equal(checkToolUse({ toolName: 'Read', toolInput: { file_path: 'a.txt' }, cwd: repo, repo: path.join(base, 'nope'), home }).decision, 'deny');
});

test('tokenizer and resolver basics', () => {
  const words = tokenizeShell(`a 'b c' "d e" f\\ g h;i>j`).filter((t) => t.type === 'word').map((t) => t.value);
  assert.deepEqual(words, ['a', 'b c', 'd e', 'f g', 'h', 'i', 'j']);
  assert.throws(() => tokenizeShell("cat 'x"));
  assert.equal(resolveReal('linkdir/dir/..', repo, home), outside);
});

function runHook(args, stdin) {
  return spawnSync(process.execPath, [HOOK, ...args], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_MCP_HOME: mcpHome },
  });
}

function hookDecision(res) {
  assert.equal(res.status, 0, res.stderr);
  if (res.stdout.trim() === '') return null;
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  return out.hookSpecificOutput;
}

test('executable: invalid JSON on stdin => deny', () => {
  const d = hookDecision(runHook(['--repo', repo], '{not json'));
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /JSON/);
});

test('executable: missing/nonexistent --repo => deny', () => {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, cwd: repo });
  assert.equal(hookDecision(runHook([], input)).permissionDecision, 'deny');
  assert.equal(hookDecision(runHook(['--repo', path.join(base, 'nope')], input)).permissionDecision, 'deny');
});

test('executable: deny outside, silent inside, data dir via env denied', () => {
  const mk = (tool_name, tool_input) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: repo });
  const d = hookDecision(runHook(['--repo', repo], mk('Read', { file_path: path.join(outside, 'secret.txt') })));
  assert.equal(d.permissionDecision, 'deny');
  assert.equal(hookDecision(runHook(['--repo', repo], mk('Read', { file_path: 'a.txt' }))), null);
  assert.equal(hookDecision(runHook(['--repo', repo], mk('Bash', { command: 'cat mcplink/config.json' }))).permissionDecision, 'deny');
  const other = path.join(base, 'other-data');
  fs.mkdirSync(other, { recursive: true });
  fs.symlinkSync(other, path.join(repo, 'otherlink'));
  assert.equal(hookDecision(runHook(['--repo', repo, '--mcp-home', other], mk('Read', { file_path: 'otherlink/x' }))).permissionDecision, 'deny');
});
