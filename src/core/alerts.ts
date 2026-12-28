import { ulid } from './ids.js';

export type AlertLevel = 'warning' | 'critical';
export type PressureLevel = 'normal' | AlertLevel;

export type AlertCode =
  | 'CONCURRENCY_HIGH'
  | 'MEMORY_BUDGET_HIGH'
  | 'FREE_MEMORY_LOW'
  | 'QUEUE_BACKLOG'
  | 'SLOT_REJECTED'
  | 'SLOT_TIMEOUT';

export interface AlertThresholds {
  warnRatio: number;
  criticalRatio: number;
  warnQueue: number;
  criticalQueue: number;
  warnFreeHeadroomMb: number;
  criticalFreeHeadroomMb: number;
  cooldownMs: number;
  maxHistory: number;
}

export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  warnRatio: 0.75,
  criticalRatio: 0.9,
  warnQueue: 2,
  criticalQueue: 5,
  warnFreeHeadroomMb: 512,
  criticalFreeHeadroomMb: 256,
  cooldownMs: 30_000,
  maxHistory: 200,
};

export interface AlertMetrics {
  concurrencyRatio: number;
  budgetRatio: number;
  freeMemMb: number;
  minFreeMemMb: number;
  waiters: number;
  activeCount: number;
  maxConcurrency: number;
  usedMemMb: number;
  budgetMb: number;
}

export interface SchedulerAlert {
  id: string;
  at: string;
  level: AlertLevel;
  code: AlertCode;
  message: string;
  dedupeKey: string;
  metrics: AlertMetrics;
}

export interface AlertSummary {
  total: number;
  warning: number;
  critical: number;
  byCode: Record<string, number>;
  lastAt: string | null;
  lastLevel: AlertLevel | null;
}

export interface PressureAssessment {
  level: PressureLevel;
  score: number;
  reasons: string[];
}

export function clampRatio(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(1, value);
}

export function assessPressure(
  metrics: AlertMetrics,
  thresholds: AlertThresholds = DEFAULT_ALERT_THRESHOLDS
): PressureAssessment {
  const reasons: string[] = [];
  let score = Math.max(metrics.concurrencyRatio, metrics.budgetRatio);
  if (metrics.concurrencyRatio >= thresholds.warnRatio) {
    reasons.push(`concurrency ${metrics.activeCount}/${metrics.maxConcurrency} (${(metrics.concurrencyRatio * 100).toFixed(0)}%)`);
  }
  if (metrics.budgetRatio >= thresholds.warnRatio) {
    reasons.push(`memory budget ${metrics.usedMemMb}/${metrics.budgetMb}MB (${(metrics.budgetRatio * 100).toFixed(0)}%)`);
  }
  if (metrics.minFreeMemMb > 0) {
    const headroom = metrics.freeMemMb - metrics.minFreeMemMb;
    if (headroom <= thresholds.warnFreeHeadroomMb) {
      reasons.push(`free memory headroom ${headroom}MB (reserve ${metrics.minFreeMemMb}MB)`);
      score = Math.max(score, thresholds.criticalRatio);
    }
  }
  if (metrics.waiters >= thresholds.warnQueue) {
    reasons.push(`queue backlog ${metrics.waiters}`);
  }

  const critical =
    metrics.concurrencyRatio >= thresholds.criticalRatio ||
    metrics.budgetRatio >= thresholds.criticalRatio ||
    metrics.waiters >= thresholds.criticalQueue ||
    (metrics.minFreeMemMb > 0 && metrics.freeMemMb - metrics.minFreeMemMb <= thresholds.criticalFreeHeadroomMb);
  const warning =
    metrics.concurrencyRatio >= thresholds.warnRatio ||
    metrics.budgetRatio >= thresholds.warnRatio ||
    metrics.waiters >= thresholds.warnQueue ||
    (metrics.minFreeMemMb > 0 && metrics.freeMemMb - metrics.minFreeMemMb <= thresholds.warnFreeHeadroomMb);

  return {
    level: critical ? 'critical' : warning ? 'warning' : 'normal',
    score: Math.min(1, Math.max(0, score)),
    reasons,
  };
}

export interface AlertManagerOptions {
  thresholds?: Partial<AlertThresholds>;
  sink?: (alert: SchedulerAlert) => void;
  clock?: () => number;
  makeId?: () => string;
}

export class AlertManager {
  readonly thresholds: AlertThresholds;
  private readonly history: SchedulerAlert[] = [];
  private readonly lastByKey = new Map<string, { at: number; level: AlertLevel }>();
  private readonly sink?: (alert: SchedulerAlert) => void;
  private readonly clock: () => number;
  private readonly makeId: () => string;

  constructor(options: AlertManagerOptions = {}) {
    this.thresholds = { ...DEFAULT_ALERT_THRESHOLDS, ...options.thresholds };
    this.sink = options.sink;
    this.clock = options.clock || Date.now;
    this.makeId = options.makeId || (() => ulid('alert'));
  }

  observe(metrics: AlertMetrics): SchedulerAlert[] {
    const emitted: SchedulerAlert[] = [];
    const t = this.thresholds;
    const push = (code: AlertCode, level: AlertLevel, message: string, dedupeKey = code) => {
      const alert = this.emit(level, code, message, dedupeKey, metrics);
      if (alert) emitted.push(alert);
    };

    if (metrics.concurrencyRatio >= t.warnRatio) {
      push(
        'CONCURRENCY_HIGH',
        metrics.concurrencyRatio >= t.criticalRatio ? 'critical' : 'warning',
        `concurrency ${metrics.activeCount}/${metrics.maxConcurrency} (${(metrics.concurrencyRatio * 100).toFixed(0)}%)`
      );
    }
    if (metrics.budgetRatio >= t.warnRatio) {
      push(
        'MEMORY_BUDGET_HIGH',
        metrics.budgetRatio >= t.criticalRatio ? 'critical' : 'warning',
        `memory budget ${metrics.usedMemMb}/${metrics.budgetMb}MB (${(metrics.budgetRatio * 100).toFixed(0)}%)`
      );
    }
    if (metrics.minFreeMemMb > 0) {
      const headroom = metrics.freeMemMb - metrics.minFreeMemMb;
      if (headroom <= t.warnFreeHeadroomMb) {
        push(
          'FREE_MEMORY_LOW',
          headroom <= t.criticalFreeHeadroomMb ? 'critical' : 'warning',
          `free memory headroom ${headroom}MB (${metrics.freeMemMb}MB free, ${metrics.minFreeMemMb}MB reserved)`
        );
      }
    }
    if (metrics.waiters >= t.warnQueue) {
      push(
        'QUEUE_BACKLOG',
        metrics.waiters >= t.criticalQueue ? 'critical' : 'warning',
        `resource queue backlog ${metrics.waiters} waiter(s)`
      );
    }
    return emitted;
  }

  emit(
    level: AlertLevel,
    code: AlertCode,
    message: string,
    dedupeKey: string,
    metrics?: AlertMetrics
  ): SchedulerAlert | null {
    const now = this.clock();
    const previous = this.lastByKey.get(dedupeKey);
    if (previous && now - previous.at < this.thresholds.cooldownMs) {
      const escalated = level === 'critical' && previous.level === 'warning';
      if (!escalated) return null;
    }
    const alert: SchedulerAlert = {
      id: this.makeId(),
      at: new Date(now).toISOString(),
      level,
      code,
      message,
      dedupeKey,
      metrics: metrics || {
        concurrencyRatio: 0,
        budgetRatio: 0,
        freeMemMb: 0,
        minFreeMemMb: 0,
        waiters: 0,
        activeCount: 0,
        maxConcurrency: 0,
        usedMemMb: 0,
        budgetMb: 0,
      },
    };
    this.lastByKey.set(dedupeKey, { at: now, level });
    this.history.push(alert);
    if (this.history.length > this.thresholds.maxHistory) {
      this.history.splice(0, this.history.length - this.thresholds.maxHistory);
    }
    if (this.sink) this.sink(alert);
    return alert;
  }

  list(limit?: number): SchedulerAlert[] {
    const items = [...this.history].reverse();
    return limit !== undefined ? items.slice(0, Math.max(0, limit)) : items;
  }

  summary(): AlertSummary {
    const byCode: Record<string, number> = {};
    let warning = 0;
    let critical = 0;
    for (const a of this.history) {
      byCode[a.code] = (byCode[a.code] || 0) + 1;
      if (a.level === 'critical') critical++;
      else warning++;
    }
    const last = this.history[this.history.length - 1];
    return {
      total: this.history.length,
      warning,
      critical,
      byCode,
      lastAt: last?.at || null,
      lastLevel: last?.level || null,
    };
  }

  clear(): void {
    this.history.length = 0;
    this.lastByKey.clear();
  }
}

export function loadAlertsFromJsonl(content: string): SchedulerAlert[] {
  const out: SchedulerAlert[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as SchedulerAlert;
      if (parsed && parsed.level && parsed.code && parsed.at) out.push(parsed);
    } catch {
      // skip corrupted lines
    }
  }
  return out;
}
