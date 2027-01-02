import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { connectMcp, MCP_PROTOCOL_VERSION } from '../src/adapters/mcp.js';
import { AlertManager } from '../src/core/alerts.js';
import { Gateway } from '../src/core/gateway.js';
import { startMcpHttpServer, MCP_SERVER_TOOLS } from '../src/core/mcp-server.js';
import { upsertModelProvider } from '../src/core/models.js';
import { Registry } from '../src/core/registry.js';
import { Scheduler } from '../src/core/scheduler.js';
import { Trace } from '../src/core/trace.js';
import type { AgentRecord } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(resolve(here, '..'), 'dist', 'cli', 'index.js');

async function mockOpenAiServer(): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString('utf8');
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body) as { messages?: Array<{ content: string }> };
      const prompt = parsed.messages?.at(-1)?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: `echo:${prompt}` } }], usage: { completion_tokens: 6 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

function makeDeps(tmp: string) {
  const registry = new Registry(join(tmp, 'registry.db'));
  const trace = new Trace(join(tmp, 'runs'));
  const scheduler = new Scheduler({ budgetMb: 4096, maxConcurrency: 2, alerts: new AlertManager() });
  const gateway = new Gateway({ registry, scheduler, trace, dataDir: tmp });
  return { gateway, registry, scheduler, trace, dataDir: tmp };
}

function makeSelfAgent(tmp: string): AgentRecord {
  const r = new Registry(':memory:');
  try {
    const { agent } = r.upsert({
      id: 'agentctl-self',
      adapter: 'mcp',
      source: 'manual',
      endpoint: process.execPath,
      args: [cli, '--data-dir', tmp, 'mcp', 'serve', '--transport', 'stdio'],
      capabilities: ['mcp.tools'],
    });
    return agent;
  } finally {
    r.close();
  }
}

describe('agentctl MCP server', () => {
  it('exposes stdio tools, enforces approval gate and hides provider secrets', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-mcp-srv-'));
    const mock = await mockOpenAiServer();
    let client: Awaited<ReturnType<typeof connectMcp>> | undefined;
    const deps = makeDeps(tmp);
    try {
      upsertModelProvider(
        {
          id: 'mcp-secret-provider',
          kind: 'openai-compatible',
          displayName: 'Secret',
          baseUrl: mock.url,
          apiKey: 'sk-do-not-leak-mcp',
          local: true,
          enabled: true,
          priority: 5,
          models: ['mock-chat'],
        },
        tmp
      );
      deps.registry.close();

      client = await connectMcp(makeSelfAgent(tmp), { timeoutMs: 15_000 });
      assert.equal(client.info.protocolVersion, MCP_PROTOCOL_VERSION);
      assert.equal(client.info.serverInfo?.name, 'agentctl');

      const tools = await client.listTools();
      assert.equal(tools.length, MCP_SERVER_TOOLS.length);
      assert.ok(tools.some((t) => t.name === 'agentctl_infer'));

      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client!.callTool(name, args, 30_000);
        return { ...res, data: res.structuredContent as Record<string, unknown> };
      };

      assert.equal((await call('agentctl_list_agents')).data.count, 0);
      assert.ok((await call('agentctl_route', { prompt: 'read code' })).data.selectedAgentId !== undefined);
      const inferred = await call('agentctl_infer', { prompt: 'hello', policy: 'local-only' });
      assert.notEqual(inferred.isError, true);
      assert.equal(inferred.data.content, 'echo:hello');
      assert.equal(inferred.data.fallbackUsed, false);
      assert.ok((await call('agentctl_sessions')).data.sessions);

      const bypass = await call('agentctl_dispatch', {
        prompt: 'write file',
        sideEffects: 'writes_files',
        skipApproval: true,
      });
      assert.equal(bypass.isError, true);
      assert.match(String(bypass.content[0]?.text), /cannot bypass/);

      const gated = await call('agentctl_dispatch', { prompt: 'write file', sideEffects: 'writes_files' });
      assert.equal(gated.data.awaitingApproval, true);
      const approvalId = String(gated.data.approvalId);
      assert.ok(approvalId.startsWith('apr_'));
      const decide = await call('agentctl_approval_decide', { approvalId, action: 'approve', decidedBy: 'mcp-qa' });
      assert.equal(decide.data.status, 'approved');
      const executed = await call('agentctl_dispatch', { prompt: 'write file', approvalId });
      assert.equal(executed.data.content, 'echo:write file');
      assert.ok(Array.isArray((await call('agentctl_approvals')).data.approvals));

      const models = await call('agentctl_list_models');
      assert.equal(JSON.stringify(models).includes('sk-do-not-leak-mcp'), false);
      assert.notEqual((await call('agentctl_metrics')).isError, true);
      assert.notEqual((await call('agentctl_calibration')).isError, true);
      assert.notEqual((await call('agentctl_scheduler')).isError, true);
    } finally {
      await client?.close().catch(() => {});
      await new Promise<void>((r) => mock.server.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serves loopback Streamable HTTP with session header and security checks', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-mcp-http-'));
    const deps = makeDeps(tmp);
    let handle: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined;
    try {
      await assert.rejects(() => startMcpHttpServer(deps, { host: '0.0.0.0', port: 0 }), /loopback/);
      handle = await startMcpHttpServer(deps, { port: 0 });

      const rpc = (method: string, params: unknown = {}, sid?: string, host?: string) =>
        fetch(handle!.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(sid ? { 'Mcp-Session-Id': sid } : {}),
            ...(host ? { host } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });

      const forbiddenHost = await new Promise<number>((done, fail) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: Number(new URL(handle!.url).port),
            path: '/mcp',
            method: 'POST',
            headers: { host: 'evil.example.com', 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            done(res.statusCode ?? 0);
          }
        );
        req.on('error', fail);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
      });
      assert.equal(forbiddenHost, 403);

      const init = await rpc('initialize', { protocolVersion: MCP_PROTOCOL_VERSION });
      assert.equal(init.status, 200);
      const sid = init.headers.get('mcp-session-id');
      assert.ok(sid);
      const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initBody.result.serverInfo.name, 'agentctl');

      const list = await rpc('tools/list', {}, sid);
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as { result: { tools: unknown[] } };
      assert.equal(listBody.result.tools.length, MCP_SERVER_TOOLS.length);

      const call = await rpc('tools/call', { name: 'agentctl_metrics', arguments: {} }, sid);
      assert.equal(call.status, 200);
      const callBody = (await call.json()) as { result: { structuredContent: { total: number } } };
      assert.equal(typeof callBody.result.structuredContent.total, 'number');

      const del = await fetch(handle.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
      assert.equal(del.status, 204);
      const stale = await rpc('tools/list', {}, sid);
      assert.equal(stale.status, 404);
    } finally {
      await handle?.close();
      deps.registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
