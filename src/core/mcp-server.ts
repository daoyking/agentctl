import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { MCP_PROTOCOL_VERSION, type McpCallResult, type McpTool } from '../adapters/mcp.js';
import { MAX_OUTPUT_BYTES } from './config.js';
import { ulid } from './ids.js';
import { readSamples, summarizeSamples } from './metrics.js';
import { decideModel } from './model-router.js';
import { routeTask } from './router.js';
import type { Gateway } from './gateway.js';
import type { Registry } from './registry.js';
import type { Scheduler } from './scheduler.js';
import type { ModelPolicy } from './models.js';
import type { SideEffects } from './types.js';

export const MCP_SERVER_INFO = { name: 'agentctl', version: '0.1.0' };
export const MCP_SERVER_PROTOCOL_VERSION = MCP_PROTOCOL_VERSION;

export interface McpServerDeps {
  gateway: Gateway;
  registry: Registry;
  scheduler: Scheduler;
  dataDir: string;
}

interface RpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const OBJECT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: true,
} as const;

export const MCP_SERVER_TOOLS: McpTool[] = [
  {
    name: 'agentctl_list_agents',
    description: 'List registered local agents with capabilities, health, adapter and priority',
    inputSchema: {
      type: 'object',
      properties: {
        capability: { type: 'string', description: 'Filter by capability, e.g. code.read' },
        health: { type: 'string', enum: ['online', 'offline', 'unknown', 'degraded'] },
        enabledOnly: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'agentctl_route',
    description: 'Dry-run agent routing simulation with explainable score breakdown (no side effects)',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task description' },
        title: { type: 'string' },
        requiredCapabilities: { type: 'array', items: { type: 'string' } },
        maxBudgetMb: { type: 'number' },
        sideEffects: { type: 'string', enum: ['none', 'read_only', 'writes_files', 'external'] },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'agentctl_dispatch',
    description: 'Submit a task through the unified local-first gateway (model inference or agent dispatch). Non-none sideEffects require human approval via agentctl_approval_decide; MCP clients cannot bypass the approval queue.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task or question' },
        mode: { type: 'string', enum: ['auto', 'model', 'agent'], default: 'auto' },
        policy: { type: 'string', enum: ['local-first', 'local-only', 'auto', 'cloud-only'] },
        modelId: { type: 'string' },
        agentId: { type: 'string' },
        sessionId: { type: 'string' },
        sideEffects: { type: 'string', enum: ['none', 'read_only', 'writes_files', 'external'], default: 'none' },
        maxBudgetMb: { type: 'number' },
        approvalId: { type: 'string', description: 'Consume a previously approved request' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'agentctl_list_models',
    description: 'List discovered local/cloud models and the current routing decision (API keys are never returned)',
    inputSchema: {
      type: 'object',
      properties: {
        policy: { type: 'string', enum: ['local-first', 'local-only', 'auto', 'cloud-only'], default: 'local-first' },
        refresh: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'agentctl_infer',
    description: 'Run a direct model inference request using the local-first model router',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        policy: { type: 'string', enum: ['local-first', 'local-only', 'auto', 'cloud-only'], default: 'local-first' },
        modelId: { type: 'string' },
        sessionId: { type: 'string' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'agentctl_sessions',
    description: 'List recent sessions or read one session with its full message history',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'If omitted, returns session summaries' },
      },
    },
  },
  {
    name: 'agentctl_approvals',
    description: 'List human approval requests (optional status filter)',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired', 'consumed'] },
      },
    },
  },
  {
    name: 'agentctl_approval_decide',
    description: 'Approve or reject a pending approval request created by a side-effecting task',
    inputSchema: {
      type: 'object',
      properties: {
        approvalId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        decidedBy: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['approvalId', 'action'],
    },
  },
  {
    name: 'agentctl_calibration',
    description: 'Inspect historical decision reliability report and calibration config',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'agentctl_metrics',
    description: 'Inspect local vs cloud inference throughput (tok/s), fallbackUsed rate and recent samples',
    inputSchema: OBJECT_SCHEMA,
  },
  {
    name: 'agentctl_scheduler',
    description: 'Inspect scheduler memory budget, concurrency slots and recent alerts',
    inputSchema: OBJECT_SCHEMA,
  },
];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function toolResult(payload: unknown): McpCallResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text: text.slice(0, MAX_OUTPUT_BYTES) }],
    structuredContent: payload,
  };
}

function toolError(err: unknown): McpCallResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

function assertPolicy(value: unknown): ModelPolicy {
  const policy = str(value, 'local-first');
  if (!['local-first', 'local-only', 'auto', 'cloud-only'].includes(policy)) {
    throw new Error(`invalid policy: ${policy}`);
  }
  return policy as ModelPolicy;
}

function assertSideEffects(value: unknown): SideEffects {
  const level = str(value, 'none');
  if (!['none', 'read_only', 'writes_files', 'external'].includes(level)) {
    throw new Error(`invalid sideEffects: ${level}`);
  }
  return level as SideEffects;
}

async function callTool(name: string, args: Record<string, unknown>, deps: McpServerDeps): Promise<McpCallResult> {
  try {
    const { gateway, registry, scheduler, dataDir } = deps;
    switch (name) {
      case 'agentctl_list_agents': {
        const cap = str(args.capability);
        const health = str(args.health);
        let agents = registry.list({
          enabled: args.enabledOnly === false ? undefined : true,
          ...(cap ? { capability: cap } : {}),
          ...(health ? { health: health as never } : {}),
        });
        agents = agents.map((a) => ({
          ...a,
          envAllowlist: a.envAllowlist,
        }));
        return toolResult({ count: agents.length, agents });
      }

      case 'agentctl_route': {
        const prompt = str(args.prompt);
        if (!prompt) throw new Error('prompt is required');
        const spec = {
          version: 1 as const,
          title: str(args.title, prompt.slice(0, 48)),
          input: { prompt },
          constraints: {
            ...(Array.isArray(args.requiredCapabilities)
              ? { requiredCapabilities: args.requiredCapabilities.map(String) }
              : {}),
            ...(typeof args.maxBudgetMb === 'number' ? { maxBudgetMb: args.maxBudgetMb } : {}),
          },
          sideEffects: assertSideEffects(args.sideEffects),
        };
        return toolResult(routeTask(registry.list(), spec, { load: (id) => scheduler.loadRatio(id) }));
      }

      case 'agentctl_dispatch': {
        const prompt = str(args.prompt);
        if (!prompt) throw new Error('prompt is required');
        if (args.skipApproval === true) {
          throw new Error('MCP clients cannot bypass the human approval queue');
        }
        const mode = str(args.mode, 'auto');
        if (!['auto', 'model', 'agent'].includes(mode)) throw new Error(`invalid mode: ${mode}`);
        const result = await gateway.submit({
          prompt,
          mode: mode as never,
          ...(args.policy ? { policy: assertPolicy(args.policy) } : {}),
          ...(args.modelId ? { modelId: str(args.modelId) } : {}),
          ...(args.agentId ? { agentId: str(args.agentId) } : {}),
          ...(args.sessionId ? { sessionId: str(args.sessionId) } : {}),
          sideEffects: assertSideEffects(args.sideEffects),
          ...(typeof args.maxBudgetMb === 'number' ? { maxBudgetMb: args.maxBudgetMb } : {}),
          ...(args.approvalId ? { approvalId: str(args.approvalId) } : {}),
          approvalSource: 'mcp',
        });
        return toolResult({
          sessionId: result.session.id,
          executionMode: result.executionMode,
          modelId: result.message.modelId ?? null,
          agentId: result.message.agentId ?? null,
          runId: result.message.runId ?? null,
          taskId: result.message.taskId ?? null,
          fallbackUsed: result.fallbackUsed,
          modelDecision: result.modelDecision,
          awaitingApproval: !!result.awaitingApproval,
          approvalId: result.approval?.id ?? null,
          content: result.message.content,
          error: result.message.error ?? null,
        });
      }

      case 'agentctl_list_models': {
        const catalog = await gateway.getModelCatalog(args.refresh === true);
        const decision = decideModel(catalog.models, {
          policy: assertPolicy(args.policy),
          maxMemoryMb: scheduler.budgetMb,
        });
        return toolResult({ providers: catalog.providers, models: catalog.models, decision });
      }

      case 'agentctl_infer': {
        const prompt = str(args.prompt);
        if (!prompt) throw new Error('prompt is required');
        const result = await gateway.submit({
          prompt,
          mode: 'model',
          policy: assertPolicy(args.policy),
          ...(args.modelId ? { modelId: str(args.modelId) } : {}),
          ...(args.sessionId ? { sessionId: str(args.sessionId) } : {}),
          sideEffects: 'none',
          approvalSource: 'mcp',
        });
        return toolResult({
          sessionId: result.session.id,
          modelId: result.message.modelId ?? null,
          fallbackUsed: result.fallbackUsed,
          durationMs: result.message.durationMs ?? 0,
          completionTokens: result.message.completionTokens ?? 0,
          tokensPerSecond: result.message.tokensPerSecond ?? 0,
          tokensEstimated: !!result.message.tokensEstimated,
          content: result.message.content,
          error: result.message.error ?? null,
        });
      }

      case 'agentctl_sessions': {
        const id = str(args.sessionId);
        if (id) {
          const session = gateway.sessions.get(id);
          if (!session) throw new Error(`session not found: ${id}`);
          return toolResult(session);
        }
        return toolResult({ sessions: gateway.sessions.list() });
      }

      case 'agentctl_approvals': {
        gateway.approvals.expireStale();
        const status = str(args.status);
        return toolResult({
          approvals: gateway.approvals.list((status || undefined) as never),
        });
      }

      case 'agentctl_approval_decide': {
        const approvalId = str(args.approvalId);
        const action = str(args.action);
        if (!approvalId) throw new Error('approvalId is required');
        if (action !== 'approve' && action !== 'reject') throw new Error('action must be approve or reject');
        const record = gateway.approvals.decide(approvalId, action === 'approve' ? 'approved' : 'rejected', {
          decidedBy: str(args.decidedBy, 'mcp-operator'),
          note: str(args.note) || undefined,
        });
        return toolResult(record);
      }

      case 'agentctl_calibration': {
        return toolResult(gateway.getCalibrationReport(args.refresh === true));
      }

      case 'agentctl_metrics': {
        return toolResult(summarizeSamples(readSamples(dataDir)));
      }

      case 'agentctl_scheduler': {
        const s = scheduler.stats();
        return toolResult({
          scheduler: s,
          alerts: scheduler.alerts.list(20),
        });
      }

      default:
        throw new Error(`unknown tool: ${name}`);
    }
  } catch (err) {
    return toolError(err);
  }
}

export function handleMcpRpc(msg: RpcRequest, deps: McpServerDeps): Promise<RpcResponse | null> {
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return Promise.resolve({
      jsonrpc: '2.0',
      id: msg.id ?? null,
      error: { code: -32600, message: 'invalid JSON-RPC request' },
    });
  }
  const id = msg.id ?? null;
  const method = msg.method;
  const params = asRecord(msg.params);

  if (method.startsWith('notifications/')) return Promise.resolve(null);

  switch (method) {
    case 'initialize':
      return Promise.resolve({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_SERVER_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
        },
      });
    case 'ping':
      return Promise.resolve({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return Promise.resolve({ jsonrpc: '2.0', id, result: { tools: MCP_SERVER_TOOLS } });
    case 'tools/call': {
      const name = str(params.name);
      if (!name) {
        return Promise.resolve({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires name' },
        });
      }
      return callTool(name, asRecord(params.arguments), deps).then((result) => ({
        jsonrpc: '2.0',
        id,
        result,
      }));
    }
    default:
      return Promise.resolve({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
  }
}

export function startMcpStdioServer(deps: McpServerDeps): { close: () => void } {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RpcRequest;
    try {
      msg = JSON.parse(trimmed) as RpcRequest;
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'
      );
      return;
    }
    void handleMcpRpc(msg, deps).then((response) => {
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    });
  });
  return { close: () => rl.close() };
}

function isLoopbackHost(host: string): boolean {
  const name = host.split(':')[0].replace(/^\[|\]$/g, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '::1';
}

function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export interface McpHttpServerOptions {
  port?: number;
  host?: string;
}

export async function startMcpHttpServer(
  deps: McpServerDeps,
  opts: McpHttpServerOptions = {}
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 4174;
  if (!isLoopbackAddress(host) && host !== 'localhost') {
    throw new Error('MCP HTTP server must bind to loopback only (127.0.0.1 / ::1 / localhost)');
  }
  const sessions = new Set<string>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const rawHost = req.headers.host ?? '';
      if (!isLoopbackHost(rawHost)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'host not allowed' }));
        return;
      }
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid && !sessions.has(sid)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      if (req.method === 'DELETE') {
        if (typeof sid === 'string') sessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'method not allowed' }));
        return;
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString('utf8');
        if (Buffer.byteLength(body) > 262_144) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'request body too large' }));
          return;
        }
      }
      let msg: RpcRequest;
      try {
        msg = JSON.parse(body) as RpcRequest;
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
        return;
      }
      const response = await handleMcpRpc(msg, deps);
      const newSession = msg.method === 'initialize' ? ulid('mcps') : null;
      if (newSession) sessions.add(newSession);
      if (!response) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        ...(newSession ? { 'Mcp-Session-Id': newSession } : {}),
      });
      res.end(JSON.stringify(response));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });

  await new Promise<void>((resolve, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host === 'localhost' ? '127.0.0.1' : host}:${actualPort}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
