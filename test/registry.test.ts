import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Registry } from '../src/core/registry.js';
import type { NewAgent, TaskSpec } from '../src/core/types.js';

function agent(overrides: Partial<NewAgent> = {}): NewAgent {
  return {
    id: 'demo',
    displayName: 'Demo',
    adapter: 'stdio',
    source: 'path',
    endpoint: '/bin/true',
    capabilities: ['code.read'],
    health: 'online',
    ...overrides,
  };
}

describe('Registry', () => {
  it('upserts with added / unchanged / changed transitions', () => {
    const registry = new Registry(':memory:');
    const first = registry.upsert(agent());
    assert.equal(first.action, 'added');
    assert.equal(first.agent.health, 'online');

    const second = registry.upsert(agent());
    assert.equal(second.action, 'unchanged');

    const third = registry.upsert(agent({ capabilities: ['code.read', 'doc.write'] }));
    assert.equal(third.action, 'changed');
    assert.deepEqual(third.agent.capabilities, ['code.read', 'doc.write']);
    registry.close();
  });

  it('protects manual entries from auto-discovery overwrite', () => {
    const registry = new Registry(':memory:');
    registry.upsert(agent({ source: 'manual', endpoint: '/custom/bin', priority: 42 }));
    const outcome = registry.upsert(agent({ source: 'path', endpoint: '/bin/true', priority: 99 }));
    assert.equal(outcome.action, 'unchanged');
    assert.equal(outcome.agent.endpoint, '/custom/bin');
    assert.equal(outcome.agent.priority, 42);
    registry.close();
  });

  it('keeps disabled health when scanning a disabled config entry', () => {
    const registry = new Registry(':memory:');
    registry.upsert(agent({ source: 'config', health: 'disabled', enabled: false }));
    const outcome = registry.upsert(agent({ source: 'config', health: 'unknown', enabled: true }));
    assert.equal(outcome.agent.health, 'disabled');
    assert.equal(outcome.agent.enabled, false);
    registry.close();
  });

  it('tracks tasks and runs', () => {
    const registry = new Registry(':memory:');
    registry.upsert(agent());
    const spec: TaskSpec = {
      version: 1,
      title: 'demo task',
      input: { prompt: 'hello' },
      sideEffects: 'none',
    };
    const task = registry.createTask(spec, null);
    assert.equal(task.state, 'draft');
    const run = registry.createRun(task.id, 'demo');
    registry.finishRun(run.id, { exitCode: 0, durationMs: 12 });
    registry.updateTask(task.id, 'succeeded', 'demo');
    assert.equal(registry.getTask(task.id)?.state, 'succeeded');
    assert.equal(registry.getRun(run.id)?.exitCode, 0);
    assert.equal(registry.listRunsByTask(task.id).length, 1);
    registry.close();
  });
});
