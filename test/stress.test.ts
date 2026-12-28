import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { runStressTest } from '../src/core/stress.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(resolve(here, '..'), 'dist', 'cli', 'index.js');

function runCli(dataDir: string, args: string[]) {
  return spawnSync(process.execPath, [cli, '--data-dir', dataDir, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('Scheduler stress testing', () => {
  it('is deterministic for a fixed seed and reports peak pressure', async () => {
    const opts = { tasks: 16, concurrency: 2, budgetMb: 1024, waitTimeoutMs: 100, holdMs: 3, seed: 7 };
    const first = await runStressTest(opts);
    const second = await runStressTest(opts);
    assert.equal(first.passed, true);
    assert.equal(first.succeeded, 16);
    assert.equal(first.peakConcurrency, 2);
    assert.ok(first.peakUsedMemMb > 0 && first.peakUsedMemMb <= 1024);
    assert.ok(first.peakWaiters > 0);
    assert.ok(first.avgWaitMs >= 0 && first.maxWaitMs >= first.avgWaitMs);
    assert.equal(first.timedOut, second.timedOut);
    assert.equal(first.peakWaiters, second.peakWaiters);
    assert.deepEqual(first.alertCodes, second.alertCodes);
    assert.ok(first.alerts.total > 0);
    assert.ok(first.pressureSamples.warning + first.pressureSamples.critical > 0);
  });

  it('surfaces queue timeouts and critical alerts under heavy contention', async () => {
    const report = await runStressTest({
      tasks: 24,
      concurrency: 1,
      budgetMb: 512,
      waitTimeoutMs: 10,
      holdMs: 12,
      seed: 11,
    });
    assert.equal(report.passed, false);
    assert.ok(report.timedOut > 0);
    assert.ok(report.alerts.critical > 0);
    assert.ok(report.alertCodes.includes('SLOT_TIMEOUT'));
    assert.ok(report.alertCodes.includes('QUEUE_BACKLOG'));
  });

  it('exposes scheduler status, alerts persistence and stress via CLI', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-stress-'));
    try {
      const dataDir = join(tmp, 'data');
      const stress = runCli(dataDir, [
        'scheduler', 'stress',
        '--tasks', '12',
        '--concurrency', '2',
        '--budget', '1024',
        '--wait-timeout', '50',
        '--hold-ms', '3',
        '--json',
      ]);
      assert.equal(stress.status, 0, stress.stderr);
      const report = JSON.parse(stress.stdout);
      assert.equal(report.succeeded, 12);
      assert.ok(report.alerts.total > 0);

      const status = runCli(dataDir, ['scheduler', 'status']);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /Pressure:/);
      assert.match(status.stdout, /Alert log:/);

      const alerts = runCli(dataDir, ['scheduler', 'alerts', '--limit', '3', '--json']);
      assert.equal(alerts.status, 0, alerts.stderr);
      const history = JSON.parse(alerts.stdout);
      assert.ok(history.total > 0);
      assert.ok(history.alerts.length <= 3);

      const globalStatus = runCli(dataDir, ['status']);
      assert.equal(globalStatus.status, 0, globalStatus.stderr);
      assert.match(globalStatus.stdout, /Pressure:/);
      assert.match(globalStatus.stdout, /alerts /);

      const bad = runCli(dataDir, ['scheduler', 'stress', '--warn-ratio', '0.9', '--critical-ratio', '0.8']);
      assert.equal(bad.status, 2);

      const cleared = runCli(dataDir, ['scheduler', 'alerts', '--clear']);
      assert.equal(cleared.status, 0, cleared.stderr);
      const empty = runCli(dataDir, ['scheduler', 'alerts', '--json']);
      assert.equal(JSON.parse(empty.stdout).total, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
