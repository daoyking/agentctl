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

  it('enforces a free physical memory floor only when configured', () => {
    const scheduler = new Scheduler({
      budgetMb: 10000,
      maxConcurrency: 4,
      minFreeMemMb: 500,
      freeMemMb: () => 1000,
    });
    assert.match(scheduler.canStart(makeAgent('big', 600)).reason || '', /insufficient free memory/);
    assert.equal(scheduler.canStart(makeAgent('small', 400)).ok, true);

    const relaxed = new Scheduler({ budgetMb: 10000, maxConcurrency: 4, freeMemMb: () => 100 });
    assert.equal(relaxed.canStart(makeAgent('big', 600)).ok, true);
  });

  it('wakes FIFO waiters on release', async () => {
    const scheduler = new Scheduler({ budgetMb: 5000, maxConcurrency: 1 });
    const a = makeAgent('a', 100);
    assert.ok(scheduler.acquire(a, 'run_1'));
    const pending = scheduler.waitForSlot(makeAgent('b', 100), 'run_2');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(scheduler.stats().waiters, 1);
    scheduler.release('run_1');
    const slot = await pending;
    assert.equal(slot.runId, 'run_2');
    assert.equal(scheduler.stats().waiters, 0);
  });

  it('times out waiting for a slot with the blocking reason', async () => {
    const scheduler = new Scheduler({ budgetMb: 5000, maxConcurrency: 1, waitTimeoutMs: 30 });
    assert.ok(scheduler.acquire(makeAgent('a', 100), 'run_1'));
    await assert.rejects(scheduler.waitForSlot(makeAgent('b', 100), 'run_2'), /timed out waiting for resource slot: global concurrency/);
    assert.equal(scheduler.stats().waiters, 0);
  });

  it('cancels a queued waiter by runId or abort signal', async () => {
    const scheduler = new Scheduler({ budgetMb: 5000, maxConcurrency: 1, waitTimeoutMs: 5000 });
    assert.ok(scheduler.acquire(makeAgent('a', 100), 'run_1'));
    const waiting = scheduler.waitForSlot(makeAgent('b', 100), 'run_2');
    assert.equal(scheduler.cancel('run_2'), true);
    await assert.rejects(waiting, /cancelled while waiting/);

    const controller = new AbortController();
    const waiting2 = scheduler.waitForSlot(makeAgent('c', 100), 'run_3', controller.signal);
    controller.abort();
    await assert.rejects(waiting2, /cancelled while waiting/);
    assert.equal(scheduler.stats().waiters, 0);
  });

  it('tracks peak concurrency and load ratio', async () => {
    const scheduler = new Scheduler({ budgetMb: 2000, maxConcurrency: 2 });
    const a = makeAgent('a', 800, 2);
    assert.ok(scheduler.acquire(a, 'run_1'));
    assert.ok(scheduler.acquire(a, 'run_2'));
    assert.equal(scheduler.loadRatio('a'), 1);
    const stats = scheduler.stats();
    assert.equal(stats.peakActiveCount, 2);
    assert.equal(stats.peakUsedMemMb, 1600);
    assert.equal(stats.waitTimeoutMs, 60000);
    scheduler.release('run_1');
    scheduler.release('run_2');
  });
});
