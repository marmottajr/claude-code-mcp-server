import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expandHome } from './config.js';

export class RepoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RepoError';
  }
}

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

function realpathOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** True if `child` is strictly inside `parent` (both already real paths). */
export function isStrictlyInside(parent, child) {
  const a = caseInsensitive ? parent.toLowerCase() : parent;
  const b = caseInsensitive ? child.toLowerCase() : child;
  const rel = path.relative(a, b);
  if (rel === '' || rel === '.') return false;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + path.sep)) return false;
  return true;
}

export function isGitWorkTree(dir) {
  if (fs.existsSync(path.join(dir, '.git'))) return true;
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/** Real paths of the configured allowed roots that exist. */
export function resolvedRoots(config) {
  return config.allowed_roots.map(realpathOrNull).filter(Boolean);
}

/**
 * Validates and resolves a repository input:
 *  - absolute path, "~/..." or a name relative to the first allowed root
 *  - no NUL, no ".." segment
 *  - real path strictly inside a real allowed root, existing directory, git work tree
 */
export function resolveRepository(input, config) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new RepoError('repository é obrigatório');
  }
  if (input.includes('\0')) throw new RepoError('repository contém caractere NUL');
  if (input.split(/[\\/]+/).some((seg) => seg === '..')) {
    throw new RepoError('repository não pode conter segmentos ".."');
  }
  const roots = resolvedRoots(config);
  if (roots.length === 0) throw new RepoError('nenhum allowed_root existente na configuração');

  let candidate;
  if (input === '~' || input.startsWith('~/')) candidate = expandHome(input);
  else if (path.isAbsolute(input)) candidate = input;
  else candidate = path.join(roots[0], input);

  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch {
    throw new RepoError(`repositório não encontrado: ${input}`);
  }
  if (!roots.some((root) => isStrictlyInside(root, real))) {
    throw new RepoError(`repositório fora das raízes permitidas: ${input}`);
  }
  let st;
  try {
    st = fs.statSync(real);
  } catch {
    throw new RepoError(`repositório não encontrado: ${input}`);
  }
  if (!st.isDirectory()) throw new RepoError(`repository não é um diretório: ${input}`);
  if (!isGitWorkTree(real)) throw new RepoError(`não é um repositório git: ${input}`);
  return real;
}
