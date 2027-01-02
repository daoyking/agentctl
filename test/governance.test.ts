import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AlertManager } from '../src/core/alerts.js';
import { ApprovalStore, digestPrompt, riskForSideEffects } from '../src/core/approval.js';
import {
  buildCalibrationReport,
  calibrateModelDecision,
  calibrateRouteDecision,
  loadCalibrationConfig,
  saveCalibrationConfig,
  smoothedReliability,
} from '../src/core/calibration.js';
import { Gateway } from '../src/core/gateway.js';
import { decideModel } from '../src/core/model-router.js';
import { upsertModelProvider, type ModelInfo } from '../src/core/models.js';
import { Registry } from '../src/core/registry.js';
import { routeTask } from '../src/core/router.js';
import { Scheduler } from '../src/core/scheduler.js';
import { Trace } from '../src/core/trace.js';
import { startUiServer } from '../src/cli/ui.js';

async function mockModelServer(): Promise<{ server: Server; url: string }> {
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
      res.end(JSON.stringify({ choices: [{ message: { content: `echo:${prompt}` } }], usage: { completion_tokens: 10 } }));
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

function fixtureRegistry(tmp: string): Registry {
  const registry = new Registry(join(tmp, 'registry.db'));
  for (const id of ['fast-good', 'slow-bad']) {
    registry.upsert({
      id,
      displayName: id,
      adapter: 'stdio',
      source: 'manual',
      sourceRef: null,
      endpoint: id === 'fast-good' ? '/usr/bin/true' : '/usr/bin/false',
      argsJson: '[]',
      envAllowlist: [],
      capabilities: ['code.read'],
      health: 'online',
      lastSeenAt: new Date().toISOString(),
      memEstimateMb: 256,
      maxConcurrency: 1,
      coldStartMs: 0,
      costTier: 'local',
      priority: id === 'fast-good' ? 50 : 10,
      enabled: true,
      notes: null,
    });
  }
  return registry;
}

describe('human approval queue', () => {
  it('creates, decides, expires and consumes requests exactly once', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-apr-'));
    try {
      assert.equal(riskForSideEffects('read_only'), 'low');
      assert.equal(riskForSideEffects('writes_files'), 'medium');
      assert.equal(riskForSideEffects('external'), 'high');

      const store = new ApprovalStore(tmp, 1000);
      const req = { prompt: 'delete temp files', sideEffects: 'writes_files' as const };
      const created = store.create({ source: 'cli', request: req, executionMode: 'agent-dispatch', modelId: null, agentId: null, policy: 'local-first' });
      assert.equal(created.status, 'pending');
      assert.equal(created.risk, 'medium');
      assert.equal(created.promptDigest, digestPrompt('delete temp files'));
      assert.equal(store.list('pending').length, 1);

      assert.throws(() => store.consume(created.id, 'delete temp files'), /not approved/);
      const approved = store.decide(created.id, 'approved', { decidedBy: 'alice', note: 'ok' });
      assert.equal(approved.decidedBy, 'alice');
      assert.throws(() => store.decide(created.id, 'rejected'), /cannot decide/);
      assert.throws(() => store.consume(created.id, 'different prompt'), /prompt mismatch/);

      const consumed = store.consume(created.id, 'delete temp files');
      assert.equal(consumed.status, 'consumed');
      assert.ok(consumed.consumedAt);
      assert.throws(() => store.consume(created.id, 'delete temp files'), /not approved/);

      const rejected = store.create({ source: 'ui', request: { prompt: 'push', sideEffects: 'external' }, executionMode: 'agent-dispatch', modelId: null, agentId: null, policy: 'local-first' });
      assert.equal(store.decide(rejected.id, 'rejected').status, 'rejected');

      const shortTtl = new ApprovalStore(tmp, 1000);
      const stale = shortTtl.create({ source: 'mcp', request: { prompt: 'stale', sideEffects: 'writes_files' }, executionMode: 'model-inference', modelId: null, agentId: null, policy: 'local-first' });
      const future = new Date(Date.now() + 10_000);
      assert.equal(shortTtl.expireStale(future), 1);
      assert.equal(shortTtl.get(stale.id)?.status, 'expired');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gateway gates side effects, then executes once after approval', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-apr-gw-'));
    const registry = fixtureRegistry(tmp);
    const trace = new Trace(join(tmp, 'runs'));
    const scheduler = new Scheduler({ budgetMb: 4096, maxConcurrency: 2, alerts: new AlertManager() });
    const mock = await mockModelServer();
    try {
      const gateway = new Gateway({
        registry,
        scheduler,
        trace,
        dataDir: tmp,
        providers: [{ id: 'mock-local', kind: 'openai-compatible', displayName: 'Mock', baseUrl: mock.url, local: true, enabled: true, priority: 5 }],
        probeTimeoutMs: 2000,
      });

      const prompt = 'scan and write report';
      const gated = await gateway.submit({ prompt, mode: 'model', sideEffects: 'writes_files' });
      assert.equal(gated.awaitingApproval, true);
      assert.ok(gated.approval);
      assert.equal(gated.approval.status, 'pending');
      assert.equal(gated.message.approvalId, gated.approval.id);
      assert.equal(gated.message.runId, undefined);

      gateway.approvals.decide(gated.approval.id, 'approved');
      const executed = await gateway.submit({ prompt, approvalId: gated.approval.id });
      assert.equal(executed.awaitingApproval, false);
      assert.equal(executed.approval?.status, 'consumed');
      assert.equal(executed.message.content, `echo:${prompt}`);
      assert.ok(executed.message.runId);

      await assert.rejects(() => gateway.submit({ prompt, approvalId: gated.approval.id }), /not approved/);

      const bypass = await gateway.submit({ prompt, mode: 'model', sideEffects: 'writes_files', skipApproval: true });
      assert.equal(bypass.awaitingApproval, false);
      assert.equal(bypass.message.content, `echo:${prompt}`);
    } finally {
      await new Promise<void>((r) => mock.server.close(() => r()));
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('historical decision weight calibration', () => {
  it('builds reliability report and applies explainable score deltas only when enabled', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-cal-'));
    const registry = fixtureRegistry(tmp);
    try {
      assert.equal(loadCalibrationConfig(tmp).enabled, false);
      assert.ok(smoothedReliability(9, 10) > smoothedReliability(1, 10));

      const spec = { version: 1, title: 'cal', input: { prompt: 'read code' }, sideEffects: 'none' as const };
      const base = routeTask(registry.list(), spec);
      // Lower priority "slow-bad" wins initially.
      assert.equal(base.selectedAgentId, 'slow-bad');

      for (let i = 0; i < 4; i++) {
        const t = registry.createTask({ ...spec, id: `task-good-${i}` }, base, 'succeeded');
        const r = registry.createRun(t.id, 'fast-good');
        registry.finishRun(r.id, { exitCode: 0, durationMs: 100 });
        const tb = registry.createTask({ ...spec, id: `task-bad-${i}` }, base, 'failed');
        const rb = registry.createRun(tb.id, 'slow-bad');
        registry.finishRun(rb.id, { exitCode: 1, durationMs: 5000, error: 'boom' });
      }

      const off = buildCalibrationReport(registry, tmp);
      assert.equal(off.config.enabled, false);
      assert.equal(calibrateRouteDecision(base, off).selectedAgentId, 'slow-bad');
      assert.equal(off.agents.find((a) => a.agentId === 'fast-good')?.successes, 4);
      assert.equal(off.agents.find((a) => a.agentId === 'slow-bad')?.failures, 4);

      const cfg = saveCalibrationConfig({ enabled: true, strength: 0.8, minSamples: 2 }, tmp);
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.strength, 0.8);
      const on = buildCalibrationReport(registry, tmp);
      const good = on.agents.find((a) => a.agentId === 'fast-good')!;
      const bad = on.agents.find((a) => a.agentId === 'slow-bad')!;
      assert.ok(good.suggestedDelta > 0);
      assert.ok(bad.suggestedDelta < 0);
      const adjusted = calibrateRouteDecision(base, on);
      assert.equal(adjusted.selectedAgentId, 'fast-good');
      assert.ok(adjusted.ranked.some((c) => c.reasons.some((r) => r.includes('history calibration'))));

      const models: ModelInfo[] = [
        { id: 'local:fast', providerId: 'local', providerName: 'L', name: 'fast', local: true, kind: 'ollama', health: 'online', sizeMb: 1000, capabilities: ['chat'], loaded: false, costTier: 'local', priority: 10, baseUrl: 'http://127.0.0.1:11434', hasApiKey: false },
        { id: 'local:slow', providerId: 'local', providerName: 'L', name: 'slow', local: true, kind: 'ollama', health: 'online', sizeMb: 1000, capabilities: ['chat'], loaded: false, costTier: 'local', priority: 5, baseUrl: 'http://127.0.0.1:11434', hasApiKey: false },
      ];
      const { appendSample } = await import('../src/core/metrics.js');
      for (let i = 0; i < 3; i++) {
        appendSample({ at: new Date().toISOString(), sessionId: 's', policy: 'local-first', modelId: 'local:fast', providerId: 'local', local: true, fallbackUsed: false, executionMode: 'model-inference', durationMs: 100, completionTokens: 20, tokensPerSecond: 50, tokensEstimated: false, promptPreview: '' }, tmp);
        appendSample({ at: new Date().toISOString(), sessionId: 's', policy: 'local-first', modelId: 'local:slow', providerId: 'local', local: true, fallbackUsed: false, executionMode: 'model-inference', durationMs: 1000, completionTokens: 10, tokensPerSecond: 2, tokensEstimated: false, promptPreview: '' }, tmp);
      }
      const withModels = buildCalibrationReport(registry, tmp);
      assert.ok(withModels.models.find((m) => m.modelId === 'local:fast')!.suggestedDelta > 0);
      const md = decideModel(models, { policy: 'local-first' });
      assert.equal(md.selected?.id, 'local:slow');
      assert.equal(calibrateModelDecision(md, withModels).selected?.id, 'local:fast');
    } finally {
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('UI exposes approval and calibration endpoints', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-gov-ui-'));
    const registry = fixtureRegistry(tmp);
    const trace = new Trace(join(tmp, 'runs'));
    const scheduler = new Scheduler({ budgetMb: 4096, maxConcurrency: 2, alerts: new AlertManager() });
    const mock = await mockModelServer();
    const handle = await startUiServer({ registry, scheduler, trace, port: 0 });
    try {
      const post = async (path: string, body: unknown) =>
        fetch(`${handle.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const provider = await post('/api/providers', {
        id: 'gov-mock',
        kind: 'openai-compatible',
        displayName: 'Gov Mock',
        baseUrl: mock.url,
        apiKey: 'sk-gov-secret',
        local: true,
        priority: 3,
      });
      assert.equal(provider.status, 200);

      const gated = await (await post('/api/chat', { prompt: 'write file', mode: 'model', sideEffects: 'writes_files' })).json();
      assert.equal(gated.awaitingApproval, true);
      const id = gated.approval.id as string;

      const list = await (await fetch(`${handle.url}/api/approvals?status=pending`)).json();
      assert.equal(list.length, 1);
      assert.equal(list[0].id, id);

      const approved = await post(`/api/approvals/${id}/approve`, { decidedBy: 'qa' });
      assert.equal(approved.status, 200);
      assert.equal((await approved.json()).status, 'approved');

      const executed = await (await post('/api/chat', { prompt: 'write file', approvalId: id })).json();
      assert.equal(executed.approval.status, 'consumed');
      assert.equal(executed.message.content, 'echo:write file');

      const rejected = await post('/api/approvals/nonexistent/reject', {});
      assert.equal(rejected.status, 404);

      const cal = await (await fetch(`${handle.url}/api/calibration`)).json();
      assert.equal(cal.config.enabled, false);
      const updated = await (await post('/api/calibration', { enabled: true, strength: 0.5 })).json();
      assert.equal(updated.config.enabled, true);
      assert.equal(updated.report.config.strength, 0.5);
    } finally {
      await handle.close();
      await new Promise<void>((r) => mock.server.close(() => r()));
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
