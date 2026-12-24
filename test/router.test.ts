import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { routeTask } from '../src/core/router.js';
import type { AgentRecord, TaskSpec } from '../src/core/types.js';

function makeAgent(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    displayName: id,
    adapter: 'stdio',
    source: 'path',
    sourceRef: null,
    endpoint: '/bin/true',
    argsJson: '[]',
    envAllowlist: [],
    capabilities: ['code.read', 'code.edit', 'doc.write'],
    health: 'online',
    lastSeenAt: null,
    memEstimateMb: 512,
    maxConcurrency: 1,
    coldStartMs: 0,
    costTier: 'local',
    priority: 100,
    enabled: true,
    notes: null,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

const spec: TaskSpec = {
  version: 1,
  title: 'write docs',
  input: { prompt: 'write docs' },
  sideEffects: 'none',
  constraints: { requiredCapabilities: ['code.read', 'doc.write'] },
};

describe('Router', () => {
  it('selects highest scoring eligible agent and explains decision', () => {
    const decision = routeTask(
      [makeAgent('a', { priority: 140 }), makeAgent('b', { costTier: 'paid', priority: 80 })],
      spec
    );
    assert.equal(decision.selectedAgentId, 'a');
    assert.ok(decision.ranked[0].reasons.length > 0);
    assert.equal(decision.ranked[0].excluded, false);
  });

  it('hard-excludes by capability, budget, disabled and exclude list', () => {
    const decision = routeTask(
      [
        makeAgent('no-cap', { capabilities: ['code.read'] }),
        makeAgent('too-big', { memEstimateMb: 8192 }),
        makeAgent('off', { enabled: false }),
        makeAgent('excluded'),
        makeAgent('ok'),
      ],
      { ...spec, constraints: { ...spec.constraints, maxBudgetMb: 4096, exclude: ['excluded'] } }
    );
    assert.equal(decision.selectedAgentId, 'ok');
    const byId = Object.fromEntries(decision.ranked.map((c) => [c.agent.id, c]));
    assert.match(byId['no-cap'].excludeReason, /missing doc.write/);
    assert.match(byId['too-big'].excludeReason, /memory/);
    assert.equal(byId['off'].excludeReason, 'disabled');
    assert.equal(byId['excluded'].excludeReason, 'in exclude list');
  });

  it('applies preference bonus and load penalty', () => {
    const agents = [makeAgent('a', { priority: 90 }), makeAgent('b', { priority: 110 })];
    const preferred = routeTask(agents, {
      ...spec,
      constraints: { ...spec.constraints, prefer: ['b'] },
    });
    assert.equal(preferred.selectedAgentId, 'b');

    const loaded = routeTask(agents, spec, { load: (id) => (id === 'b' ? 1 : 0) });
    assert.equal(loaded.selectedAgentId, 'a');
  });

  it('returns no selection when no agent qualifies', () => {
    const decision = routeTask([makeAgent('a', { health: 'offline' })], spec);
    assert.equal(decision.selectedAgentId, null);
  });
});
