import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { VERSION, redactSecrets } from './config.js';
import { ToolError } from './tools.js';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
export const LATEST_PROTOCOL_VERSION = '2025-06-18';
export const MAX_BODY_BYTES = 1024 * 1024;
export const HTTP_HOST = '127.0.0.1';

const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

/**
 * Transport-independent MCP handler.
 * @param {{tools: Array, config?: object, log?: Function}} opts
 */
export function createMcpServer({ tools, config = null, log = () => {} }) {
  const byName = new Map(tools.map((t) => [t.name, t]));

  async function callTool(params) {
    const tool = byName.get(params.name);
    const args = params.arguments ?? {};
    try {
      const obj = await tool.handler(args);
      return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `erro interno: ${e?.message || e}`;
      if (!(e instanceof ToolError)) log(`tool ${params.name} failed: ${redactSecrets(String(e?.stack || e), config)}`);
      const safe = redactSecrets(msg, config);
      return { content: [{ type: 'text', text: safe }], isError: true };
    }
  }

  async function handleOne(msg) {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      return rpcError(null, ERR.INVALID_REQUEST, 'Invalid Request');
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : undefined;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      // Responses from the client (no method) are ignored.
      if (msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
      return rpcError(hasId ? id : null, ERR.INVALID_REQUEST, 'Invalid Request');
    }
    if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return rpcError(null, ERR.INVALID_REQUEST, 'Invalid Request: bad id');
    }
    const params = msg.params ?? {};
    const isNotification = !hasId;

    if (isNotification) return null; // notifications/initialized, cancelled, etc.

    switch (msg.method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'claude-code-mcp', version: VERSION },
          instructions:
            'Use claude_start_task para iniciar uma tarefa (retorna job_id imediatamente), ' +
            'claude_get_task para consultar, claude_continue_task para continuar a sessão e claude_list_tasks para listar.',
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, {
          tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        });
      case 'tools/call': {
        if (params === null || typeof params !== 'object' || typeof params.name !== 'string') {
          return rpcError(id, ERR.INVALID_PARAMS, 'Invalid params: "name" é obrigatório');
        }
        if (!byName.has(params.name)) return rpcError(id, ERR.INVALID_PARAMS, `Unknown tool: ${params.name}`);
        if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
          return rpcError(id, ERR.INVALID_PARAMS, 'Invalid params: "arguments" deve ser objeto');
        }
        return rpcResult(id, await callTool(params));
      }
      default:
        return rpcError(id, ERR.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
    }
  }

  /** Handles a parsed message or batch. Returns response(s) or null. */
  async function handle(message) {
    if (Array.isArray(message)) {
      if (message.length === 0) return rpcError(null, ERR.INVALID_REQUEST, 'Invalid Request: empty batch');
      const out = (await Promise.all(message.map((m) => handleOne(m).catch((e) => rpcError(m?.id, ERR.INTERNAL, 'Internal error'))))).filter(Boolean);
      return out.length ? out : null;
    }
    try {
      return await handleOne(message);
    } catch (e) {
      log(`internal error: ${redactSecrets(String(e?.stack || e), config)}`);
      return rpcError(message?.id, ERR.INTERNAL, 'Internal error');
    }
  }

  /** Handles raw JSON text. */
  async function handleText(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return rpcError(null, ERR.PARSE, 'Parse error');
    }
    return handle(msg);
  }

  return { handle, handleText };
}

// ---------------------------------------------------------------- stdio

export function startStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (obj) => output.write(JSON.stringify(obj) + '\n');
  rl.on('line', (line) => {
    if (!line.trim()) return;
    server.handleText(line).then((res) => {
      if (res) write(res);
    });
  });
  return rl;
}

// ---------------------------------------------------------------- http

function tokenMatches(header, token) {
  if (typeof header !== 'string') return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  // Hash both sides so lengths match for timingSafeEqual.
  const a = crypto.createHash('sha256').update(m[1]).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function send(res, status, body, extraHeaders = {}) {
  const headers = { 'Cache-Control': 'no-store', ...extraHeaders };
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers });
  res.end(data);
}

/**
 * Creates the HTTP transport. Always binds to 127.0.0.1; refuses anything else.
 * @returns {{server: http.Server, listen: () => Promise<{address: string, port: number}>, close: () => Promise<void>}}
 */
export function createHttpTransport(mcpServer, { token, host = HTTP_HOST, port = 8765, log = () => {} } = {}) {
  if (host !== HTTP_HOST) throw new Error(`o transporte HTTP só pode escutar em ${HTTP_HOST}`);
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('http_token não configurado (mínimo 16 caracteres) em config.json; recusando iniciar HTTP');
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
      return send(res, 200, { ok: true });
    }
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });

    const origin = req.headers.origin;
    if (origin && !LOCAL_ORIGIN_RE.test(origin)) return send(res, 403, { error: 'forbidden origin' });
    if (!tokenMatches(req.headers.authorization, token)) {
      return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const ct = String(req.headers['content-type'] || '');
    if (!ct.toLowerCase().includes('application/json')) return send(res, 415, { error: 'content-type must be application/json' });

    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      send(res, 413, { error: 'payload too large' }, { Connection: 'close' });
      req.destroy();
      return;
    }
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        send(res, 413, { error: 'payload too large' }, { Connection: 'close' });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        const out = await mcpServer.handleText(text);
        if (out === null) return send(res, 202);
        const isParseError = !Array.isArray(out) && out.error?.code === ERR.PARSE;
        return send(res, isParseError ? 400 : 200, out);
      } catch (e) {
        log(`http error: ${e?.message}`);
        return send(res, 500, rpcError(null, ERR.INTERNAL, 'Internal error'));
      }
    });
    req.on('error', () => {});
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 60_000;

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HTTP_HOST, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
