import { startJob, continueJob, JobError } from './runner.js';
import { isValidJobId, STATUSES } from './store.js';
import { RepoError } from './paths.js';
import { MODES } from './claude-args.js';

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,100}$/;

function checkArgs(args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new ToolError('arguments deve ser um objeto');
  }
  const props = schema.properties;
  for (const k of Object.keys(args)) {
    if (!(k in props)) throw new ToolError(`parâmetro desconhecido: ${k}`);
  }
  for (const k of schema.required ?? []) {
    if (args[k] === undefined || args[k] === null) throw new ToolError(`parâmetro obrigatório ausente: ${k}`);
  }
  for (const [k, spec] of Object.entries(props)) {
    const v = args[k];
    if (v === undefined || v === null) continue;
    switch (spec.type) {
      case 'string':
        if (typeof v !== 'string') throw new ToolError(`${k} deve ser string`);
        if (spec.minLength && v.trim().length < spec.minLength) throw new ToolError(`${k} não pode ser vazio`);
        if (spec.maxLength && v.length > spec.maxLength) throw new ToolError(`${k} excede ${spec.maxLength} caracteres`);
        if (spec.enum && !spec.enum.includes(v)) throw new ToolError(`${k} deve ser um de: ${spec.enum.join(', ')}`);
        break;
      case 'integer':
        if (!Number.isInteger(v)) throw new ToolError(`${k} deve ser inteiro`);
        if (spec.minimum !== undefined && v < spec.minimum) throw new ToolError(`${k} deve ser >= ${spec.minimum}`);
        break;
      case 'boolean':
        if (typeof v !== 'boolean') throw new ToolError(`${k} deve ser booleano`);
        break;
      default:
        break;
    }
  }
  return args;
}

function truncate(text, max) {
  if (typeof text !== 'string') return { text, truncated: false };
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function jobIdArg(id) {
  if (!isValidJobId(id)) throw new ToolError('job_id inválido');
  return id;
}

export function summarizeJob(job, { includeResult = true, maxResultChars = 20000 } = {}) {
  const out = { ...job };
  const req = truncate(job.request, 500);
  out.request = req.text;
  out.request_truncated = req.truncated;
  if (!includeResult) {
    delete out.result;
    out.result_truncated = false;
  } else {
    const r = truncate(job.result, maxResultChars);
    out.result = r.text ?? null;
    out.result_truncated = r.truncated;
  }
  return out;
}

const SCHEMAS = {
  claude_start_task: {
    type: 'object',
    properties: {
      repository: {
        type: 'string',
        minLength: 1,
        description: 'Repositório: caminho absoluto, "~/..." ou nome relativo à primeira raiz permitida (ex.: "my-project").',
      },
      request: { type: 'string', minLength: 1, maxLength: 50000, description: 'Pedido/prompt para o Claude Code.' },
      mode: { type: 'string', enum: [...MODES], default: 'read_only', description: 'read_only (padrão) ou work.' },
      timeout_seconds: { type: 'integer', minimum: 1, description: 'Tempo limite; limitado a max_timeout_seconds.' },
      model: { type: 'string', minLength: 1, maxLength: 100, description: 'Modelo opcional (ex.: "sonnet", "opus").' },
    },
    required: ['repository', 'request'],
    additionalProperties: false,
  },
  claude_get_task: {
    type: 'object',
    properties: {
      job_id: { type: 'string', minLength: 1, description: 'ID retornado por claude_start_task.' },
      include_result: { type: 'boolean', default: true, description: 'Incluir o texto final do Claude.' },
      max_result_chars: { type: 'integer', minimum: 1, default: 20000, description: 'Trunca o resultado neste tamanho.' },
    },
    required: ['job_id'],
    additionalProperties: false,
  },
  claude_continue_task: {
    type: 'object',
    properties: {
      job_id: { type: 'string', minLength: 1, description: 'Tarefa terminada (completed/failed) a continuar.' },
      request: { type: 'string', minLength: 1, maxLength: 50000, description: 'Novo pedido na mesma sessão.' },
      mode: { type: 'string', enum: [...MODES], description: 'Padrão: o modo da tarefa original.' },
      timeout_seconds: { type: 'integer', minimum: 1 },
    },
    required: ['job_id', 'request'],
    additionalProperties: false,
  },
  claude_list_tasks: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, default: 20, description: 'Máximo 100.' },
      status: { type: 'string', enum: [...STATUSES] },
    },
    additionalProperties: false,
  },
};

function wrap(fn) {
  return async (args) => {
    try {
      return await fn(args);
    } catch (e) {
      if (e instanceof RepoError || e instanceof JobError) throw new ToolError(e.message);
      throw e;
    }
  };
}

/**
 * @param {{store: import('./store.js').JobStore, config: object, home: string}} ctx
 */
export function createTools(ctx) {
  const { store, home } = ctx;
  const cfg = () => (typeof ctx.getConfig === 'function' ? ctx.getConfig() : ctx.config);

  return [
    {
      name: 'claude_start_task',
      description:
        'Inicia uma tarefa do Claude Code em segundo plano num repositório permitido e retorna imediatamente um job_id. ' +
        'Use claude_get_task para acompanhar.',
      inputSchema: SCHEMAS.claude_start_task,
      handler: wrap(async (args) => {
        checkArgs(args, SCHEMAS.claude_start_task);
        if (args.model != null && !MODEL_RE.test(args.model)) throw new ToolError('model inválido');
        const job = startJob({
          store,
          config: cfg(),
          home,
          repository: args.repository,
          request: args.request,
          mode: args.mode ?? 'read_only',
          timeout_seconds: args.timeout_seconds,
          model: args.model ?? null,
        });
        return {
          job_id: job.job_id,
          status: job.status,
          mode: job.mode,
          repository: job.repository,
          created_at: job.created_at,
          timeout_seconds: job.timeout_seconds,
        };
      }),
    },
    {
      name: 'claude_get_task',
      description: 'Consulta status e resultado de uma tarefa pelo job_id.',
      inputSchema: SCHEMAS.claude_get_task,
      handler: wrap(async (args) => {
        checkArgs(args, SCHEMAS.claude_get_task);
        const job = store.get(jobIdArg(args.job_id));
        if (!job) throw new ToolError('job não encontrado');
        return summarizeJob(job, {
          includeResult: args.include_result ?? true,
          maxResultChars: args.max_result_chars ?? 20000,
        });
      }),
    },
    {
      name: 'claude_continue_task',
      description:
        'Continua uma tarefa terminada na mesma sessão do Claude (--resume). Cria um NOVO job_id com parent_job_id.',
      inputSchema: SCHEMAS.claude_continue_task,
      handler: wrap(async (args) => {
        checkArgs(args, SCHEMAS.claude_continue_task);
        const job = continueJob({
          store,
          config: cfg(),
          home,
          job_id: jobIdArg(args.job_id),
          request: args.request,
          mode: args.mode,
          timeout_seconds: args.timeout_seconds,
        });
        return {
          job_id: job.job_id,
          parent_job_id: job.parent_job_id,
          status: job.status,
          mode: job.mode,
          repository: job.repository,
          created_at: job.created_at,
          timeout_seconds: job.timeout_seconds,
        };
      }),
    },
    {
      name: 'claude_list_tasks',
      description: 'Lista as tarefas mais recentes (mais novas primeiro).',
      inputSchema: SCHEMAS.claude_list_tasks,
      handler: wrap(async (args) => {
        checkArgs(args, SCHEMAS.claude_list_tasks);
        const jobs = store.list({ limit: args.limit ?? 20, status: args.status });
        return {
          jobs: jobs.map((j) => ({
            job_id: j.job_id,
            status: j.status,
            mode: j.mode,
            repository: j.repository,
            parent_job_id: j.parent_job_id,
            created_at: j.created_at,
            finished_at: j.finished_at,
            exit_code: j.exit_code,
            request_preview: typeof j.request === 'string' ? j.request.slice(0, 120) : null,
          })),
        };
      }),
    },
  ];
}
