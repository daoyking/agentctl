import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';
import { nowIso } from './ids.js';
import { readSamples } from './metrics.js';
import type { ModelDecision } from './model-router.js';
import type { Registry } from './registry.js';
import type { RouteDecision, ScoreBreakdown } from './types.js';

export interface CalibrationConfig {
  enabled: boolean;
  /** 0..1 — how strongly historical outcomes move router scores. */
  strength: number;
  /** Minimum observations before a reliability signal is trusted. */
  minSamples: number;
  updatedAt: string;
}

export interface AgentOutcome {
  agentId: string;
  runs: number;
  successes: number;
  failures: number;
  /** Bayesian-smoothed success rate with prior 0.75 / weight 3. */
  reliability: number;
  avgDurationMs: number;
  p90DurationMs: number;
  avgMemPeakMb: number;
  lastRunAt: string | null;
  suggestedDelta: number;
  trend: 'improving' | 'stable' | 'degrading';
}

export interface ModelOutcome {
  modelId: string;
  providerId: string | null;
  local: boolean;
  samples: number;
  avgTps: number;
  errorRate: number;
  avgDurationMs: number;
  suggestedDelta: number;
}

export interface CalibrationReport {
  generatedAt: string;
  config: CalibrationConfig;
  agents: AgentOutcome[];
  models: ModelOutcome[];
  summary: {
    totalRuns: number;
    totalSamples: number;
    calibratedAgents: number;
    calibratedModels: number;
    topAgentId: string | null;
    topModelId: string | null;
  };
}

const DEFAULT_CONFIG: CalibrationConfig = {
  enabled: false,
  strength: 0.6,
  minSamples: 2,
  updatedAt: '',
};

export function calibrationPath(dataDir = DATA_DIR): string {
  return join(dataDir, 'calibration.json');
}

export function loadCalibrationConfig(dataDir = DATA_DIR): CalibrationConfig {
  const path = calibrationPath(dataDir);
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CalibrationConfig>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CONFIG.enabled,
      strength: clamp(parsed.strength ?? DEFAULT_CONFIG.strength, 0, 1),
      minSamples: Math.max(1, Math.round(parsed.minSamples ?? DEFAULT_CONFIG.minSamples)),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveCalibrationConfig(
  patch: Partial<Pick<CalibrationConfig, 'enabled' | 'strength' | 'minSamples'>>,
  dataDir = DATA_DIR
): CalibrationConfig {
  const current = loadCalibrationConfig(dataDir);
  const next: CalibrationConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    strength: clamp(patch.strength ?? current.strength, 0, 1),
    minSamples: Math.max(1, Math.round(patch.minSamples ?? current.minSamples)),
    updatedAt: nowIso(),
  };
  writeFileSync(calibrationPath(dataDir), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function round(n: number, digits = 1): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function percentile(values: number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q));
  return sorted[idx];
}

/** Bayesian-smoothed reliability with prior 0.75 and weight 3. */
export function smoothedReliability(successes: number, total: number): number {
  return (successes + 0.75 * 3) / (total + 3);
}

export function buildCalibrationReport(
  registry: Registry,
  dataDir = DATA_DIR,
  maxRuns = 1000
): CalibrationReport {
  const config = loadCalibrationConfig(dataDir);
  const runs = registry.listRuns(maxRuns).filter((r) => r.endedAt !== null);
  const samples = readSamples(dataDir);

  const byAgent = new Map<string, typeof runs>();
  for (const run of runs) {
    const list = byAgent.get(run.agentId) ?? [];
    list.push(run);
    byAgent.set(run.agentId, list);
  }

  const agents: AgentOutcome[] = [...byAgent.entries()].map(([agentId, list]) => {
    const successes = list.filter((r) => r.exitCode === 0).length;
    const failures = list.length - successes;
    const reliability = smoothedReliability(successes, list.length);
    const durations = list.map((r) => r.durationMs ?? 0).filter((d) => d > 0);
    const mems = list.map((r) => r.memPeakMb ?? 0).filter((m) => m > 0);
    const avgDurationMs = durations.length
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : 0;
    const p90DurationMs = Math.round(percentile(durations, 0.9));
    const avgMemPeakMb = mems.length ? Math.round(mems.reduce((a, b) => a + b, 0) / mems.length) : 0;
    const lastRunAt = list.reduce((acc, r) => (r.startedAt > acc ? r.startedAt : acc), '');

    // Recent half vs older half determines trend.
    const ordered = [...list].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const mid = Math.floor(ordered.length / 2);
    const older = ordered.slice(0, mid);
    const recent = ordered.slice(mid);
    const rate = (xs: typeof ordered) =>
      xs.length ? xs.filter((r) => r.exitCode === 0).length / xs.length : 0.75;
    const trend: AgentOutcome['trend'] =
      older.length >= 2 && recent.length >= 2
        ? rate(recent) - rate(older) > 0.15
          ? 'improving'
          : rate(recent) - rate(older) < -0.15
            ? 'degrading'
            : 'stable'
        : 'stable';

    const matured = list.length >= config.minSamples;
    const reliabilityDelta = (reliability - 0.75) * 32; // ±8 pts at extremes
    const speedDelta = avgDurationMs > 0 ? clamp(3000 / avgDurationMs - 1, -2, 3) : 0;
    const trendDelta = trend === 'improving' ? 2 : trend === 'degrading' ? -2 : 0;
    const suggestedDelta = matured ? round((reliabilityDelta + speedDelta + trendDelta) * config.strength) : 0;

    return {
      agentId,
      runs: list.length,
      successes,
      failures,
      reliability: round(reliability, 3),
      avgDurationMs,
      p90DurationMs,
      avgMemPeakMb,
      lastRunAt: lastRunAt || null,
      suggestedDelta,
      trend,
    };
  });
  agents.sort((a, b) => b.suggestedDelta - a.suggestedDelta || b.reliability - a.reliability);

  const byModel = new Map<string, typeof samples>();
  for (const s of samples) {
    if (!s.modelId) continue;
    const list = byModel.get(s.modelId) ?? [];
    list.push(s);
    byModel.set(s.modelId, list);
  }
  const models: ModelOutcome[] = [...byModel.entries()].map(([modelId, list]) => {
    const avgTps = round(list.reduce((a, s) => a + s.tokensPerSecond, 0) / list.length);
    const errorRate = round(list.filter((s) => s.error).length / list.length, 3);
    const avgDurationMs = Math.round(list.reduce((a, s) => a + s.durationMs, 0) / list.length);
    const matured = list.length >= config.minSamples;
    const suggestedDelta = matured
      ? round((clamp(avgTps / 10, -3, 6) - errorRate * 15) * config.strength)
      : 0;
    return {
      modelId,
      providerId: list[list.length - 1].providerId,
      local: list[list.length - 1].local,
      samples: list.length,
      avgTps,
      errorRate,
      avgDurationMs,
      suggestedDelta,
    };
  });
  models.sort((a, b) => b.suggestedDelta - a.suggestedDelta || b.avgTps - a.avgTps);

  return {
    generatedAt: nowIso(),
    config,
    agents,
    models,
    summary: {
      totalRuns: runs.length,
      totalSamples: samples.length,
      calibratedAgents: agents.filter((a) => a.suggestedDelta !== 0).length,
      calibratedModels: models.filter((m) => m.suggestedDelta !== 0).length,
      topAgentId: agents[0]?.agentId ?? null,
      topModelId: models[0]?.modelId ?? null,
    },
  };
}

/** Apply historical reliability bonus to an agent RouteDecision without mutating the input. */
export function calibrateRouteDecision(decision: RouteDecision, report: CalibrationReport): RouteDecision {
  if (!report.config.enabled) return decision;
  const deltas = new Map(report.agents.map((a) => [a.agentId, a.suggestedDelta]));
  const ranked = decision.ranked.map((c) => {
    const delta = c.excluded ? 0 : (deltas.get(c.agent.id) ?? 0);
    if (delta === 0) return c;
    const score: ScoreBreakdown = {
      ...c.score,
      calibrationBonus: delta,
      total: Math.max(0, round(c.score.total + delta)),
    };
    return {
      ...c,
      score,
      reasons: [...c.reasons, `history calibration ${delta > 0 ? '+' : ''}${delta}`],
    };
  });
  ranked.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    return b.score.total - a.score.total || a.agent.priority - b.agent.priority;
  });
  return {
    ...decision,
    ranked,
    selectedAgentId: ranked.find((c) => !c.excluded)?.agent.id ?? null,
  };
}

/** Apply historical throughput/error signal to a ModelDecision without mutating the input. */
export function calibrateModelDecision(decision: ModelDecision, report: CalibrationReport): ModelDecision {
  if (!report.config.enabled || decision.ranked.some((r) => r.reasons.includes('explicitly selected'))) {
    return decision;
  }
  const deltas = new Map(report.models.map((m) => [m.modelId, m.suggestedDelta]));
  const ranked = decision.ranked.map((r) => {
    const delta = r.excluded ? 0 : (deltas.get(r.model.id) ?? 0);
    if (delta === 0) return r;
    return {
      ...r,
      score: round(r.score + delta),
      reasons: [...r.reasons, `history calibration ${delta > 0 ? '+' : ''}${delta}`],
    };
  });
  ranked.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.model.priority !== b.model.priority) return a.model.priority - b.model.priority;
    return a.model.id.localeCompare(b.model.id);
  });
  const winner = ranked.find((r) => !r.excluded);
  const localAvailable = ranked.some((r) => !r.excluded && r.model.local);
  const fallbackUsed = !!winner && decision.policy === 'local-first' && !winner.model.local && !localAvailable;
  return {
    ...decision,
    ranked,
    selected: winner?.model ?? null,
    fallbackUsed,
    reason:
      winner && fallbackUsed
        ? 'no local model available; degraded to cloud model'
        : winner
          ? decision.reason
          : 'no available model',
  };
}
