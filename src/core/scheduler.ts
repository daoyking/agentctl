import { totalmem } from 'node:os';
import { DEFAULT_MAX_CONCURRENCY, DEFAULT_MEM_BUDGET_RATIO, DEFAULT_UNKNOWN_MEM_MB } from './config.js';
import type { AgentRecord } from './types.js';

export interface ActiveSlot {
  runId: string;
  agentId: string;
  memMb: number;
  startedAt: number;
  controller: AbortController;
}

export class Scheduler {
  readonly budgetMb: number;
  readonly maxConcurrency: number;
  private readonly active = new Map<string, ActiveSlot>();

  constructor(opts: { budgetMb?: number; maxConcurrency?: number } = {}) {
    const physicalMb = Math.round(totalmem() / (1024 * 1024));
    this.budgetMb = opts.budgetMb ?? Math.round(physicalMb * DEFAULT_MEM_BUDGET_RATIO);
    this.maxConcurrency = opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  }

  get activeSlots(): ActiveSlot[] {
    return [...this.active.values()];
  }

  usedMemMb(): number {
    return this.activeSlots.reduce((sum, slot) => sum + slot.memMb, 0);
  }

  agentActiveCount(agentId: string): number {
    return this.activeSlots.filter((s) => s.agentId === agentId).length;
  }

  readonly loadRatio = (agentId: string): number => {
    const agent = this.activeSlots.filter((s) => s.agentId === agentId);
    if (agent.length === 0) return 0;
    return Math.min(1, agent.reduce((sum, s) => sum + s.memMb, 0) / this.budgetMb);
  };

  canStart(agent: AgentRecord): { ok: boolean; reason?: string } {
    if (this.active.size >= this.maxConcurrency) {
      return { ok: false, reason: `global concurrency limit (${this.maxConcurrency}) reached` };
    }
    if (this.agentActiveCount(agent.id) >= Math.max(1, agent.maxConcurrency)) {
      return { ok: false, reason: `agent ${agent.id} concurrency limit (${agent.maxConcurrency}) reached` };
    }
    const mem = agent.memEstimateMb || DEFAULT_UNKNOWN_MEM_MB;
    if (this.usedMemMb() + mem > this.budgetMb) {
      return { ok: false, reason: `memory budget exceeded (${this.usedMemMb()}+${mem} > ${this.budgetMb}MB)` };
    }
    return { ok: true };
  }

  acquire(agent: AgentRecord, runId: string): ActiveSlot | null {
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
    return slot;
  }

  async waitForSlot(agent: AgentRecord, runId: string, signal?: AbortSignal, pollMs = 250): Promise<ActiveSlot> {
    const start = Date.now();
    while (true) {
      if (signal?.aborted) throw new Error('cancelled while waiting for resource slot');
      const slot = this.acquire(agent, runId);
      if (slot) return slot;
      if (Date.now() - start > 60_000) {
        const check = this.canStart(agent);
        throw new Error(`timed out waiting for resource slot: ${check.reason || 'unknown'}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  release(runId: string): void {
    this.active.delete(runId);
  }

  cancel(runId: string): boolean {
    const slot = this.active.get(runId);
    if (!slot) return false;
    slot.controller.abort();
    return true;
  }
}
