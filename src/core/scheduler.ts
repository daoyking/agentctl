import { freemem, totalmem } from 'node:os';
import {
  AlertManager,
  assessPressure,
  type AlertCode,
  type AlertMetrics,
  type AlertSummary,
  type AlertThresholds,
  type PressureLevel,
} from './alerts.js';
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MEM_BUDGET_RATIO,
  DEFAULT_UNKNOWN_MEM_MB,
} from './config.js';
import type { AgentRecord } from './types.js';

const MB = 1024 * 1024;
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000;

export interface ActiveSlot {
  runId: string;
  agentId: string;
  memMb: number;
  startedAt: number;
  controller: AbortController;
}

export interface SchedulerStats extends AlertMetrics {
  budgetMb: number;
  physicalMemMb: number;
  freeMemMb: number;
  usedMemMb: number;
  availableBudgetMb: number;
  maxConcurrency: number;
  minFreeMemMb: number;
  waitTimeoutMs: number;
  activeCount: number;
  waiters: number;
  peakActiveCount: number;
  peakUsedMemMb: number;
  peakWaiters: number;
  concurrencyRatio: number;
  budgetRatio: number;
  freeMemRatio: number;
  pressure: PressureLevel;
  pressureScore: number;
  pressureReasons: string[];
  rejections: number;
  timeouts: number;
  totalAcquired: number;
  totalWaitMs: number;
  avgWaitMs: number;
  alerts: AlertSummary;
}

export interface SchedulerOptions {
  budgetMb?: number;
  maxConcurrency?: number;
  minFreeMemMb?: number;
  waitTimeoutMs?: number;
  freeMemMb?: () => number;
  alerts?: AlertManager;
  alertThresholds?: Partial<AlertThresholds>;
}

interface Waiter {
  runId: string;
  agent: AgentRecord;
  createdAt: number;
  resolve: (slot: ActiveSlot) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class Scheduler {
  readonly budgetMb: number;
  readonly maxConcurrency: number;
  readonly minFreeMemMb: number;
  readonly waitTimeoutMs: number;
  private readonly active = new Map<string, ActiveSlot>();
  private readonly waiters: Waiter[] = [];
  private readonly readFreeMemMb: () => number;
  readonly alerts: AlertManager;
  private peakActiveCount = 0;
  private peakUsedMemMb = 0;
  private peakWaiters = 0;
  private rejections = 0;
  private timeouts = 0;
  private totalAcquired = 0;
  private totalWaitMs = 0;
  private waitedCount = 0;

  constructor(opts: SchedulerOptions = {}) {
    const physicalMb = Math.round(totalmem() / MB);
    this.budgetMb = opts.budgetMb ?? Math.round(physicalMb * DEFAULT_MEM_BUDGET_RATIO);
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.minFreeMemMb = Math.max(0, opts.minFreeMemMb ?? 0);
    this.waitTimeoutMs = Math.max(1, opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    this.readFreeMemMb = opts.freeMemMb ?? (() => Math.round(freemem() / MB));
    this.alerts = opts.alerts || new AlertManager({ thresholds: opts.alertThresholds });
  }

  get activeSlots(): ActiveSlot[] {
    return [...this.active.values()];
  }

  usedMemMb(): number {
    return this.activeSlots.reduce((sum, slot) => sum + slot.memMb, 0);
  }

  freeMemMb(): number {
    return Math.round(this.readFreeMemMb());
  }

  metrics(): AlertMetrics {
    const used = this.usedMemMb();
    return {
      concurrencyRatio: this.active.size / Math.max(1, this.maxConcurrency),
      budgetRatio: used / Math.max(1, this.budgetMb),
      freeMemMb: this.freeMemMb(),
      minFreeMemMb: this.minFreeMemMb,
      waiters: this.waiters.length,
      activeCount: this.active.size,
      maxConcurrency: this.maxConcurrency,
      usedMemMb: used,
      budgetMb: this.budgetMb,
    };
  }

  private observe(): void {
    this.alerts.observe(this.metrics());
  }

  stats(): SchedulerStats {
    const metrics = this.metrics();
    const pressure = assessPressure(metrics, this.alerts.thresholds);
    return {
      ...metrics,
      budgetMb: this.budgetMb,
      physicalMemMb: Math.round(totalmem() / MB),
      freeMemMb: metrics.freeMemMb,
      usedMemMb: metrics.usedMemMb,
      availableBudgetMb: Math.max(0, this.budgetMb - metrics.usedMemMb),
      maxConcurrency: this.maxConcurrency,
      minFreeMemMb: this.minFreeMemMb,
      waitTimeoutMs: this.waitTimeoutMs,
      activeCount: this.active.size,
      waiters: this.waiters.length,
      peakActiveCount: this.peakActiveCount,
      peakUsedMemMb: this.peakUsedMemMb,
      peakWaiters: this.peakWaiters,
      concurrencyRatio: Number(metrics.concurrencyRatio.toFixed(4)),
      budgetRatio: Number(metrics.budgetRatio.toFixed(4)),
      freeMemRatio: Number((metrics.freeMemMb / Math.max(1, Math.round(totalmem() / MB))).toFixed(4)),
      pressure: pressure.level,
      pressureScore: Number(pressure.score.toFixed(4)),
      pressureReasons: pressure.reasons,
      rejections: this.rejections,
      timeouts: this.timeouts,
      totalAcquired: this.totalAcquired,
      totalWaitMs: this.totalWaitMs,
      avgWaitMs: this.waitedCount ? Math.round(this.totalWaitMs / this.waitedCount) : 0,
      alerts: this.alerts.summary(),
    };
  }

  agentActiveCount(agentId: string): number {
    return this.activeSlots.filter((s) => s.agentId === agentId).length;
  }

  /** Router load penalty: combines this agent's budget share and its concurrency-slot share. */
  readonly loadRatio = (agentId: string): number => {
    const agentSlots = this.activeSlots.filter((s) => s.agentId === agentId);
    if (agentSlots.length === 0) return 0;
    const memLoad = agentSlots.reduce((sum, s) => sum + s.memMb, 0) / Math.max(1, this.budgetMb);
    const slotLoad = agentSlots.length / Math.max(1, this.maxConcurrency);
    return Math.min(1, Math.max(memLoad, slotLoad));
  };

  private alertEvent(level: 'warning' | 'critical', code: AlertCode, message: string, dedupeKey: string): void {
    this.alerts.emit(level, code, message, dedupeKey, this.metrics());
  }

  private reasonCategory(reason: string): string {
    if (reason.includes('global concurrency')) return 'global';
    if (reason.includes('agent ')) return 'agent';
    if (reason.includes('insufficient free memory')) return 'free';
    return 'memory';
  }

  private recordRejection(reason: string): void {
    this.rejections++;
    this.alertEvent('warning', 'SLOT_REJECTED', reason, `SLOT_REJECTED:${this.reasonCategory(reason)}`);
  }

  canStart(agent: AgentRecord): { ok: boolean; reason?: string } {
    if (this.active.size >= this.maxConcurrency) {
      return { ok: false, reason: `global concurrency limit (${this.maxConcurrency}) reached` };
    }
    const perAgent = Math.max(1, agent.maxConcurrency);
    if (this.agentActiveCount(agent.id) >= perAgent) {
      return { ok: false, reason: `agent ${agent.id} concurrency limit (${perAgent}) reached` };
    }
    const mem = agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB;
    if (mem > this.budgetMb) {
      return { ok: false, reason: `memory ${mem}MB > budget ${this.budgetMb}MB` };
    }
    const used = this.usedMemMb();
    if (used + mem > this.budgetMb) {
      return { ok: false, reason: `memory budget exceeded (${used}+${mem} > ${this.budgetMb}MB)` };
    }
    // macOS freemem() reports only truly free pages and is often deceptively low;
    // only enforce the physical-memory floor when explicitly configured.
    const free = this.freeMemMb();
    if (this.minFreeMemMb > 0 && free - mem < this.minFreeMemMb) {
      return {
        ok: false,
        reason: `insufficient free memory (${free}MB free - ${mem}MB < ${this.minFreeMemMb}MB reserved)`,
      };
    }
    return { ok: true };
  }

  acquire(agent: AgentRecord, runId: string, opts: { silent?: boolean } = {}): ActiveSlot | null {
    if (this.active.has(runId) || this.waiters.some((w) => w.runId === runId)) return null;
    const check = this.canStart(agent);
    if (!check.ok) {
      if (!opts.silent) this.recordRejection(check.reason!);
      return null;
    }
    const slot: ActiveSlot = {
      runId,
      agentId: agent.id,
      memMb: agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB,
      startedAt: Date.now(),
      controller: new AbortController(),
    };
    this.active.set(runId, slot);
    this.totalAcquired++;
    this.peakActiveCount = Math.max(this.peakActiveCount, this.active.size);
    this.peakUsedMemMb = Math.max(this.peakUsedMemMb, this.usedMemMb());
    this.observe();
    return slot;
  }

  /**
   * FIFO queue with event-driven wakeups on release. Waiters whose individual
   * constraint cannot be satisfied are skipped so a large task never starves
   * smaller ones behind it.
   */
  async waitForSlot(agent: AgentRecord, runId: string, signal?: AbortSignal): Promise<ActiveSlot> {
    if (signal?.aborted) throw new Error('cancelled while waiting for resource slot');
    const immediate = this.acquire(agent, runId);
    if (immediate) return immediate;

    return new Promise<ActiveSlot>((resolve, reject) => {
      const removeWaiter = () => {
        const idx = this.waiters.findIndex((w) => w.runId === runId);
        if (idx >= 0) {
          const [waiter] = this.waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        }
      };

      const timer = setTimeout(() => {
        removeWaiter();
        const check = this.canStart(agent);
        const reason = check.reason || 'unknown';
        this.timeouts++;
        this.alertEvent('critical', 'SLOT_TIMEOUT', `slot wait timed out: ${reason}`, `SLOT_TIMEOUT:${this.reasonCategory(reason)}`);
        reject(new Error(`timed out waiting for resource slot: ${reason}`));
      }, this.waitTimeoutMs);

      const waiter: Waiter = {
        runId,
        agent,
        createdAt: Date.now(),
        resolve,
        reject,
        timer,
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          removeWaiter();
          reject(new Error('cancelled while waiting for resource slot'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      this.peakWaiters = Math.max(this.peakWaiters, this.waiters.length);
      this.observe();
      this.drain();
    });
  }

  private drain(): void {
    const pending = [...this.waiters];
    this.waiters.length = 0;
    for (const waiter of pending) {
      const slot = this.acquire(waiter.agent, waiter.runId, { silent: true });
      if (!slot) {
        this.waiters.push(waiter);
        continue;
      }
      this.totalWaitMs += Math.max(0, Date.now() - waiter.createdAt);
      this.waitedCount++;
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(slot);
    }
    this.observe();
  }

  release(runId: string): void {
    this.active.delete(runId);
    this.drain();
    this.observe();
  }

  cancel(runId: string): boolean {
    const slot = this.active.get(runId);
    if (slot) {
      slot.controller.abort();
      return true;
    }
    const idx = this.waiters.findIndex((w) => w.runId === runId);
    if (idx >= 0) {
      const [waiter] = this.waiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new Error('cancelled while waiting for resource slot'));
      return true;
    }
    return false;
  }
}
