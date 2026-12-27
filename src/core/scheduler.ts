import { freemem, totalmem } from 'node:os';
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

export interface SchedulerStats {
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
}

export interface SchedulerOptions {
  budgetMb?: number;
  maxConcurrency?: number;
  minFreeMemMb?: number;
  waitTimeoutMs?: number;
  freeMemMb?: () => number;
}

interface Waiter {
  runId: string;
  agent: AgentRecord;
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
  private peakActiveCount = 0;
  private peakUsedMemMb = 0;

  constructor(opts: SchedulerOptions = {}) {
    const physicalMb = Math.round(totalmem() / MB);
    this.budgetMb = opts.budgetMb ?? Math.round(physicalMb * DEFAULT_MEM_BUDGET_RATIO);
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.minFreeMemMb = Math.max(0, opts.minFreeMemMb ?? 0);
    this.waitTimeoutMs = Math.max(1, opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    this.readFreeMemMb = opts.freeMemMb ?? (() => Math.round(freemem() / MB));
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

  stats(): SchedulerStats {
    const free = this.freeMemMb();
    return {
      budgetMb: this.budgetMb,
      physicalMemMb: Math.round(totalmem() / MB),
      freeMemMb: free,
      usedMemMb: this.usedMemMb(),
      availableBudgetMb: Math.max(0, this.budgetMb - this.usedMemMb()),
      maxConcurrency: this.maxConcurrency,
      minFreeMemMb: this.minFreeMemMb,
      waitTimeoutMs: this.waitTimeoutMs,
      activeCount: this.active.size,
      waiters: this.waiters.length,
      peakActiveCount: this.peakActiveCount,
      peakUsedMemMb: this.peakUsedMemMb,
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

  acquire(agent: AgentRecord, runId: string): ActiveSlot | null {
    if (this.active.has(runId) || this.waiters.some((w) => w.runId === runId)) return null;
    const check = this.canStart(agent);
    if (!check.ok) return null;
    const slot: ActiveSlot = {
      runId,
      agentId: agent.id,
      memMb: agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB,
      startedAt: Date.now(),
      controller: new AbortController(),
    };
    this.active.set(runId, slot);
    this.peakActiveCount = Math.max(this.peakActiveCount, this.active.size);
    this.peakUsedMemMb = Math.max(this.peakUsedMemMb, this.usedMemMb());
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
        reject(new Error(`timed out waiting for resource slot: ${check.reason || 'unknown'}`));
      }, this.waitTimeoutMs);

      const waiter: Waiter = {
        runId,
        agent,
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
      this.drain();
    });
  }

  private drain(): void {
    const pending = [...this.waiters];
    this.waiters.length = 0;
    for (const waiter of pending) {
      const slot = this.acquire(waiter.agent, waiter.runId);
      if (!slot) {
        this.waiters.push(waiter);
        continue;
      }
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(slot);
    }
  }

  release(runId: string): void {
    this.active.delete(runId);
    this.drain();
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
