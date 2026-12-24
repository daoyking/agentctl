import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { McpAdapter, connectMcp } from '../src/adapters/mcp.js';
import { Registry } from '../src/core/registry.js';
import type { AdapterContext, AgentRecord } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const mockServer = join(here, 'fixtures', 'mock-mcp-server.mjs');
const adapter = new McpAdapter();

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const registry = new Registry(':memory:');
  try {
    const { agent } = registry.upsert({
      id: 'mcp-test',
      adapter: 'mcp',
      source: 'manual',
      endpoint: process.execPath,
      args: [mockServer],
      capabilities: ['mcp.tools'],
      ...overrides,
    });
    return agent;
  } finally {
    registry.close();
  }
}

function makeContext(agent: AgentRecord, input: string): AdapterContext {
  return {
    runId: 'run_mcp_test',
    agent,
    input,
    cwd: resolve(here, '..'),
    artifactsDir: join(here, 'artifacts'),
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    env: {},
    onLog: () => {},
  };
}

describe('MCP Adapter (stdio)', () => {
  it('probes a real stdio MCP server and caches tool list in detail', async () => {
    const result = await adapter.probe(makeAgent());
    assert.equal(result.status, 'online');
    assert.equal(result.detail?.transport, 'stdio');
    assert.equal(result.detail?.toolCount, 2);
    assert.deepEqual(
      (result.detail?.tools as Array<{ name: string }>).map((t) => t.name),
      ['echo', 'fail']
    );
  });

  it('maps a plain prompt into the tool inputSchema and calls tools/call', async () => {
    const result = await adapter.run(makeContext(makeAgent(), 'hello mcp'));
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(result.stdout.trim(), 'echo: hello mcp');
    assert.match(result.stdout, /echo: hello mcp/);
  });

  it('supports explicit tool name and arguments via JSON input', async () => {
    const result = await adapter.run(
      makeContext(makeAgent(), JSON.stringify({ tool: 'echo', arguments: { text: 'explicit' } }))
    );
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(result.stdout.trim(), 'echo: explicit');
  });

  it('reports isError as a failed run', async () => {
    const result = await adapter.run(
      makeContext(makeAgent(), JSON.stringify({ tool: 'fail', arguments: {} }))
    );
    assert.equal(result.exitCode, 1);
    assert.match(result.error || '', /isError/);
    assert.match(result.stdout, /intentional failure/);
  });

  it('rejects an unknown tool name', async () => {
    const result = await adapter.run(
      makeContext(makeAgent(), JSON.stringify({ tool: 'does-not-exist', arguments: {} }))
    );
    assert.equal(result.exitCode, 1);
    assert.match(result.error || '', /tool not found/);
  });

  it('reports spawn failure as offline probe instead of crashing', async () => {
    const agent = makeAgent({ endpoint: '/nonexistent/agentctl-mcp-binary' });
    const result = await adapter.probe(agent);
    assert.equal(result.status, 'offline');
    assert.match(String(result.detail?.reason), /ENOENT|spawn/);
  });

  it('times out during initialize handshake', async () => {
    const agent = makeAgent();
    await assert.rejects(
      connectMcp(agent, { timeoutMs: 300, env: { MOCK_MCP_HANG: '1' } }),
      /timeout/i
    );
  });
});

describe('MCP Adapter (HTTP)', () => {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const msg = JSON.parse(body) as { id?: number; method?: string; params?: Record<string, unknown> };
    if (msg.method?.startsWith('notifications/')) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (msg.method === 'initialize') {
      result = { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-http-mcp', version: '1.0' } };
    } else if (msg.method === 'tools/list') {
      result = { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
    } else if (msg.method === 'tools/call') {
      const args = msg.params?.arguments as Record<string, unknown> | undefined;
      result = { content: [{ type: 'text', text: `http-echo: ${args?.text ?? ''}` }] };
    } else {
      res.writeHead(400).end(JSON.stringify({ error: 'unknown method' }));
      return;
    }
    const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
    if (req.url === '/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'test-session' });
      res.end(`event: message\ndata: ${payload}\n\n`);
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'test-session' });
      res.end(payload);
    }
  });

  after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  it('refuses non-loopback HTTP MCP endpoints', async () => {
    const agent = makeAgent({ endpoint: 'https://example.com/mcp' });
    const result = await adapter.probe(agent);
    assert.equal(result.status, 'offline');
    assert.match(String(result.detail?.reason), /loopback only/);
  });

  it('runs tools/list and tools/call over loopback HTTP JSON and SSE', async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no server address');
    const base = `http://127.0.0.1:${addr.port}`;

    for (const path of ['/mcp', '/sse']) {
      const agent = makeAgent({ endpoint: base + path });
      const probe = await adapter.probe(agent);
      assert.equal(probe.status, 'online', String(probe.detail?.reason));
      assert.equal(probe.detail?.transport, 'http');
      const result = await adapter.run(makeContext(agent, 'via http'));
      assert.equal(result.exitCode, 0, result.error);
      assert.equal(result.stdout.trim(), 'http-echo: via http');
    }
  });
});
