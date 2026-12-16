#!/usr/bin/env node
import { getHome, loadConfig, initConfig, ConfigError, redactSecrets, dirs } from '../src/config.js';
import { JobStore, isValidJobId } from '../src/store.js';
import { createTools, summarizeJob } from '../src/tools.js';
import { createMcpServer, startStdio, createHttpTransport, HTTP_HOST } from '../src/mcp.js';
import { runWorker } from '../src/worker.js';
import { maybeUpdateClaude, readUpdateState, updateArgv } from '../src/updater.js';

const log = (...a) => console.error('[claude-code-mcp]', ...a);

function usage() {
  console.error(`Uso: claude-code-mcp [comando]

Comandos:
  stdio                 (padrão) servidor MCP via stdin/stdout
  http [--port 8765]    servidor MCP via HTTP em ${HTTP_HOST} (exige http_token)
  init                  cria ~/.claude-code-mcp e config.json (modo 600), sem sobrescrever
  list [--limit N] [--status S]   lista tarefas
  status <job_id>       mostra uma tarefa
  update-status         mostra o estado da atualização automática do Claude Code
  update-check [--force]  verifica/atualiza o Claude Code agora (--force ignora o intervalo;
                        nunca atualiza com outra tarefa rodando)
  worker <job_id>       (interno) executa uma tarefa`);
}

const BOOL_FLAGS = new Set(['force']);

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (BOOL_FLAGS.has(k)) flags[k] = v === undefined ? true : v !== 'false';
      else flags[k] = v !== undefined ? v : argv[++i];
    } else rest.push(a);
  }
  return { flags, rest };
}

function setup() {
  const home = getHome();
  const config = loadConfig(home);
  const store = new JobStore(home);
  return { home, config, store };
}

async function main() {
  const [cmd = 'stdio', ...argv] = process.argv.slice(2);
  const { flags, rest } = parseFlags(argv);

  switch (cmd) {
    case 'stdio': {
      const ctx = setup();
      const server = createMcpServer({ tools: createTools(ctx), config: ctx.config, log });
      startStdio(server);
      log(`stdio pronto (dados em ${ctx.home})`);
      return;
    }
    case 'http': {
      const ctx = setup();
      if (flags.host && flags.host !== HTTP_HOST) throw new Error(`host permitido apenas: ${HTTP_HOST}`);
      const port = flags.port !== undefined ? Number(flags.port) : 8765;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port inválida');
      const server = createMcpServer({ tools: createTools(ctx), config: ctx.config, log });
      const t = createHttpTransport(server, { token: ctx.config.http_token, port, log });
      const addr = await t.listen();
      log(`HTTP escutando em http://${addr.address}:${addr.port}/mcp`);
      const stop = () => t.close().then(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    case 'init': {
      const home = getHome();
      const r = initConfig(home);
      console.log(r.created ? `Criado ${r.file} (modo 600). Edite-o para configurar.` : `${r.file} já existe; nada alterado.`);
      return;
    }
    case 'list': {
      const { store } = setup();
      const limit = flags.limit !== undefined ? Number(flags.limit) : 20;
      const jobs = store.list({ limit, status: flags.status });
      console.log(JSON.stringify(jobs.map((j) => ({
        job_id: j.job_id, status: j.status, mode: j.mode, repository: j.repository,
        parent_job_id: j.parent_job_id, created_at: j.created_at, finished_at: j.finished_at,
        exit_code: j.exit_code, request_preview: String(j.request ?? '').slice(0, 120),
      })), null, 2));
      return;
    }
    case 'status': {
      const id = rest[0];
      if (!isValidJobId(id)) throw new Error('job_id inválido');
      const { store } = setup();
      const job = store.get(id);
      if (!job) throw new Error('job não encontrado');
      console.log(JSON.stringify(summarizeJob(job), null, 2));
      return;
    }
    case 'update-status': {
      const { home, config } = setup();
      console.log(JSON.stringify({
        state_file: dirs(home).updateState,
        auto_update: config.auto_update,
        update_check_interval_hours: config.update_check_interval_hours,
        update_timeout_seconds: config.update_timeout_seconds,
        update_command: updateArgv(config),
        ...readUpdateState(home),
      }, null, 2));
      return;
    }
    case 'update-check': {
      const { home, config } = setup();
      const outcome = await maybeUpdateClaude({ home, config, force: Boolean(flags.force) });
      console.log(JSON.stringify({ outcome, state: readUpdateState(home) }, null, 2));
      return;
    }
    case 'worker': {
      const id = rest[0];
      if (!isValidJobId(id)) throw new Error('job_id inválido');
      await runWorker(id, { home: getHome() });
      return;
    }
    case 'help':
    case '--help':
    case '-h':
      usage();
      return;
    default:
      usage();
      process.exitCode = 2;
  }
}

main().catch((e) => {
  const msg = e instanceof ConfigError ? e.message : e?.message || String(e);
  let cfg = null;
  try {
    cfg = loadConfig(getHome());
  } catch {
    /* ignore */
  }
  console.error(`[claude-code-mcp] erro: ${redactSecrets(msg, cfg)}`);
  process.exit(1);
});
