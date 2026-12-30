import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AlertManager } from '../src/core/alerts.js';
import { Gateway, SessionStore } from '../src/core/gateway.js';
import { decideModel } from '../src/core/model-router.js';
import {
  inferCapabilities,
  loadModelProviders,
  parseModelId,
  probeModels,
  qualifyModelId,
  removeModelProvider,
  runModelInference,
  sanitizeProviderForApi,
  upsertModelProvider,
  type ModelInfo,
  type ModelProviderConfig,
} from '../src/core/models.js';
import { Registry } from '../src/core/registry.js';
import { Scheduler } from '../src/core/scheduler.js';
import { Trace } from '../src/core/trace.js';
import { startUiServer } from '../src/cli/ui.js';

function model(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: 'local:qwen2.5:3b',
    providerId: 'local',
    providerName: 'Ollama（本机）',
    name: 'qwen2.5:3b',
    local: true,
    kind: 'ollama',
    health: 'online',
    sizeMb: 1900,
    capabilities: ['chat', 'tools'],
    loaded: false,
    costTier: 'local',
    priority: 10,
    baseUrl: 'http://127.0.0.1:11434',
    hasApiKey: false,
    ...overrides,
  };
}

async function mockOpenAiServer(opts: { sse?: boolean; apiKey?: string } = {}): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString('utf8');
    if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }, { id: 'mock-coder' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body) as { messages?: Array<{ content: string }> };
      const prompt = parsed.messages?.at(-1)?.content ?? '';
      const reply = `echo:${prompt}`;
      if (opts.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(0, 5) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(5) } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

describe('model catalog and local-first policy', () => {
  it('infers capabilities, qualifies ids and persists providers privately', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-models-'));
    try {
      assert.deepEqual(inferCapabilities('bge-m3'), ['embedding']);
      assert.ok(inferCapabilities('qwen3-coder:latest').includes('code'));
      assert.ok(inferCapabilities('deepseek-r1').includes('reasoning'));
      assert.equal(qualifyModelId('ollama', 'qwen3:4b'), 'ollama:qwen3:4b');
      assert.deepEqual(parseModelId('ollama:qwen3:4b'), { providerId: 'ollama', name: 'qwen3:4b' });
      assert.equal(parseModelId('invalid'), null);

      const cfg: ModelProviderConfig = {
        id: 'cloud-test',
        kind: 'openai-compatible',
        displayName: 'Cloud',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-secret-do-not-leak',
        local: false,
        enabled: true,
        priority: 60,
        models: ['m1'],
      };
      upsertModelProvider(cfg, tmp);
      assert.equal(statSync(join(tmp, 'model-providers.json')).mode & 0o777, 0o600);
      assert.equal(loadModelProviders(tmp).find((p) => p.id === 'cloud-test')?.apiKey, cfg.apiKey);
      const safe = sanitizeProviderForApi(cfg);
      assert.equal(safe.hasApiKey, true);
      assert.equal(JSON.stringify(safe).includes('sk-secret-do-not-leak'), false);
      assert.equal(removeModelProvider('cloud-test', tmp).some((p) => p.id === 'cloud-test'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('decides local-first, local-only, cloud-only, budget fit and explicit model', () => {
    const localSmall = model({ id: 'local:small', name: 'small', sizeMb: 1024 });
    const localBig = model({ id: 'local:big', name: 'big', sizeMb: 24000, capabilities: ['chat', 'code'] });
    const cloud = model({
      id: 'cloud:smart',
      providerId: 'cloud',
      name: 'smart',
      local: false,
      sizeMb: 0,
      capabilities: ['chat', 'code', 'reasoning'],
      costTier: 'paid',
      priority: 60,
    });
    const all = [localSmall, localBig, cloud];

    const localFirst = decideModel(all, { policy: 'local-first' });
    assert.equal(localFirst.selected?.id, 'local:big');
    assert.equal(localFirst.fallbackUsed, false);

    const localOnly = decideModel(all, { policy: 'local-only' });
    assert.equal(localOnly.selected?.local, true);
    assert.equal(localOnly.ranked.filter((r) => !r.excluded).length, 2);

    const cloudOnly = decideModel(all, { policy: 'cloud-only' });
    assert.equal(cloudOnly.selected?.id, 'cloud:smart');

    const budgeted = decideModel(all, { policy: 'local-first', maxMemoryMb: 4096 });
    assert.equal(budgeted.selected?.id, 'local:small');
    assert.equal(budgeted.fallbackUsed, false);

    const degraded = decideModel(all, { policy: 'local-first', maxMemoryMb: 512 });
    assert.equal(degraded.selected?.id, 'cloud:smart');
    assert.equal(degraded.fallbackUsed, true);
    assert.match(degraded.reason, /degraded to cloud/);

    const capability = decideModel(all, { policy: 'local-only', requiredCapabilities: ['reasoning'] });
    assert.equal(capability.selected, null);

    const explicit = decideModel(all, { modelId: 'cloud:smart' });
    assert.equal(explicit.selected?.id, 'cloud:smart');
    assert.equal(explicit.ranked.length, 1);
    assert.equal(decideModel(all, { modelId: 'nope' }).selected, null);
  });

  it('probes and runs OpenAI-compatible inference (JSON + SSE + apiKey)', async () => {
    const json = await mockOpenAiServer({ apiKey: 'sk-test' });
    const sse = await mockOpenAiServer({ sse: true });
    try {
      const provider: ModelProviderConfig = {
        id: 'mock',
        kind: 'openai-compatible',
        displayName: 'Mock',
        baseUrl: json.url,
        apiKey: 'sk-test',
        local: true,
        enabled: true,
        priority: 5,
      };
      const catalog = await probeModels([provider], 2000);
      assert.equal(catalog.providers[0].health, 'online');
      assert.deepEqual(catalog.models.map((m) => m.name), ['mock-chat', 'mock-coder']);
      assert.equal(catalog.models[0].hasApiKey, true);

      const out = await runModelInference(catalog.models[0], [{ role: 'user', content: 'hello' }], 5000, 'sk-test');
      assert.equal(out.content, 'echo:hello');

      const sseModel = model({
        providerId: 'mock-sse',
        kind: 'openai-compatible',
        baseUrl: sse.url,
        health: 'online',
      });
      const sseOut = await runModelInference(sseModel, [{ role: 'user', content: 'stream' }], 5000);
      assert.equal(sseOut.content, 'echo:stream');

      await assert.rejects(
        () => runModelInference(catalog.models[0], [{ role: 'user', content: 'hello' }], 5000, 'wrong'),
        /401|HTTP/
      );
    } finally {
      await new Promise<void>((r) => json.server.close(() => r()));
      await new Promise<void>((r) => sse.server.close(() => r()));
    }
  });
});

describe('session store and unified gateway', () => {
  it('persists sessions and routes model / agent execution', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-gateway-'));
    const registry = new Registry(join(tmp, 'registry.db'));
    const trace = new Trace(join(tmp, 'runs'));
    const scheduler = new Scheduler({ budgetMb: 4096, maxConcurrency: 2, alerts: new AlertManager() });
    const mock = await mockOpenAiServer();
    try {
      const store = new SessionStore(tmp);
      assert.deepEqual(store.list(), []);
      const providers: ModelProviderConfig[] = [
        {
          id: 'mock-local',
          kind: 'openai-compatible',
          displayName: 'Mock Local',
          baseUrl: mock.url,
          local: true,
          enabled: true,
          priority: 5,
        },
      ];
      const gateway = new Gateway({ registry, scheduler, trace, dataDir: tmp, providers, probeTimeoutMs: 2000 });

      const first = await gateway.submit({ prompt: '解释本地优先', mode: 'model', policy: 'local-first' });
      assert.equal(first.executionMode, 'model-inference');
      assert.equal(first.message.error, undefined);
      assert.equal(first.message.content, 'echo:解释本地优先');
      assert.ok(first.message.runId);
      assert.equal(first.message.modelId, 'mock-local:mock-coder');
      assert.equal(first.modelDecision.selected?.local, true);
      assert.equal(first.session.messages.length, 2);

      const second = await gateway.submit({
        prompt: '继续',
        sessionId: first.session.id,
        mode: 'model',
        maxBudgetMb: 4096,
      });
      assert.equal(second.session.messages.length, 4);
      assert.equal(second.message.content, 'echo:继续');
      assert.equal(store.list().length, 1);
      assert.equal(store.get(first.session.id)?.messages.length, 4);

      // Register a local agent and dispatch through the same unified entry.
      registry.upsert({
        id: 'mock-exec',
        displayName: 'Mock Exec',
        adapter: 'stdio',
        source: 'manual',
        sourceRef: null,
        endpoint: process.execPath,
        argsJson: '[]',
        envAllowlist: [],
        capabilities: ['code.read'],
        health: 'online',
        lastSeenAt: new Date().toISOString(),
        memEstimateMb: 256,
        maxConcurrency: 1,
        coldStartMs: 0,
        costTier: 'local',
        priority: 1,
        enabled: true,
        notes: '',
      });
      let injectedModel: string | undefined;
      const agentGateway = new Gateway({
        registry,
        scheduler,
        trace,
        dataDir: tmp,
        providers,
        runAgent: async ({ env, onLog }) => {
          injectedModel = env.AGENTCTL_MODEL;
          onLog({ stream: 'stdout', text: 'agent done', at: new Date().toISOString() });
          return {
            exitCode: 0,
            stdout: 'agent done\n',
            stderr: '',
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 1,
            error: null,
          };
        },
      });
      const dispatched = await agentGateway.submit({
        prompt: '执行代码检查',
        mode: 'agent',
        agentId: 'mock-exec',
        cwd: tmp,
      });
      assert.equal(dispatched.executionMode, 'agent-dispatch');
      assert.equal(dispatched.message.agentId, 'mock-exec');
      assert.equal(dispatched.message.content, 'agent done');
      assert.equal(injectedModel, 'mock-coder');
      assert.equal(store.delete(first.session.id), true);
      assert.equal(store.delete(first.session.id), false);
    } finally {
      await new Promise<void>((r) => mock.server.close(() => r()));
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('UI exposes model catalog, provider CRUD, sessions and chat APIs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-ui-gw-'));
    const registry = new Registry(join(tmp, 'registry.db'));
    const trace = new Trace(join(tmp, 'runs'));
    const scheduler = new Scheduler({ budgetMb: 4096, maxConcurrency: 2, alerts: new AlertManager() });
    const mock = await mockOpenAiServer();
    const handle = await startUiServer({ registry, scheduler, trace, port: 0 });
    try {
      const post = async (path: string, body: unknown) =>
        fetch(`${handle.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const badProvider = await post('/api/providers', { id: 'bad', kind: 'openai-compatible', baseUrl: 'http://example.com/v1' });
      assert.equal(badProvider.status, 400);

      const added = await post('/api/providers', {
        id: 'ui-mock',
        kind: 'openai-compatible',
        displayName: 'UI Mock',
        baseUrl: mock.url,
        apiKey: 'sk-ui-secret',
        local: true,
        priority: 3,
      });
      assert.equal(added.status, 200);
      const providers = (await added.json()) as Array<{ id: string; hasApiKey: boolean }>;
      assert.equal(providers.find((p) => p.id === 'ui-mock')?.hasApiKey, true);
      assert.equal(JSON.stringify(providers).includes('sk-ui-secret'), false);

      const catalog = await (await fetch(`${handle.url}/api/models?policy=local-first`)).json();
      assert.equal(catalog.models.length, 2);
      assert.equal(catalog.decision.selected.local, true);
      assert.equal(catalog.decision.selected.id, 'ui-mock:mock-coder');

      const chat = await post('/api/chat', { prompt: '你好', mode: 'model', policy: 'local-first' });
      assert.equal(chat.status, 200);
      const result = await chat.json();
      assert.equal(result.message.content, 'echo:你好');
      assert.ok(result.session.id);

      const sessions = await (await fetch(`${handle.url}/api/sessions`)).json();
      assert.equal(sessions.length, 1);
      const detail = await (await fetch(`${handle.url}/api/sessions/${result.session.id}`)).json();
      assert.equal(detail.messages.length, 2);
      const del = await fetch(`${handle.url}/api/sessions/${result.session.id}`, { method: 'DELETE' });
      assert.equal((await del.json()).deleted, true);

      const removed = await fetch(`${handle.url}/api/providers/ui-mock`, { method: 'DELETE' });
      assert.equal((await removed.json()).some((p: { id: string }) => p.id === 'ui-mock'), false);
      assert.equal(readFileSync(join(tmp, 'model-providers.json'), 'utf8').includes('sk-ui-secret'), false);
    } finally {
      await handle.close();
      await new Promise<void>((r) => mock.server.close(() => r()));
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
