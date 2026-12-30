import type { ModelCapability, ModelInfo, ModelPolicy } from './models.js';

export interface ModelRouteRequest {
  policy?: ModelPolicy;
  modelId?: string;
  requiredCapabilities?: ModelCapability[];
  /** Keep model memory within this budget when the scheduler budget is known. */
  maxMemoryMb?: number;
  /** Prefer models already loaded in memory (default true). */
  preferLoaded?: boolean;
}

export interface ModelRanking {
  model: ModelInfo;
  score: number;
  reasons: string[];
  excluded: boolean;
  excludeReason?: string;
}

export interface ModelDecision {
  generatedAt: string;
  policy: ModelPolicy;
  selected: ModelInfo | null;
  ranked: ModelRanking[];
  fallbackUsed: boolean;
  reason: string;
}

export function decideModel(catalog: ModelInfo[], req: ModelRouteRequest = {}): ModelDecision {
  const policy: ModelPolicy = req.policy ?? 'local-first';
  const required = req.requiredCapabilities ?? [];
  const ranked: ModelRanking[] = [];

  if (req.modelId) {
    const exact = catalog.find((m) => m.id === req.modelId);
    if (!exact) {
      return {
        generatedAt: new Date().toISOString(),
        policy,
        selected: null,
        ranked: [],
        fallbackUsed: false,
        reason: `specified model not found: ${req.modelId}`,
      };
    }
    return {
      generatedAt: new Date().toISOString(),
      policy,
      selected: exact,
      ranked: [{ model: exact, score: 100, reasons: ['explicitly selected'], excluded: false }],
      fallbackUsed: false,
      reason: 'explicit model selection',
    };
  }

  for (const model of catalog) {
    const reasons: string[] = [];
    let excluded = false;
    let excludeReason: string | undefined;
    const reject = (why: string) => {
      excluded = true;
      excludeReason = why;
    };

    if (policy === 'local-only' && !model.local) reject('policy local-only excludes cloud models');
    if (policy === 'cloud-only' && model.local) reject('policy cloud-only excludes local models');
    if (!excluded && req.maxMemoryMb && model.sizeMb > req.maxMemoryMb) {
      reject(`model ${model.sizeMb}MB exceeds budget ${req.maxMemoryMb}MB`);
    }
    if (!excluded) {
      for (const cap of required) {
        if (!model.capabilities.includes(cap)) {
          reject(`missing capability ${cap}`);
          break;
        }
      }
    }

    let score = 0;
    if (!excluded) {
      if (policy === 'local-first') {
        if (model.local) {
          score += 100;
          reasons.push('local-first policy');
        } else {
          reasons.push('cloud fallback candidate');
        }
      } else if (policy === 'auto') {
        if (model.local) {
          score += 25;
          reasons.push('local preference');
        }
      }
      if (req.preferLoaded !== false && model.loaded) {
        score += 15;
        reasons.push('already loaded');
      }
      for (const cap of required) {
        if (model.capabilities.includes(cap)) {
          score += 8;
          reasons.push(`cap:${cap}`);
        }
      }
      if (model.capabilities.includes('code')) {
        score += 3;
        reasons.push('code capable');
      }
      if (req.maxMemoryMb && model.sizeMb > 0) {
        const fit = Math.max(0, 1 - model.sizeMb / req.maxMemoryMb);
        score += Math.round(fit * 8);
      }
      if (!model.local && model.costTier === 'paid') {
        score -= 5;
        reasons.push('cloud paid');
      }
      score -= model.priority / 10;
      reasons.push(`priority ${model.priority}`);
      score = Math.round(score * 10) / 10;
    }

    ranked.push({ model, score, reasons, excluded, excludeReason });
  }

  ranked.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.model.priority !== b.model.priority) return a.model.priority - b.model.priority;
    return a.model.id.localeCompare(b.model.id);
  });

  const winner = ranked.find((r) => !r.excluded);
  const localAvailable = ranked.some((r) => !r.excluded && r.model.local);
  const fallbackUsed = !!winner && policy === 'local-first' && !winner.model.local && localAvailable === false;
  let reason = 'no available model';
  if (winner) {
    reason = fallbackUsed
      ? 'no local model available; degraded to cloud model'
      : winner.model.local
        ? 'selected local model'
        : 'selected cloud model';
  }
  return {
    generatedAt: new Date().toISOString(),
    policy,
    selected: winner?.model ?? null,
    ranked,
    fallbackUsed,
    reason,
  };
}
