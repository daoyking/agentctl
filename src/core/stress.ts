import { AlertManager, clampRatio, type AlertSummary, type PressureLevel, type SchedulerAlert } from './alerts.js';
import { Scheduler } from './scheduler.js';
import type { AgentRecord } from './types.js';

export interface StressOptions {
  tasks?: number;
  concurrency?: number;
  budgetMb?: number;
  waitTimeoutMs?: number;
  holdMs?: number;
  minFreeMemMb?: number;
  warnRatio?: number;
  criticalRatio?: number;
  agentMaxConcurrency?: number;
  seed?: number;
  alertSink?: (alert: SchedulerAlert) => void;
}

export interface StressReport {
  options: Omit<Required<StressOptions>, 'alertSink'>;
  durationMs: number;
  totalTasks: number;
  succeeded: number;
  timedOut: number;
  failed: number;
  peakConcurrency: number;
  peakUsedMemMb: number;
  peakWaiters: number;
  avgWaitMs: number;
  maxWaitMs: number;
  rejections: number;
  pressureSamples: Record<PressureLevel, number>;
  finalPressure: PressureLevel;
  alerts: AlertSummary;
  alertCodes: string[];
  passed: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeVirtualAgent(id: string, memEstimateMb: number, maxConcurrency = 1): AgentRecord {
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runStressTest(options: StressOptions = {}): Promise<StressReport> {
  const opts = {
    tasks: Math.max(1, Math.min(500, options.tasks ?? 24)),
    concurrency: Math.max(1, options.concurrency ?? 4),
    budgetMb: Math.max(128, options.budgetMb ?? 4096),
    waitTimeoutMs: Math.max(1, options.waitTimeoutMs ?? 200),
    holdMs: Math.max(0, options.holdMs ?? 6),
    minFreeMemMb: Math.max(0, options.minFreeMemMb ?? 0),
    warnRatio: clampRatio(options.warnRatio ?? 0.75, 0.75),
    criticalRatio: clampRatio(options.criticalRatio ?? 0.9, 0.9),
    agentMaxConcurrency: Math.max(1, options.agentMaxConcurrency ?? 1),
    seed: options.seed ?? 42,
  };
  const rand = mulberry32(opts.seed);
  const alerts = new AlertManager({
    thresholds: { warnRatio: opts.warnRatio, criticalRatio: opts.criticalRatio },
    sink: options.alertSink,
  });
  const scheduler = new Scheduler({
    budgetMb: opts.budgetMb,
    maxConcurrency: opts.concurrency,
    minFreeMemMb: opts.minFreeMemMb,
    waitTimeoutMs: opts.waitTimeoutMs,
    freeMemMb: () => Math.round(opts.budgetMb * 0.8),
    alerts,
  });

  const maxMem = Math.min(Math.round(opts.budgetMb * 0.6), 3072);
  const agents = Array.from({ length: opts.tasks }, (_, i) => {
    const memMb = Math.max(64, Math.round((128 + rand() * (maxMem - 128)) / 64) * 64);
    return makeVirtualAgent(`stress-${i % 5}`, memMb, opts.agentMaxConcurrency);
  });

  const pressureSamples: Record<PressureLevel, number> = { normal: 0, warning: 0, critical: 0 };
  const sampler = setInterval(() => {
    pressureSamples[scheduler.stats().pressure]++;
  }, 2);

  const started = Date.now();
  let succeeded = 0;
  let timedOut = 0;
  let failed = 0;
  let maxWaitMs = 0;
  let totalWaitMs = 0;
  let waited = 0;

  try {
    await Promise.all(
      agents.map(async (agent, i) => {
        const runId = `stress_${String(i + 1).padStart(4, '0')}`;
        const requestedAt = Date.now();
        try {
          await scheduler.waitForSlot(agent, runId);
          const waitMs = Date.now() - requestedAt;
          totalWaitMs += waitMs;
          waited++;
          maxWaitMs = Math.max(maxWaitMs, waitMs);
          await sleep(opts.holdMs > 0 ? Math.round(opts.holdMs * (0.5 + rand())) : 0);
          scheduler.release(runId);
          succeeded++;
        } catch (err) {
          const message = (err as Error).message;
          if (/timed out/.test(message)) timedOut++;
          else failed++;
        }
      })
    );
  } finally {
    clearInterval(sampler);
  }

  const stats = scheduler.stats();
  const finalAlerts = alerts.list();
  return {
    options: opts,
    durationMs: Date.now() - started,
    totalTasks: opts.tasks,
    succeeded,
    timedOut,
    failed,
    peakConcurrency: stats.peakActiveCount,
    peakUsedMemMb: stats.peakUsedMemMb,
    peakWaiters: stats.peakWaiters,
    avgWaitMs: waited ? Math.round(totalWaitMs / waited) : 0,
    maxWaitMs,
    rejections: stats.rejections,
    pressureSamples,
    finalPressure: stats.pressure,
    alerts: alerts.summary(),
    alertCodes: [...new Set(finalAlerts.map((a) => a.code))].sort(),
    passed: failed === 0 && timedOut === 0 && succeeded === opts.tasks,
  };
}
