/**
 * Builds the argv for `claude` (never through a shell).
 *
 * Prompt delivery: the prompt is NOT placed in argv. It is written to the
 * child's stdin. Reason: in Claude Code 2.1.x `--allowedTools <tools...>` and
 * `--disallowedTools <tools...>` are variadic, so a positional prompt placed
 * after them could be swallowed as a tool name (and a prompt starting with "-"
 * could be parsed as an option). `claude -p` reads the prompt from stdin when
 * no positional prompt is given ("Input must be provided either through stdin
 * or as a prompt argument when using --print"), which is robust for any
 * content and length. Tool lists are passed as ONE comma-separated argv
 * element each.
 */

export const MODES = Object.freeze(['read_only', 'work']);

export const BASE_DENY = Object.freeze([
  'Bash(rm:*)',
  'Bash(rm -rf:*)',
  'Bash(sudo:*)',
  'Bash(su:*)',
  'Bash(git push:*)',
  'Bash(git reset --hard:*)',
  'Bash(git clean:*)',
  'Bash(git checkout -- :*)',
  'Bash(git branch -D:*)',
  'Bash(git rebase:*)',
  'Bash(git remote:*)',
  'Bash(chmod:*)',
  'Bash(chown:*)',
  'Bash(curl:*)',
  'Bash(wget:*)',
  'Bash(ssh:*)',
  'Bash(scp:*)',
  'Bash(launchctl:*)',
  'Bash(defaults:*)',
  'Bash(fdesetup:*)',
  'Bash(pmset:*)',
  'Bash(diskutil:*)',
  'Bash(dd:*)',
  'Bash(mv:*)',
  'Bash(kill:*)',
  'Bash(pkill:*)',
  'Bash(osascript:*)',
  'WebFetch',
  'WebSearch',
]);

export const READ_ONLY_ALLOWED = Object.freeze([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(wc:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
]);

export const READ_ONLY_EXTRA_DENY = Object.freeze(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export const WORK_ALLOWED = Object.freeze([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(mkdir:*)',
  'Bash(npm test:*)',
  'Bash(npm run:*)',
  'Bash(npx tsc:*)',
  'Bash(pytest:*)',
]);

/**
 * Denied in work mode: these run arbitrary code (node -e, python3 -c, make
 * recipes, go test/go build with cgo/generators) and could read or write any
 * file, bypassing the path guard. Deny always wins over extra_allowed_tools.
 */
export const WORK_EXTRA_DENY = Object.freeze([
  'Bash(node:*)',
  'Bash(python3:*)',
  'Bash(make:*)',
  'Bash(go test:*)',
  'Bash(go build:*)',
]);

/** Tools whose inputs the PreToolUse path guard checks. */
export const GUARDED_TOOLS = Object.freeze(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'LS', 'Glob', 'Grep', 'Bash']);
export const GUARD_HOOK_TIMEOUT_S = 15;

/** POSIX shell single-quoting. */
export function shellQuote(s) {
  if (typeof s !== 'string' || s.includes('\0')) throw new Error('valor inválido para quoting');
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Settings object (passed with --settings) that installs the path guard as a
 * PreToolUse hook. onFailure "block": if the hook cannot start, crashes or
 * times out, the tool call is blocked (fail-closed). disableAllHooks false so a
 * user-level setting cannot switch the guard off.
 */
export function buildGuardSettings({ repo, nodeBin = process.execPath, hookPath, mcpHome = null } = {}) {
  for (const [k, v] of [['repo', repo], ['nodeBin', nodeBin], ['hookPath', hookPath]]) {
    if (typeof v !== 'string' || v === '' || !v.startsWith('/')) throw new Error(`${k} inválido para a guarda de caminhos`);
  }
  const parts = [shellQuote(nodeBin), shellQuote(hookPath), '--repo', shellQuote(repo)];
  if (mcpHome) parts.push('--mcp-home', shellQuote(mcpHome));
  return {
    disableAllHooks: false,
    hooks: {
      PreToolUse: [
        {
          matcher: GUARDED_TOOLS.join('|'),
          hooks: [
            {
              type: 'command',
              command: parts.join(' '),
              timeout: GUARD_HOOK_TIMEOUT_S,
              onFailure: 'block',
            },
          ],
        },
      ],
    },
  };
}

export const READ_ONLY_SYSTEM_PROMPT =
  'Esta é uma revisão SOMENTE LEITURA (read-only). Não modifique, crie, renomeie ' +
  'nem apague nenhum arquivo, não faça commits e não execute comandos que alterem ' +
  'o repositório ou o sistema. Apenas leia, analise e responda.';

export const SETTING_SOURCES = Object.freeze(['user', 'project', 'local']);
export const DEFAULT_SETTING_SOURCES = 'user';

/**
 * Validates a --setting-sources value: comma list of user|project|local
 * (no duplicates, no empty items). Returns the normalized string or null.
 */
export function normalizeSettingSources(v) {
  if (typeof v !== 'string') return null;
  const items = v.split(',').map((x) => x.trim());
  if (items.length === 0 || items.some((x) => !SETTING_SOURCES.includes(x))) return null;
  if (new Set(items).size !== items.length) return null;
  return items.join(',');
}

const FORBIDDEN_RE = /dangerously|bypassPermissions/i;

function uniq(list) {
  return [...new Set(list)];
}

function cleanList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => typeof t === 'string' && t.trim() !== '' && !/[\0\r\n]/.test(t))
    .map((t) => t.trim());
}

/**
 * @param {{mode: string, prompt?: string, sessionId?: string|null, model?: string|null, config?: object, settingsPath: string}} opts
 *   settingsPath: JSON settings file with the path guard hook (buildGuardSettings). Required.
 * @returns {string[]} argv (without the executable). The prompt goes via stdin.
 */
export function buildClaudeArgs({ mode, prompt, sessionId = null, model = null, config = {}, settingsPath } = {}) {
  if (!MODES.includes(mode)) throw new Error(`modo inválido: ${mode}`);
  if (typeof settingsPath !== 'string' || settingsPath.trim() === '' || /[\0\r\n]/.test(settingsPath)) {
    throw new Error('settingsPath é obrigatório (guarda de caminhos)');
  }
  if (prompt !== undefined && (typeof prompt !== 'string' || prompt.trim() === '')) {
    throw new Error('prompt vazio');
  }

  const deny = uniq([
    ...BASE_DENY,
    ...(mode === 'read_only' ? READ_ONLY_EXTRA_DENY : WORK_EXTRA_DENY),
    ...cleanList(config.extra_disallowed_tools),
  ]);
  let allow;
  if (mode === 'read_only') {
    allow = [...READ_ONLY_ALLOWED];
  } else {
    // extra_allowed_tools only in work mode; entries that are on the deny list
    // are dropped (deny always wins, config cannot re-enable them).
    allow = uniq([...WORK_ALLOWED, ...cleanList(config.extra_allowed_tools)]).filter(
      (t) => !deny.includes(t),
    );
  }

  const args = ['-p', '--output-format', 'json'];
  // read_only: dontAsk = anything not pre-approved by --allowedTools is denied.
  args.push('--permission-mode', mode === 'read_only' ? 'dontAsk' : 'acceptEdits');
  // Headless: nobody answers prompts; anything that would prompt is denied.
  args.push('--permission-prompts', 'none');
  // Do not load .claude/settings*.json from the target repo (could widen permissions).
  const sources = normalizeSettingSources(config.setting_sources ?? DEFAULT_SETTING_SOURCES);
  if (!sources) throw new Error('setting_sources inválido');
  args.push('--setting-sources', sources);
  // Path guard hook (PreToolUse). Flag settings are loaded regardless of --setting-sources.
  args.push('--settings', settingsPath);
  args.push('--allowedTools', allow.join(','));
  args.push('--disallowedTools', deny.join(','));
  if (mode === 'read_only') args.push('--append-system-prompt', READ_ONLY_SYSTEM_PROMPT);

  const m = model ?? config.model ?? null;
  if (m) {
    if (typeof m !== 'string' || !/^[A-Za-z0-9._:\[\]-]{1,100}$/.test(m)) {
      throw new Error('model inválido');
    }
    args.push('--model', m);
  }
  if (sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      throw new Error('session_id inválido');
    }
    args.push('--resume', sessionId);
  }

  for (const a of args) {
    if (FORBIDDEN_RE.test(a) && a !== READ_ONLY_SYSTEM_PROMPT) {
      throw new Error('argv proibido: bypass de permissões não é permitido');
    }
  }
  return args;
}
