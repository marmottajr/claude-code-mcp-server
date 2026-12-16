import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.js';

export function childPath(basePath = process.env.PATH || '') {
  const extra = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.dirname(process.execPath),
  ];
  const parts = basePath.split(path.delimiter).filter(Boolean);
  for (const d of extra) if (!parts.includes(d)) parts.push(d);
  return parts.join(path.delimiter);
}

export function childEnv(base = process.env) {
  const env = { ...base, PATH: childPath(base.PATH) };
  // Avoid "nested session" detection and leaking our own settings.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_MCP_HOME;
  return env;
}

export function resolveExecutable(bin, envPath) {
  const b = expandHome(bin);
  if (b.includes('/')) return path.resolve(b);
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, b);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
      /* next */
    }
  }
  throw new Error(`executável "${bin}" não encontrado no PATH`);
}
