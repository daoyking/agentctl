import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scheduler } from '../src/core/scheduler.js';
import type { AgentRecord } from '../src/core/types.js';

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

describe('Scheduler', () => {
  it('enforces memory budget and per-agent concurrency', () => {
    const scheduler = new Scheduler({ budgetMb: 3000, maxConcurrency: 3 });
    const big = makeAgent('big', 2500, 1);
    assert.equal(scheduler.acquire(big, 'run_1')?.runId, 'run_1');
    assert.match(scheduler.canStart(big).reason || '', /concurrency limit/);
    assert.match(scheduler.canStart(makeAgent('other', 1000)).reason || '', /memory budget/);

    scheduler.release('run_1');
    assert.equal(scheduler.acquire(makeAgent('other', 1000), 'run_2')?.runId, 'run_2');
  });

  it('enforces global concurrency and cancels active slots', () => {
    const scheduler = new Scheduler({ budgetMb: 10000, maxConcurrency: 1 });
    const a = makeAgent('a', 100);
    const slot = scheduler.acquire(a, 'run_1');
    assert.ok(slot);
    assert.match(scheduler.canStart(makeAgent('b', 100)).reason || '', /global concurrency/);
    assert.equal(scheduler.cancel('run_1'), true);
    assert.equal(slot.controller.signal.aborted, true);
    scheduler.release('run_1');
    assert.equal(scheduler.activeSlots.length, 0);
  });
});
