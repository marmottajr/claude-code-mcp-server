#!/usr/bin/env node
/**
 * PreToolUse hook for Claude Code: confines file tools and Bash path
 * arguments to the task repository.
 *
 * Usage (configured by buildGuardSettings in claude-args.js):
 *   node path-guard-hook.js --repo <real repo path> [--mcp-home <data dir>]
 * Reads the hook JSON ({tool_name, tool_input, cwd, ...}) from stdin.
 *
 * Output (Claude Code hooks, PreToolUse):
 *   - deny: prints {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *     "permissionDecision":"deny","permissionDecisionReason":"..."}} and exits 0.
 *   - no objection: exits 0 with no output (the normal permission rules still
 *     apply; this hook NEVER returns "allow", so it cannot widen permissions).
 *
 * Rules:
 *   - Fail-closed: unparsable stdin, missing/nonexistent --repo, or any internal
 *     error => deny.
 *   - Every path is resolved relative to the input cwd (or the repo), "~" is
 *     expanded, and symlinks are followed component by component (also
 *     dangling ones, so Write through a link to a missing target is caught).
 *     The result must be the repo or inside it.
 *   - ~/.ssh, ~/.claude-code-mcp, $CLAUDE_CODE_MCP_HOME and --mcp-home are
 *     always denied (even when reached through a symlink inside the repo).
 *   - Bash: best-effort static check. The command is tokenized shell-style and
 *     every path-looking token is checked. Things that cannot be resolved
 *     statically are DENIED: command substitution $( ) and backticks, any
 *     parameter expansion ($VAR, ${...}, $1, $'..'), brace expansion with
 *     "," or "..", "~user", zsh "=cmd", recursive "**" globs, and cd/pushd/popd
 *     that would leave the checked directory (bare "cd", "cd -"). Unquoted
 *     globs are expanded against the file system and every match is checked.
 *   - Tools not handled here: no decision.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
const MAX_SYMLINKS = 40;
const MAX_GLOB_ENTRIES = 20000;
const DEV_OK = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr']);

class GuardError extends Error {}

function norm(p) {
  return caseInsensitive ? p.toLowerCase() : p;
}

/** True if `child` is `parent` or inside it (both absolute, resolved). */
export function isInsideOrEqual(parent, child) {
  const rel = path.relative(norm(parent), norm(child));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + path.sep)) return false;
  return true;
}

function expandTilde(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  if (p.startsWith('~')) throw new GuardError(`expansão "~usuário" não suportada: ${p}`);
  return p;
}

/**
 * Resolves `p` (relative to `base`) following symlinks component by component,
 * without lexical ".." normalization before symlinks are resolved (so
 * "link/../x" goes where the OS would go). Nonexistent tails are appended
 * lexically. Dangling symlinks are followed to their (missing) target.
 */
export function resolveReal(p, base, home) {
  if (typeof p !== 'string' || p.includes('\0')) throw new GuardError('caminho inválido');
  let s = expandTilde(p, home);
  if (!path.isAbsolute(s)) s = `${base}/${s}`;
  let budget = MAX_SYMLINKS;
  const walk = (start, rest) => {
    let cur = start;
    const parts = rest.split('/').filter((x) => x !== '' && x !== '.');
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (seg === '..') {
        cur = path.dirname(cur);
        continue;
      }
      const cand = path.join(cur, seg);
      let st;
      try {
        st = fs.lstatSync(cand);
      } catch {
        // Nonexistent (or not traversable): append the rest lexically.
        for (const r of parts.slice(i)) cur = r === '..' ? path.dirname(cur) : path.join(cur, r);
        return cur;
      }
      if (st.isSymbolicLink()) {
        if (--budget < 0) throw new GuardError(`symlinks demais ao resolver ${p}`);
        const target = fs.readlinkSync(cand);
        cur = path.isAbsolute(target) ? walk('/', target) : walk(cur, target);
      } else {
        cur = cand;
      }
    }
    return cur;
  };
  return walk('/', s);
}

/** Protected directories: lexical and resolved forms. */
export function protectedDirs({ home, mcpHome }) {
  const list = [path.join(home, '.ssh'), path.join(home, '.claude-code-mcp')];
  for (const h of [].concat(mcpHome ?? [])) {
    if (typeof h === 'string' && h.trim() !== '') list.push(path.resolve(expandTilde(h, home)));
  }
  const out = new Set();
  for (const d of list) {
    out.add(d);
    try {
      out.add(resolveReal(d, '/', home));
    } catch {
      /* lexical form is enough */
    }
    try {
      out.add(fs.realpathSync.native(d));
    } catch {
      /* missing */
    }
  }
  return [...out];
}

/** Returns a deny reason or null. */
function checkPath(p, ctx, label = 'caminho') {
  if (typeof p !== 'string' || p === '') return `${label} inválido`;
  if (DEV_OK.has(p)) return null;
  let real;
  try {
    real = resolveReal(p, ctx.base, ctx.home);
  } catch (e) {
    return e instanceof GuardError ? e.message : `não foi possível resolver ${p}`;
  }
  for (const d of ctx.protected) {
    if (isInsideOrEqual(d, real)) return `acesso negado a diretório protegido: ${p} -> ${real}`;
  }
  if (!isInsideOrEqual(ctx.repo, real)) {
    return `caminho fora do repositório da tarefa: ${p} -> ${real} (repositório: ${ctx.repo})`;
  }
  return null;
}

const GLOB_CHARS = /[*?[{]/;

/**
 * Glob tool `pattern` / Grep `glob`: checks the literal prefix (up to the last
 * "/" before the first glob char) relative to `base`. Denies ".." or absolute /
 * "~" alternatives after the first glob char (brace expansion).
 */
function checkGlobPattern(pattern, ctx, label) {
  if (typeof pattern !== 'string') return null;
  const i = pattern.search(GLOB_CHARS);
  const head = i < 0 ? pattern : pattern.slice(0, i);
  const tail = i < 0 ? '' : pattern.slice(i);
  if (tail.includes('..')) return `${label} com ".." após curinga não é permitido: ${pattern}`;
  if (/[{,]\s*[/~]/.test(tail)) return `${label} com alternativa absoluta não é permitido: ${pattern}`;
  const prefix = i < 0 ? head : head.slice(0, head.lastIndexOf('/') + 1);
  return checkPath(prefix === '' ? '.' : prefix, ctx, label);
}

// ---------------------------------------------------------------- Bash

/**
 * Shell-style tokenizer. Returns [{type:'word', value, raw}|{type:'sep'}] where
 * `raw` holds the unquoted characters (quoted ones replaced by \u0001) for glob
 * and brace detection. Throws GuardError on constructs that cannot be resolved
 * statically.
 */
export function tokenizeShell(cmd) {
  const out = [];
  let value = '';
  let raw = '';
  let inWord = false;
  const push = () => {
    if (inWord) out.push({ type: 'word', value, raw });
    value = '';
    raw = '';
    inWord = false;
  };
  const checkDollar = (next) => {
    if (next === undefined) return false;
    if (/[({A-Za-z0-9_@*#?$!'"-]/.test(next)) {
      throw new GuardError('substituição de comando/variável ($...) não é permitida: não dá para resolver o caminho estaticamente');
    }
    return false;
  };
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i];
    if (c === '\\') {
      const d = cmd[i + 1];
      if (d === undefined) {
        i++;
        continue;
      }
      if (d === '\n') {
        i += 2;
        continue;
      }
      value += d;
      raw += '\u0001';
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) throw new GuardError('aspas simples sem fechamento');
      value += cmd.slice(i + 1, j);
      raw += '\u0001'.repeat(j - i - 1);
      inWord = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      for (;;) {
        if (i >= n) throw new GuardError('aspas duplas sem fechamento');
        const d = cmd[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d === '`') throw new GuardError('substituição por crases não é permitida');
        if (d === '$') checkDollar(cmd[i + 1]);
        if (d === '\\' && i + 1 < n && '$`"\\\n'.includes(cmd[i + 1])) {
          if (cmd[i + 1] !== '\n') {
            value += cmd[i + 1];
            raw += '\u0001';
          }
          i += 2;
          continue;
        }
        value += d;
        raw += '\u0001';
        i++;
      }
      continue;
    }
    if (c === '`') throw new GuardError('substituição por crases não é permitida');
    if (c === '$') checkDollar(cmd[i + 1]);
    if (/\s/.test(c) || ';&|<>()'.includes(c)) {
      push();
      if (!/[ \t]/.test(c)) {
        if (out.length === 0 || out[out.length - 1].type !== 'sep') out.push({ type: 'sep', value: c });
      }
      i++;
      continue;
    }
    value += c;
    raw += c;
    inWord = true;
    i++;
  }
  push();
  return out;
}

function segmentRegex(seg) {
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const j = seg.indexOf(']', i + 2);
      if (j < 0) {
        re += '\\[';
        continue;
      }
      let body = seg.slice(i + 1, j);
      if (body[0] === '!' || body[0] === '^') body = '^' + body.slice(1);
      re += '[' + body.replace(/\\/g, '\\\\') + ']';
      i = j;
    } else re += c.replace(/[.+^$(){}|\\/]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`, caseInsensitive ? 'is' : 's');
  } catch {
    return null;
  }
}

/**
 * Expands an unquoted glob word against the file system (superset of what the
 * shell would match: dotfiles included) and returns the matched paths.
 */
function expandGlob(word, raw, ctx) {
  // Split value and raw at the same offsets (raw has the same length as value).
  const segs = [];
  let start = 0;
  for (let k = 0; k <= word.length; k++) {
    if (k === word.length || word[k] === '/') {
      segs.push({ seg: word.slice(start, k), raw: raw.slice(start, k) });
      start = k + 1;
    }
  }
  let bases;
  let first = 0;
  if (word.startsWith('/')) bases = ['/'];
  else if (word === '~' || word.startsWith('~/')) {
    if (/[*?[]/.test(segs[0].raw)) throw new GuardError(`glob inválido: ${word}`);
    bases = [ctx.home];
    first = 1;
  } else if (word.startsWith('~')) throw new GuardError(`expansão "~usuário" não suportada: ${word}`);
  else bases = [ctx.base];
  let count = 0;
  for (let k = first; k < segs.length; k++) {
    const { seg, raw: segRaw } = segs[k];
    if (seg === '') continue;
    const isGlob = /[*?[]/.test(segRaw);
    if (!isGlob) {
      bases = bases.map((b) => `${b}/${seg}`);
      continue;
    }
    if (seg.includes('**')) throw new GuardError(`glob recursivo "**" não é permitido: ${word}`);
    const re = segmentRegex(seg);
    if (!re) throw new GuardError(`glob inválido: ${word}`);
    // Shells only match a leading "." explicitly; a segment starting with "."
    // (or a bracket) could expand to "..".
    if ((seg[0] === '.' || seg[0] === '[') && re.test('..')) {
      throw new GuardError(`glob que pode casar com "..": ${word}`);
    }
    const next = [];
    for (const b of bases) {
      let names;
      try {
        names = fs.readdirSync(b);
      } catch {
        continue;
      }
      for (const name of names) {
        if (++count > MAX_GLOB_ENTRIES) throw new GuardError(`glob amplo demais: ${word}`);
        if (re.test(name)) next.push(`${b}/${name}`);
      }
    }
    bases = next;
  }
  return bases;
}

function looksLikePath(v) {
  return v.startsWith('/') || v.startsWith('~') || v.startsWith('./') || v.startsWith('../') ||
    v.includes('/') || v.includes('..') || v === '.';
}

function existsRel(v, ctx) {
  try {
    fs.lstatSync(path.join(ctx.base, v));
    return true;
  } catch {
    return false;
  }
}

function checkBashWord(w, ctx) {
  const { value, raw } = w;
  if (raw.startsWith('=') && value.length > 1) return `expansão "=comando" não é permitida: ${value}`;
  if (/\{[^}]*(,|\.\.)[^}]*\}/.test(raw)) return `expansão de chaves não é permitida: ${value}`;
  const candidates = [value];
  const eq = value.match(/^(?:-{1,2}[^=]*|[A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
  if (eq) candidates.push(eq[1]);
  if (value.startsWith('-') && !eq) {
    const k = value.search(/[/~.]/);
    if (k > 0) candidates.push(value.slice(k));
  }
  if (/[*?[]/.test(raw)) {
    let matches;
    try {
      matches = expandGlob(value, raw, ctx);
    } catch (e) {
      return e instanceof GuardError ? e.message : `glob inválido: ${value}`;
    }
    for (const m of matches) {
      const r = checkPath(m, ctx);
      if (r) return r;
    }
    // Also check the literal word (e.g. its prefix directory).
  }
  for (const c of candidates) {
    if (c === '') continue;
    if (looksLikePath(c) || existsRel(c, ctx)) {
      const r = checkPath(c, ctx);
      if (r) return r;
    }
  }
  return null;
}

function checkBash(command, ctx) {
  if (typeof command !== 'string') return 'comando Bash inválido';
  if (command.includes('\0')) return 'comando Bash contém NUL';
  let tokens;
  try {
    tokens = tokenizeShell(command);
  } catch (e) {
    return e instanceof GuardError ? e.message : 'comando Bash não pôde ser analisado';
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'word') continue;
    if (t.raw === 'pushd' || t.raw === 'popd') return `${t.value} não é permitido`;
    if (t.raw === 'cd') {
      // cd [-L|-P|-e|-@]... dir : the target must exist (no CDPATH) and be checked.
      let j = i + 1;
      while (j < tokens.length && tokens[j].type === 'word' && /^-[LPe@]+$/.test(tokens[j].value)) j++;
      if (j < tokens.length && tokens[j].type === 'word' && tokens[j].value === '--') j++;
      const arg = tokens[j];
      if (!arg || arg.type !== 'word' || arg.value === '-' || arg.value === '') {
        return '"cd" sem diretório (ou "cd -") não é permitido';
      }
      if (!path.isAbsolute(arg.value) && !arg.value.startsWith('~') && !existsRel(arg.value, ctx)) {
        return `cd para diretório inexistente não é permitido: ${arg.value}`;
      }
    }
    const r = checkBashWord(t, ctx);
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------- dispatcher

const FILE_TOOLS = {
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};

/**
 * Pure decision logic.
 * @returns {{decision: 'deny'|null, reason: string|null}}
 */
export function checkToolUse({ toolName, toolInput, cwd, repo, home = os.homedir(), mcpHome = process.env.CLAUDE_CODE_MCP_HOME }) {
  const deny = (reason) => ({ decision: 'deny', reason: `path-guard: ${reason}` });
  try {
    if (typeof repo !== 'string' || repo === '') return deny('--repo ausente');
    let realRepo;
    try {
      realRepo = fs.realpathSync.native(repo);
      if (!fs.statSync(realRepo).isDirectory()) return deny('--repo não é um diretório');
    } catch {
      return deny(`--repo inexistente: ${repo}`);
    }
    const handled = toolName === 'LS' || toolName === 'Glob' || toolName === 'Grep' || toolName === 'Bash' ||
      Object.hasOwn(FILE_TOOLS, toolName);
    if (!handled) return { decision: null, reason: null };
    const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
    const ctx = { repo: realRepo, home, base: realRepo, protected: protectedDirs({ home, mcpHome }) };

    // The cwd itself must be inside the repo; then it is the base for relative paths.
    if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
      const r = checkPath(cwd, ctx, 'cwd');
      if (r) return deny(r);
      ctx.base = cwd;
    }

    if (Object.hasOwn(FILE_TOOLS, toolName)) {
      for (const k of FILE_TOOLS[toolName]) {
        const r = checkPath(input[k], ctx, k);
        if (r) return deny(r);
      }
      return { decision: null, reason: null };
    }
    if (toolName === 'LS' || toolName === 'Glob' || toolName === 'Grep') {
      if (input.path !== undefined && input.path !== null) {
        const r = checkPath(input.path, ctx, 'path');
        if (r) return deny(r);
      }
      const sub = typeof input.path === 'string' && input.path !== ''
        ? { ...ctx, base: resolveReal(input.path, ctx.base, home) }
        : ctx;
      if (toolName === 'Glob') {
        if (input.pattern !== undefined && typeof input.pattern !== 'string') return deny('pattern inválido');
        const r = checkGlobPattern(input.pattern, sub, 'pattern');
        if (r) return deny(r);
      }
      if (toolName === 'Grep' && input.glob !== undefined && input.glob !== null) {
        if (typeof input.glob !== 'string') return deny('glob inválido');
        const r = checkGlobPattern(input.glob, sub, 'glob');
        if (r) return deny(r);
      }
      return { decision: null, reason: null };
    }
    // Bash
    const r = checkBash(input.command, ctx);
    return r ? deny(r) : { decision: null, reason: null };
  } catch (e) {
    return deny(`erro interno: ${e?.message || e}`);
  }
}

export function denyOutput(reason) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

function parseArgv(argv) {
  const out = { repo: null, mcpHome: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') out.repo = argv[++i] ?? null;
    else if (argv[i] === '--mcp-home') {
      const v = argv[++i];
      if (v) out.mcpHome.push(v);
    }
  }
  return out;
}

async function main() {
  const emitDeny = (reason) => {
    process.stdout.write(denyOutput(`path-guard: ${reason}`) + '\n');
    process.exitCode = 0;
  };
  try {
    const args = parseArgv(process.argv.slice(2));
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return emitDeny('entrada JSON inválida');
    }
    if (!input || typeof input !== 'object') return emitDeny('entrada JSON inválida');
    const mcpHome = [...args.mcpHome];
    if (process.env.CLAUDE_CODE_MCP_HOME) mcpHome.push(process.env.CLAUDE_CODE_MCP_HOME);
    const res = checkToolUse({
      toolName: input.tool_name,
      toolInput: input.tool_input,
      cwd: input.cwd,
      repo: args.repo,
      home: os.homedir(),
      mcpHome,
    });
    if (res.decision === 'deny') {
      process.stdout.write(denyOutput(res.reason) + '\n');
      process.stderr.write(res.reason + '\n');
    }
    process.exitCode = 0;
  } catch (e) {
    emitDeny(`erro interno: ${e?.message || e}`);
  }
}

const isMain = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) main();
