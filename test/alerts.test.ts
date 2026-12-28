import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AlertManager,
  assessPressure,
  loadAlertsFromJsonl,
  type AlertMetrics,
  type SchedulerAlert,
} from '../src/core/alerts.js';
import { Scheduler } from '../src/core/scheduler.js';
import type { AgentRecord } from '../src/core/types.js';

function metrics(patch: Partial<AlertMetrics> = {}): AlertMetrics {
  return {
    concurrencyRatio: 0.2,
    budgetRatio: 0.2,
    freeMemMb: 4000,
    minFreeMemMb: 0,
    waiters: 0,
    activeCount: 1,
    maxConcurrency: 5,
    usedMemMb: 400,
    budgetMb: 2000,
    ...patch,
  };
}

function makeAgent(id: string, memEstimateMb: number, maxConcurrency = 1): AgentRecord {
  return {
    id,
    displayName: id,
    adapter: 'stdio',
    source: 'path',
    sourceRef: null,
    endpoint: '/bin/true',
    argsJson: '[]',
    envAllowlist: [],
    capabilities: [],
    health: 'online',
    lastSeenAt: null,
    memEstimateMb,
    maxConcurrency,
    coldStartMs: 0,
    costTier: 'local',
    priority: 100,
    enabled: true,
    notes: null,
    createdAt: '',
    updatedAt: '',
  };
}

describe('AlertManager & pressure assessment', () => {
  it('classifies normal, warning and critical pressure', () => {
    assert.equal(assessPressure(metrics()).level, 'normal');
    const warn = assessPressure(metrics({ concurrencyRatio: 0.8, activeCount: 4 }));
    assert.equal(warn.level, 'warning');
    assert.match(warn.reasons.join(';'), /concurrency 4\/5/);

    const critical = assessPressure(
      metrics({ budgetRatio: 0.95, usedMemMb: 1900, waiters: 6, minFreeMemMb: 500, freeMemMb: 600 })
    );
    assert.equal(critical.level, 'critical');
    assert.match(critical.reasons.join(';'), /queue backlog 6/);
    assert.match(critical.reasons.join(';'), /free memory headroom 100MB/);
  });

  it('deduplicates within cooldown but allows warning to critical escalation', () => {
    let clock = 1000;
    const sink: SchedulerAlert[] = [];
    const alerts = new AlertManager({
      thresholds: { cooldownMs: 10_000 },
      clock: () => clock,
      sink: (a) => sink.push(a),
      makeId: () => `alert_${sink.length + 1}`,
    });
    const m = metrics({ concurrencyRatio: 0.8, activeCount: 4 });
    assert.equal(alerts.observe(m).length, 1);
    assert.equal(alerts.observe(m).length, 0);
    assert.equal(alerts.observe(metrics({ concurrencyRatio: 0.95, activeCount: 5 })).length, 1);
    assert.equal(sink[1].level, 'critical');
    assert.equal(sink[1].code, 'CONCURRENCY_HIGH');
    assert.equal(alerts.summary().critical, 1);
    assert.equal(alerts.summary().warning, 1);

    clock += 10_001;
    assert.equal(alerts.observe(m).length, 1);
    assert.equal(alerts.summary().total, 3);
    assert.equal(alerts.list(1).length, 1);
    alerts.clear();
    assert.equal(alerts.summary().total, 0);
  });

  it('caps history and parses JSONL while skipping corrupted lines', () => {
    const alerts = new AlertManager({ thresholds: { maxHistory: 3, cooldownMs: 0 } });
    for (let i = 0; i < 5; i++) {
      alerts.emit('warning', 'SLOT_REJECTED', `reject ${i}`, `key-${i}`);
    }
    assert.equal(alerts.list().length, 3);
    assert.equal(alerts.list()[0].message, 'reject 4');
    const jsonl = alerts.list().reverse().map((a) => JSON.stringify(a)).join('\n') + '\n{bad json}\n';
    assert.equal(loadAlertsFromJsonl(jsonl).length, 3);
  });

  it('records rejections, timeouts and pressure alerts from Scheduler', async () => {
    const captured: SchedulerAlert[] = [];
    const scheduler = new Scheduler({
      budgetMb: 1000,
      maxConcurrency: 1,
      waitTimeoutMs: 25,
      alerts: new AlertManager({
        thresholds: { warnRatio: 0.75, criticalRatio: 0.9, cooldownMs: 0 },
        sink: (a) => captured.push(a),
      }),
    });
    assert.ok(scheduler.acquire(makeAgent('a', 200), 'run_1'));
    assert.equal(scheduler.canStart(makeAgent('b', 200)).ok, false);
    assert.equal(scheduler.stats().rejections, 0); // pure inspection does not count
    assert.equal(scheduler.acquire(makeAgent('b', 200), 'run_2'), null);
    assert.equal(scheduler.stats().rejections, 1);
    assert.ok(captured.some((a) => a.code === 'SLOT_REJECTED'));
    assert.ok(captured.some((a) => a.code === 'CONCURRENCY_HIGH' && a.level === 'critical'));

    await assert.rejects(scheduler.waitForSlot(makeAgent('b', 200), 'run_3'), /timed out/);
    assert.equal(scheduler.stats().timeouts, 1);
    assert.ok(captured.some((a) => a.code === 'SLOT_TIMEOUT' && a.level === 'critical'));
    scheduler.release('run_1');
  });
});
