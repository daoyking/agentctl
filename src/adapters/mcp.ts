import { spawn, type ChildProcess } from 'node:child_process';
import { MAX_OUTPUT_BYTES } from '../core/config.js';
import { nowIso } from '../core/ids.js';
import type { AdapterContext, AgentRecord, LogChunk, ProbeResult, RunResult } from '../core/types.js';
import { BaseAdapter, assertLoopback, filterEnv } from './base.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_HANDSHAKE_TIMEOUT_MS = 5000;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpContentItem {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpCallResult {
  content: McpContentItem[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpServerInfo {
  name?: string;
  version?: string;
}

export interface McpSessionInfo {
  protocolVersion: string;
  serverInfo?: McpServerInfo;
  transport: 'stdio' | 'http';
}

export interface McpClient {
  readonly info: McpSessionInfo;
  listTools(timeoutMs?: number): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface McpConnectOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
  onLog?: (chunk: LogChunk) => void;
  signal?: AbortSignal;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpRunConfig {
  args: string[];
  tool?: string;
  toolArgs?: Record<string, unknown>;
  env?: Record<string, string>;
  transport?: 'stdio' | 'http';
}

export function parseMcpConfig(agent: AgentRecord): McpRunConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(agent.argsJson);
  } catch {
    return { args: [] };
  }
  if (Array.isArray(parsed)) return { args: parsed.map(String) };
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    return {
      args: Array.isArray(obj.args) ? obj.args.map(String) : [],
      tool: typeof obj.tool === 'string' ? obj.tool : undefined,
      toolArgs: obj.toolArgs && typeof obj.toolArgs === 'object' && !Array.isArray(obj.toolArgs)
        ? (obj.toolArgs as Record<string, unknown>)
        : undefined,
      env: obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
        ? Object.fromEntries(Object.entries(obj.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined,
      transport: obj.transport === 'http' || obj.transport === 'stdio' ? obj.transport : undefined,
    };
  }
  return { args: [] };
}

function isHttpEndpoint(endpoint: string): boolean {
  return /^https?:\/\//i.test(endpoint);
}

function unwrapRpcResult(response: JsonRpcResponse): unknown {
  if (response.error) {
    const msg = response.error.message || `JSON-RPC error ${response.error.code ?? 'unknown'}`;
    throw new Error(`MCP RPC error: ${msg}`);
  }
  if (response.result === undefined) {
    throw new Error('MCP RPC response missing result');
  }
  return response.result;
}

function killProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  }
}

abstract class BaseMcpClient implements McpClient {
  protected nextId = 1;
  protected pending = new Map<number, Pending>();
  protected closed = false;
  protected sessionId: string | null = null;
  readonly info!: McpSessionInfo;

  protected abstract send(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  abstract close(): Promise<void>;

  protected rejectAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  protected awaitResponse(id: number, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  protected settle(response: JsonRpcResponse): void {
    if (response.id === undefined || response.id === null) return;
    const entry = this.pending.get(Number(response.id));
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(Number(response.id));
    try {
      entry.resolve(unwrapRpcResult(response));
    } catch (err) {
      entry.reject(err as Error);
    }
  }

  async initialize(timeoutMs: number): Promise<void> {
    const result = (await this.send(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'agentctl', version: '0.1.0' },
      },
      timeoutMs
    )) as { protocolVersion?: string; serverInfo?: McpServerInfo };

    this.info.protocolVersion = result.protocolVersion || MCP_PROTOCOL_VERSION;
    this.info.serverInfo = result.serverInfo;
    // MCP spec: client sends initialized notification after initialize result.
    await this.send('notifications/initialized', {}, Math.min(timeoutMs, 2000)).catch(() => {
      // Some minimal servers do not accept notifications; tools may still work.
    });
  }

  async listTools(timeoutMs = MCP_HANDSHAKE_TIMEOUT_MS): Promise<McpTool[]> {
    const result = (await this.send('tools/list', {}, timeoutMs)) as { tools?: McpTool[] };
    return Array.isArray(result.tools) ? result.tools : [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 60_000
  ): Promise<McpCallResult> {
    const result = (await this.send('tools/call', { name, arguments: args }, timeoutMs)) as McpCallResult;
    return {
      content: Array.isArray(result.content) ? result.content : [],
      isError: result.isError === true,
      structuredContent: result.structuredContent,
    };
  }
}

class StdioMcpClient extends BaseMcpClient {
  readonly info: McpSessionInfo = { protocolVersion: MCP_PROTOCOL_VERSION, transport: 'stdio' };
  private child: ChildProcess;
  private buffer = '';
  private exited = false;
  private spawnError: string | null = null;

  constructor(
    agent: AgentRecord,
    config: McpRunConfig,
    options: McpConnectOptions
  ) {
    super();
    const env = { ...filterEnv(agent.envAllowlist, process.env), ...(config.env || {}), ...(options.env || {}) };
    const child = spawn(agent.endpoint, config.args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.child = child;

    child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      if (Buffer.byteLength(this.buffer) > MAX_OUTPUT_BYTES) {
        this.buffer = this.buffer.slice(-MAX_OUTPUT_BYTES);
      }
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          this.settle(msg);
        } catch {
          options.onLog?.({ stream: 'stderr', text: line + '\n', at: nowIso() });
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      options.onLog?.({ stream: 'stderr', text: chunk.toString('utf8'), at: nowIso() });
    });

    child.stdin?.on('error', (err) => {
      options.onLog?.({ stream: 'stderr', text: `MCP stdin error: ${err.message}\n`, at: nowIso() });
    });

    child.on('error', (err) => {
      this.exited = true;
      this.spawnError = `MCP stdio process error: ${err.message}`;
      this.rejectAll(this.spawnError);
    });

    child.on('close', (code) => {
      this.exited = true;
      this.rejectAll(`MCP stdio process exited (code ${code ?? 'unknown'})`);
    });

    const abort = () => {
      killProcessGroup(child);
      this.rejectAll('MCP request cancelled');
    };
    if (options.signal) {
      if (options.signal.aborted) abort();
      else options.signal.addEventListener('abort', abort, { once: true });
    }
  }

  protected async send(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.spawnError) throw new Error(this.spawnError);
    if (this.closed || this.exited) throw new Error('MCP stdio session is closed');
    const id = this.nextId++;
    const isNotification = method.startsWith('notifications/');
    const payload = JSON.stringify({ jsonrpc: '2.0', ...(isNotification ? {} : { id }), method, params }) + '\n';
    const promise = isNotification ? Promise.resolve(undefined) : this.awaitResponse(id, timeoutMs);
    // Pending entries may be rejected on process error before the caller awaits this promise.
    promise.catch(() => {});
    try {
      this.child.stdin?.write(payload);
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err as Error);
      }
      throw err;
    }
    return promise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll('MCP session closed');
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    killProcessGroup(this.child);
  }
}

class HttpMcpClient extends BaseMcpClient {
  readonly info: McpSessionInfo = { protocolVersion: MCP_PROTOCOL_VERSION, transport: 'http' };
  private endpoint: string;

  constructor(agent: AgentRecord, options: McpConnectOptions) {
    super();
    assertLoopback(agent.endpoint);
    this.endpoint = agent.endpoint;
    if (options.signal?.aborted) throw new Error('MCP request cancelled');
  }

  protected async send(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) throw new Error('MCP HTTP session is closed');
    const id = this.nextId++;
    const isNotification = method.startsWith('notifications/');
    const body = JSON.stringify({ jsonrpc: '2.0', ...(isNotification ? {} : { id }), method, params });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = response.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 500);
      throw new Error(`MCP HTTP ${response.status}: ${text || response.statusText}`);
    }
    if (isNotification || response.status === 202 || response.status === 204) return undefined;

    const contentType = response.headers.get('content-type') || '';
    let rpc: JsonRpcResponse | undefined;
    if (contentType.includes('text/event-stream')) {
      const text = await response.text();
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        try {
          const msg = JSON.parse(line.slice(5).trim()) as JsonRpcResponse;
          if (msg.id === id || msg.error) rpc = msg;
        } catch {
          // ignore non-JSON SSE data
        }
      }
    } else {
      rpc = (await response.json()) as JsonRpcResponse;
    }
    if (!rpc) throw new Error('MCP HTTP response contained no JSON-RPC result');
    return unwrapRpcResult(rpc);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export async function connectMcp(agent: AgentRecord, options: McpConnectOptions = {}): Promise<McpClient> {
  const config = parseMcpConfig(agent);
  const transport = config.transport || (isHttpEndpoint(agent.endpoint) ? 'http' : 'stdio');
  const timeoutMs = options.timeoutMs ?? MCP_HANDSHAKE_TIMEOUT_MS;
  const client: McpClient =
    transport === 'http'
      ? new HttpMcpClient(agent, options)
      : new StdioMcpClient(agent, config, options);
  try {
    await (client as BaseMcpClient).initialize(timeoutMs);
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

function inferToolArguments(prompt: string, tool: McpTool): Record<string, unknown> {
  const schema = tool.inputSchema || {};
  const properties = (schema.properties && typeof schema.properties === 'object'
    ? schema.properties
    : {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const keys = Object.keys(properties);
  if (keys.length === 0) return {};

  const preferred = ['prompt', 'query', 'text', 'input', 'message', 'content', 'command'];
  const candidate =
    preferred.find((k) => properties[k] && properties[k].type === 'string') ||
    required.find((k) => properties[k] && properties[k].type === 'string') ||
    keys.find((k) => properties[k] && properties[k].type === 'string') ||
    (required[0] && properties[required[0]] ? required[0] : undefined);

  if (!candidate) return {};
  const type = properties[candidate]?.type;
  if (type === 'number' || type === 'integer') {
    const num = Number(prompt);
    return { [candidate]: Number.isFinite(num) ? num : 0 };
  }
  if (type === 'boolean') return { [candidate]: true };
  return { [candidate]: prompt };
}

function extractToolPlan(ctx: AdapterContext, config: McpRunConfig): {
  tool?: string;
  toolArgs?: Record<string, unknown>;
  prompt: string;
} {
  let inline: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(ctx.input);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.tool === 'string') {
      inline = parsed as Record<string, unknown>;
    }
  } catch {
    // plain prompt text
  }
  const tool = typeof inline?.tool === 'string' ? inline.tool : config.tool;
  const toolArgs =
    (inline?.arguments && typeof inline.arguments === 'object' && !Array.isArray(inline.arguments)
      ? (inline.arguments as Record<string, unknown>)
      : undefined) || config.toolArgs;
  const prompt = inline ? String(inline.prompt || inline.text || ctx.input) : ctx.input;
  return { tool, toolArgs, prompt };
}

export function renderMcpContent(content: McpContentItem[]): string {
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
      const res = item.resource as Record<string, unknown>;
      if (typeof res.text === 'string') parts.push(res.text);
    } else if (item.data && typeof item.data === 'string') {
      parts.push(`[${item.mimeType || 'binary'} ${item.data.length} chars]`);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  return parts.join('\n');
}

export class McpAdapter extends BaseAdapter {
  readonly kind = 'mcp' as const;
  private readonly activeClients = new Map<string, McpClient>();

  async probe(agent: AgentRecord, timeoutMs = MCP_HANDSHAKE_TIMEOUT_MS): Promise<ProbeResult> {
    const started = Date.now();
    let client: McpClient | undefined;
    try {
      client = await connectMcp(agent, { timeoutMs });
      const tools = await client.listTools(timeoutMs);
      return {
        status: 'online',
        latencyMs: Date.now() - started,
        detail: {
          protocolVersion: client.info.protocolVersion,
          serverInfo: client.info.serverInfo,
          transport: client.info.transport,
          toolCount: tools.length,
          tools: tools.map((t) => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err) {
      return {
        status: 'offline',
        latencyMs: Date.now() - started,
        detail: { reason: (err as Error).message },
      };
    } finally {
      await client?.close().catch(() => {});
    }
  }

  async run(ctx: AdapterContext): Promise<RunResult> {
    const startedAt = nowIso();
    const config = parseMcpConfig(ctx.agent);
    const plan = extractToolPlan(ctx, config);
    const handshakeMs = Math.min(MCP_HANDSHAKE_TIMEOUT_MS, ctx.timeoutMs);
    let stdout = '';
    let stderr = '';
    let client: McpClient | undefined;

    const finish = (exitCode: number, error?: string): RunResult => ({
      exitCode,
      stdout,
      stderr,
      artifacts: [],
      startedAt,
      endedAt: nowIso(),
      error,
    });

    try {
      client = await connectMcp(ctx.agent, {
        timeoutMs: handshakeMs,
        cwd: ctx.cwd,
        env: ctx.env,
        signal: ctx.signal,
        onLog: ctx.onLog,
      });
      this.activeClients.set(ctx.runId, client);
      const tools = await client.listTools(Math.min(ctx.timeoutMs, 15_000));
      if (tools.length === 0) {
        return finish(1, 'MCP server exposes no tools');
      }
      const tool =
        (plan.tool ? tools.find((t) => t.name === plan.tool) : undefined) ||
        tools.find((t) => plan.prompt && plan.prompt.includes(t.name)) ||
        tools[0];
      if (plan.tool && tool.name !== plan.tool) {
        return finish(1, `MCP tool not found: ${plan.tool} (available: ${tools.map((t) => t.name).join(', ')})`);
      }
      const args = plan.toolArgs || inferToolArguments(plan.prompt, tool);
      ctx.onLog({
        stream: 'system',
        text: `mcp tools/call ${tool.name} ${JSON.stringify(args).slice(0, 2000)}\n`,
        at: nowIso(),
      });
      const result = await client.callTool(tool.name, args, Math.max(1000, ctx.timeoutMs - handshakeMs));
      const text = renderMcpContent(result.content);
      if (Buffer.byteLength(text) <= MAX_OUTPUT_BYTES) stdout = text;
      ctx.onLog({ stream: result.isError ? 'stderr' : 'stdout', text: text + '\n', at: nowIso() });
      return finish(result.isError ? 1 : 0, result.isError ? `MCP tool returned isError: ${tool.name}` : undefined);
    } catch (err) {
      const message = (err as Error).message;
      stderr = message;
      ctx.onLog({ stream: 'stderr', text: message + '\n', at: nowIso() });
      return finish(ctx.signal.aborted ? 130 : 1, message);
    } finally {
      this.activeClients.delete(ctx.runId);
      await client?.close().catch(() => {});
    }
  }

  async cancel(runId: string): Promise<void> {
    const client = this.activeClients.get(runId);
    if (client) await client.close().catch(() => {});
  }
}
