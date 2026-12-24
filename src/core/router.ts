import { DEFAULT_UNKNOWN_MEM_MB } from './config.js';
import { nowIso } from './ids.js';
import type { AgentRecord, RankedCandidate, RouteDecision, ScoreBreakdown, TaskSpec } from './types.js';

export interface RouterOptions {
  load?: (agentId: string) => number;
}

function costWeight(tier: AgentRecord['costTier']): number {
  switch (tier) {
    case 'local':
      return 1.0;
    case 'free':
      return 0.8;
    case 'unknown':
      return 0.5;
    case 'paid':
      return 0.4;
  }
}

function healthFactor(health: AgentRecord['health']): number {
  if (health === 'online') return 1.0;
  if (health === 'degraded') return 0.5;
  return 0;
}

export function routeTask(
  agents: AgentRecord[],
  spec: TaskSpec,
  options: RouterOptions = {}
): RouteDecision {
  const required = spec.constraints?.requiredCapabilities ?? [];
  const prefer = spec.constraints?.prefer ?? [];
  const exclude = spec.constraints?.exclude ?? [];
  const maxBudgetMb = spec.constraints?.maxBudgetMb;
  const load = options.load ?? (() => 0);

  const ranked: RankedCandidate[] = agents.map((agent) => {
    const reasons: string[] = [];
    let excluded = false;
    let excludeReason: string | undefined;

    const reject = (reason: string): void => {
      excluded = true;
      excludeReason = reason;
    };

    if (!agent.enabled || agent.health === 'disabled') reject('disabled');
    else if (agent.health === 'offline') reject('offline');
    else if (exclude.includes(agent.id)) reject('in exclude list');
    else if (required.some((cap) => !agent.capabilities.includes(cap))) {
      reject(`missing ${required.filter((cap) => !agent.capabilities.includes(cap)).join(', ')}`);
    } else {
      const effectiveMem = agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB;
      if (maxBudgetMb !== undefined && effectiveMem > maxBudgetMb) {
        reject(`memory ${effectiveMem}MB > budget ${maxBudgetMb}MB`);
      }
    }

    const coverage = excluded || required.length === 0 ? 0 : 1.0;
    const healthVal = healthFactor(agent.health);
    const fitVal = maxBudgetMb === undefined ? 1.0 : (agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB) <= maxBudgetMb ? 1.0 : 0;
    const preferenceVal = prefer.includes(agent.id) ? 1.0 : 0;
    const costVal = costWeight(agent.costTier);
    const priorityVal = Math.max(0, Math.min(1, (200 - agent.priority) / 200));
    const coldPenalty = agent.coldStartMs > 10000 ? 15 : 0;
    const loadVal = Math.max(0, Math.min(1, load(agent.id)));
    const loadPenalty = 20 * loadVal;

    const total = excluded
      ? 0
      : Math.max(
          0,
          40 * coverage +
            20 * healthVal +
            15 * fitVal +
            10 * preferenceVal +
            10 * costVal +
            5 * priorityVal -
            coldPenalty -
            loadPenalty
        );

    if (!excluded) {
      reasons.push(`capabilities ${required.length}/${required.length}`);
      reasons.push(agent.health);
      reasons.push(agent.costTier);
      if (preferenceVal) reasons.push('preference +10');
      if (coldPenalty) reasons.push(`cold start -${coldPenalty}`);
      if (loadPenalty) reasons.push(`load -${loadPenalty.toFixed(1)}`);
    }

    const score: ScoreBreakdown = {
      capabilityCoverage: 40 * coverage,
      healthFactor: 20 * healthVal,
      resourceFit: 15 * fitVal,
      preferenceBonus: 10 * preferenceVal,
      costTierWeight: 10 * costVal,
      priorityNormalized: 5 * priorityVal,
      coldStartPenalty: coldPenalty,
      loadPenalty,
      total,
    };
    return { agent, score, reasons, excluded, excludeReason };
  });

  ranked.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    return b.score.total - a.score.total || a.agent.priority - b.agent.priority;
  });

  const selected = ranked.find((c) => !c.excluded);
  return {
    generatedAt: nowIso(),
    title: spec.title,
    requiredCapabilities: required,
    maxBudgetMb,
    ranked,
    selectedAgentId: selected?.agent.id ?? null,
  };
}
