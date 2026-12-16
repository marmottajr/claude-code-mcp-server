import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRepository, RepoError, isStrictlyInside } from '../src/paths.js';
import { normalizeConfig } from '../src/config.js';
import { tmpDir, rmrf, makeGitRepo } from './helpers.js';

let base, root, outside, config;

before(() => {
  base = tmpDir();
  root = path.join(base, 'projetos');
  outside = path.join(base, 'outside');
  makeGitRepo(path.join(root, 'my-project'));
  makeGitRepo(outside);
  fs.mkdirSync(path.join(root, 'notgit'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'evil-link'));
  config = normalizeConfig({ allowed_roots: [root] });
});
after(() => rmrf(base));

test('repo inside root is accepted (absolute)', () => {
  assert.equal(resolveRepository(path.join(root, 'my-project'), config), path.join(root, 'my-project'));
});

test('relative name resolves under first root', () => {
  assert.equal(resolveRepository('my-project', config), path.join(root, 'my-project'));
});

test('repo outside root is rejected', () => {
  assert.throws(() => resolveRepository(outside, config), RepoError);
});

test('root itself is rejected', () => {
  assert.throws(() => resolveRepository(root, config), RepoError);
});

test('".." segments are rejected', () => {
  assert.throws(() => resolveRepository('my-project/../my-project', config), /\.\./);
  assert.throws(() => resolveRepository(`${root}/../outside`, config), /\.\./);
  assert.throws(() => resolveRepository('..', config), /\.\./);
});

test('empty and NUL are rejected', () => {
  assert.throws(() => resolveRepository('', config), RepoError);
  assert.throws(() => resolveRepository('   ', config), RepoError);
  assert.throws(() => resolveRepository('mega\0tron', config), /NUL/);
});

test('symlink inside root pointing outside is rejected', () => {
  assert.throws(() => resolveRepository('evil-link', config), /outside the allowed roots/);
});

test('non-git directory is rejected', () => {
  assert.throws(() => resolveRepository('notgit', config), /git/);
});

test('missing directory is rejected', () => {
  assert.throws(() => resolveRepository('does-not-exist', config), RepoError);
});

test('case-insensitive containment on darwin', { skip: process.platform !== 'darwin' }, () => {
  assert.equal(isStrictlyInside('/Users/X/projetos', '/users/x/PROJETOS/repo'), true);
  assert.equal(isStrictlyInside('/Users/X/projetos', '/Users/X/projetos2/repo'), false);
});
