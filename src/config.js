import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSettingSources, DEFAULT_SETTING_SOURCES } from './claude-args.js';

export const VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

export const DEFAULTS = Object.freeze({
  allowed_roots: ['~/projetos'],
  claude_bin: 'claude',
  max_concurrent: 2,
  default_timeout_seconds: 1800,
  max_timeout_seconds: 7200,
  webhook_url: null,
  webhook_secret: null,
  webhook_token: null,
  webhook_timeout_seconds: 10,
  webhook_max_attempts: 3,
  http_token: null,
  extra_allowed_tools: [],
  extra_disallowed_tools: [],
  model: null,
  setting_sources: DEFAULT_SETTING_SOURCES,
  auto_update: true,
  update_check_interval_hours: 8,
  update_timeout_seconds: 300,
  update_command: null,
});

export const SECRET_KEYS = Object.freeze(['webhook_secret', 'webhook_token', 'http_token']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (typeof p === 'string' && p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Data dir: $CLAUDE_CODE_MCP_HOME or ~/.claude-code-mcp */
export function getHome(env = process.env) {
  const h = env.CLAUDE_CODE_MCP_HOME;
  return h ? path.resolve(expandHome(h)) : path.join(os.homedir(), '.claude-code-mcp');
}

export function configPath(home) {
  return path.join(home, 'config.json');
}

export function dirs(home) {
  return {
    home,
    jobs: path.join(home, 'jobs'),
    logs: path.join(home, 'logs'),
    slots: path.join(home, 'slots'),
    updateState: path.join(home, 'update-state.json'),
    updateLock: path.join(home, 'update.lock'),
  };
}

export function ensureDirs(home) {
  const d = dirs(home);
  for (const dir of [d.home, d.jobs, d.logs, d.slots]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* ignore */
    }
  }
  return d;
}

function isPlaceholder(v) {
  return typeof v === 'string' && (v.trim() === '' || /^<.*>$/.test(v.trim()));
}

function optString(cfg, key) {
  const v = cfg[key];
  if (v === undefined || v === null || isPlaceholder(v)) return null;
  if (typeof v !== 'string') throw new ConfigError(`config: "${key}" deve ser string`);
  return v;
}

function posInt(cfg, key, min = 1) {
  const v = cfg[key] ?? DEFAULTS[key];
  if (!Number.isInteger(v) || v < min) {
    throw new ConfigError(`config: "${key}" deve ser inteiro >= ${min}`);
  }
  return v;
}

function toolList(cfg, key) {
  const v = cfg[key] ?? [];
  if (!Array.isArray(v)) throw new ConfigError(`config: "${key}" deve ser um array de strings`);
  for (const t of v) {
    if (typeof t !== 'string' || t.trim() === '' || /[\0\r\n]/.test(t)) {
      throw new ConfigError(`config: "${key}" contém uma entrada inválida`);
    }
  }
  return v.map((t) => t.trim());
}

/** Validates and fills defaults. Does not touch the filesystem. */
export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config: o arquivo deve conter um objeto JSON');
  }
  const roots = raw.allowed_roots ?? DEFAULTS.allowed_roots;
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((r) => typeof r !== 'string' || !r)) {
    throw new ConfigError('config: "allowed_roots" deve ser um array não vazio de strings');
  }
  const allowed_roots = roots.map((r) => {
    const p = expandHome(r);
    if (!path.isAbsolute(p)) throw new ConfigError(`config: allowed_root não é absoluto: ${r}`);
    return path.resolve(p);
  });

  const claude_bin = optString(raw, 'claude_bin') ?? DEFAULTS.claude_bin;
  const webhook_url = optString(raw, 'webhook_url');
  if (webhook_url) {
    let u;
    try {
      u = new URL(webhook_url);
    } catch {
      throw new ConfigError('config: "webhook_url" inválida');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new ConfigError('config: "webhook_url" deve usar http ou https');
    }
  }
  const model = optString(raw, 'model');
  if (model && !/^[A-Za-z0-9._:\[\]-]{1,100}$/.test(model)) {
    throw new ConfigError('config: "model" inválido');
  }

  let setting_sources = DEFAULT_SETTING_SOURCES;
  const ssRaw = raw.setting_sources;
  if (ssRaw !== undefined && ssRaw !== null && !isPlaceholder(ssRaw)) {
    setting_sources = normalizeSettingSources(ssRaw);
    if (!setting_sources) {
      throw new ConfigError('config: "setting_sources" deve ser uma lista separada por vírgulas de user|project|local');
    }
  }

  const auto_update = raw.auto_update ?? DEFAULTS.auto_update;
  if (typeof auto_update !== 'boolean') throw new ConfigError('config: "auto_update" deve ser booleano');
  const update_check_interval_hours = raw.update_check_interval_hours ?? DEFAULTS.update_check_interval_hours;
  if (typeof update_check_interval_hours !== 'number' || !Number.isFinite(update_check_interval_hours) || update_check_interval_hours < 1) {
    throw new ConfigError('config: "update_check_interval_hours" deve ser um número >= 1');
  }
  let update_command = null;
  if (raw.update_command !== undefined && raw.update_command !== null) {
    const uc = raw.update_command;
    if (!Array.isArray(uc) || uc.length === 0 || uc.some((a) => typeof a !== 'string' || /[\0\r\n]/.test(a)) || uc[0].trim() === '') {
      throw new ConfigError('config: "update_command" deve ser null ou um array não vazio de strings (argv, sem shell)');
    }
    update_command = [...uc];
  }

  const cfg = {
    allowed_roots,
    claude_bin,
    max_concurrent: posInt(raw, 'max_concurrent'),
    default_timeout_seconds: posInt(raw, 'default_timeout_seconds'),
    max_timeout_seconds: posInt(raw, 'max_timeout_seconds'),
    webhook_url,
    webhook_secret: optString(raw, 'webhook_secret'),
    webhook_token: optString(raw, 'webhook_token'),
    webhook_timeout_seconds: posInt(raw, 'webhook_timeout_seconds'),
    webhook_max_attempts: posInt(raw, 'webhook_max_attempts'),
    http_token: optString(raw, 'http_token'),
    extra_allowed_tools: toolList(raw, 'extra_allowed_tools'),
    extra_disallowed_tools: toolList(raw, 'extra_disallowed_tools'),
    model,
    setting_sources,
    auto_update,
    update_check_interval_hours,
    update_timeout_seconds: posInt(raw, 'update_timeout_seconds'),
    update_command,
  };
  if (cfg.default_timeout_seconds > cfg.max_timeout_seconds) {
    cfg.default_timeout_seconds = cfg.max_timeout_seconds;
  }
  return cfg;
}

/**
 * Loads <home>/config.json. Missing file -> defaults (no webhook).
 * Refuses to load if the file is readable/writable by group or others.
 */
export function loadConfig(home = getHome()) {
  const file = configPath(home);
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return normalizeConfig({});
    throw new ConfigError(`não foi possível ler ${file}: ${e.code || e.message}`);
  }
  if (!st.isFile()) throw new ConfigError(`${file} não é um arquivo regular`);
  if ((st.mode & 0o077) !== 0) {
    throw new ConfigError(
      `permissões inseguras em ${file} (modo ${(st.mode & 0o777).toString(8)}). ` +
        `Execute: chmod 600 ${file}`,
    );
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new ConfigError(`${file} pertence a outro usuário; recusando carregar`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Never echo file content (may contain secrets).
    throw new ConfigError(`${file} não é um JSON válido`);
  }
  return normalizeConfig(raw);
}

/** Copy of config with secrets masked, safe to print. */
export function maskConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) if (out[k]) out[k] = '***';
  return out;
}

/** Removes any configured secret value from a text. */
export function redactSecrets(text, cfg) {
  if (typeof text !== 'string' || !cfg) return text;
  let out = text;
  for (const k of SECRET_KEYS) {
    const v = cfg[k];
    if (typeof v === 'string' && v.length >= 4) out = out.split(v).join('***');
  }
  return out;
}

/** Creates the data dir and a config.json (mode 600). Never overwrites. */
export function initConfig(home = getHome()) {
  ensureDirs(home);
  const file = configPath(home);
  if (fs.existsSync(file)) return { created: false, file };
  const content = JSON.stringify({ ...DEFAULTS }, null, 2) + '\n';
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
  return { created: true, file };
}
