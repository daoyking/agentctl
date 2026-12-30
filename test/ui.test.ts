import assert from 'node:assert/strict';
import { request } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AlertManager } from '../src/core/alerts.js';
import { Registry } from '../src/core/registry.js';
import { Scheduler } from '../src/core/scheduler.js';
import { Trace } from '../src/core/trace.js';
import { registerAgenthubPlatform, startUiServer, type UiServerHandle } from '../src/cli/ui.js';

async function withServer(fn: (handle: UiServerHandle, dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentctl-ui-'));
  const registry = new Registry(join(dataDir, 'registry.db'));
  const trace = new Trace(join(dataDir, 'runs'));
  const alerts = new AlertManager();
  const scheduler = new Scheduler({ budgetMb: 2048, maxConcurrency: 2, alerts });
  const handle = await startUiServer({ registry, scheduler, trace, port: 0 });
  try {
    await fn(handle, dataDir);
  } finally {
    await handle.close();
    registry.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('UI serves static assets and snapshot', async () => {
  await withServer(async (h) => {
    const html = await fetch(`${h.url}/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type') || '', /text\/html/);
    assert.match(await html.text(), /agentctl · 本地优先 Agent 工作台/);

    const css = await fetch(`${h.url}/style.css`);
    assert.equal(css.status, 200);
    assert.match(await css.text(), /--bg: #060b16/);

    const js = await fetch(`${h.url}/app.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /async function refreshAll/);

    const health = await (await fetch(`${h.url}/api/health`)).json();
    assert.equal(health.ok, true);

    const snap = await (await fetch(`${h.url}/api/snapshot`)).json();
    for (const key of ['counts', 'scheduler', 'agents', 'runs', 'alerts', 'plans', 'batches', 'stressReports', 'capabilities']) {
      assert.ok(key in snap, `missing ${key}`);
    }
    assert.equal(snap.total, 0);
  });
});

test('UI rejects path traversal, invalid host and bad log ids', async () => {
  await withServer(async (h) => {
    const trav = await fetch(`${h.url}/../../package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);

    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = request(`${h.url}/api/health`, { headers: { host: 'evil.example.com' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    const badLog = await fetch(`${h.url}/api/logs?runId=..%2Ffoo&stream=stdout`);
    assert.equal(badLog.status, 400);

    const missingLog = await fetch(`${h.url}/api/logs?runId=run_missing&stream=stdout`);
    assert.equal(missingLog.status, 404);

    const missingAgent = await fetch(`${h.url}/api/agents/nope`);
    assert.equal(missingAgent.status, 404);
  });
});

test('UI route dry-run and stress execution with persisted report', async () => {
  await withServer(async (h, dataDir) => {
    const route = await (
      await fetch(`${h.url}/api/route`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capabilities: ['model.local'], maxBudgetMb: 4096 }),
      })
    ).json();
    assert.equal(route.selectedAgentId, null);
    assert.equal(Array.isArray(route.ranked), true);

    const stress = await (
      await fetch(`${h.url}/api/stress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tasks: 8, concurrency: 2, budgetMb: 1024, waitTimeoutMs: 100, holdMs: 2 }),
      })
    ).json();
    assert.ok(stress.id);
    assert.equal(stress.report.totalTasks, 8);
    assert.equal(stress.report.succeeded, 8);
    assert.ok(existsSync(join(dataDir, 'runs', 'stress', `${stress.id}.json`)));

    const list = await (await fetch(`${h.url}/api/stress-reports`)).json();
    assert.equal(list.length, 1);
    const report = await (await fetch(`${h.url}/api/stress-reports/${stress.id}`)).json();
    assert.equal(report.id, stress.id);

    const noSave = await (
      await fetch(`${h.url}/api/stress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tasks: 2, save: false }),
      })
    ).json();
    assert.equal(noSave.id, undefined);

    const badBody = await fetch(`${h.url}/api/stress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(badBody.status, 400);
  });
});

test('UI scan updates registry and agenthub platform is idempotent', async () => {
  await withServer(async (h) => {
    const scan = await (await fetch(`${h.url}/api/scan`, { method: 'POST', body: '{}' })).json();
    assert.ok(scan.diff);
    const snap = await (await fetch(`${h.url}/api/snapshot`)).json();
    assert.ok(snap.total > 0);
    assert.ok(snap.agents.length > 0);
  });

  const config = join(mkdtempSync(join(tmpdir(), 'agentctl-hub-')), 'platforms.json');
  registerAgenthubPlatform('http://127.0.0.1:4173', config);
  registerAgenthubPlatform('http://127.0.0.1:4173', config);
  registerAgenthubPlatform('http://127.0.0.1:4180', config);
  const list = JSON.parse(readFileSync(config, 'utf8'));
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'agentctl');
  assert.equal(list[0].url, 'http://127.0.0.1:4180');
  assert.equal(list[0].kind, 'user');
  rmSync(join(config, '..'), { recursive: true, force: true });
});

test('UI server refuses non-loopback bind', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentctl-ui-'));
  const registry = new Registry(join(dataDir, 'registry.db'));
  const trace = new Trace(join(dataDir, 'runs'));
  const scheduler = new Scheduler({ budgetMb: 1024 });
  await assert.rejects(
    () => startUiServer({ registry, scheduler, trace, host: '0.0.0.0', port: 0 }),
    /loopback/
  );
  registry.close();
  rmSync(dataDir, { recursive: true, force: true });
});
