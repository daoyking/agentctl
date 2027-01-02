import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';
import { nowIso, ulid } from './ids.js';
import type { ModelPolicy } from './models.js';
import type { SideEffects } from './types.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
export type ApprovalRisk = 'low' | 'medium' | 'high';
export type ApprovalSource = 'cli' | 'ui' | 'mcp';

export interface PendingRequestSnapshot {
  prompt: string;
  mode?: 'auto' | 'model' | 'agent';
  policy?: ModelPolicy;
  sideEffects?: SideEffects;
  modelId?: string;
  agentId?: string;
  sessionId?: string;
  cwd?: string;
  maxBudgetMb?: number;
  timeoutMs?: number;
  capabilities?: string[];
}

export interface ApprovalRecord {
  id: string;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  consumedAt: string | null;
  status: ApprovalStatus;
  source: ApprovalSource;
  risk: ApprovalRisk;
  reason: string;
  sideEffects: SideEffects;
  promptPreview: string;
  promptDigest: string;
  executionMode: 'model-inference' | 'agent-dispatch';
  modelId: string | null;
  agentId: string | null;
  policy: ModelPolicy;
  request: PendingRequestSnapshot;
  decidedBy: string | null;
  decisionNote: string | null;
}

export interface CreateApprovalInput {
  source: ApprovalSource;
  request: PendingRequestSnapshot;
  executionMode: 'model-inference' | 'agent-dispatch';
  modelId: string | null;
  agentId: string | null;
  policy: ModelPolicy;
  reason?: string;
  ttlMs?: number;
}

const MAX_RECORDS = 500;
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;

export function digestPrompt(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16);
}

export function riskForSideEffects(sideEffects: SideEffects): ApprovalRisk {
  switch (sideEffects) {
    case 'none':
    case 'read_only':
      return 'low';
    case 'writes_files':
      return 'medium';
    case 'external':
      return 'high';
  }
}

export function approvalPath(dataDir = DATA_DIR): string {
  return join(dataDir, 'approvals.jsonl');
}

export function readApprovals(dataDir = DATA_DIR): ApprovalRecord[] {
  const path = approvalPath(dataDir);
  if (!existsSync(path)) return [];
  const out: ApprovalRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line) as ApprovalRecord;
      if (parsed && typeof parsed.id === 'string' && typeof parsed.status === 'string') out.push(parsed);
    } catch {
      // skip corrupted line
    }
  }
  return out;
}

export class ApprovalStore {
  constructor(
    private readonly dataDir = DATA_DIR,
    private readonly defaultTtlMs = DEFAULT_APPROVAL_TTL_MS
  ) {}

  private save(records: ApprovalRecord[]): void {
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(
      approvalPath(this.dataDir),
      records.slice(-MAX_RECORDS).map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
  }

  /** Mark pending requests past their deadline as expired. Returns count changed. */
  expireStale(now = new Date()): number {
    const records = readApprovals(this.dataDir);
    const iso = now.toISOString();
    let changed = 0;
    for (const r of records) {
      if (r.status === 'pending' && r.expiresAt <= iso) {
        r.status = 'expired';
        r.decidedAt = iso;
        r.decisionNote = 'expired';
        changed++;
      }
    }
    if (changed) this.save(records);
    return changed;
  }

  create(input: CreateApprovalInput): ApprovalRecord {
    const now = new Date();
    const sideEffects = input.request.sideEffects ?? 'none';
    const prompt = input.request.prompt;
    const ttl = Math.max(1000, input.ttlMs ?? this.defaultTtlMs);
    const record: ApprovalRecord = {
      id: ulid('apr'),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttl).toISOString(),
      decidedAt: null,
      consumedAt: null,
      status: 'pending',
      source: input.source,
      risk: riskForSideEffects(sideEffects),
      reason:
        input.reason ||
        `sideEffects=${sideEffects} requires human approval before execution`,
      sideEffects,
      promptPreview: prompt.slice(0, 120),
      promptDigest: digestPrompt(prompt),
      executionMode: input.executionMode,
      modelId: input.modelId,
      agentId: input.agentId,
      policy: input.policy,
      request: { ...input.request },
      decidedBy: null,
      decisionNote: null,
    };
    this.save([...readApprovals(this.dataDir), record]);
    return record;
  }

  get(id: string): ApprovalRecord | null {
    return readApprovals(this.dataDir).find((r) => r.id === id) ?? null;
  }

  list(status?: ApprovalStatus): ApprovalRecord[] {
    const records = readApprovals(this.dataDir).reverse();
    return status ? records.filter((r) => r.status === status) : records;
  }

  decide(
    id: string,
    decision: 'approved' | 'rejected',
    opts: { decidedBy?: string; note?: string } = {}
  ): ApprovalRecord {
    this.expireStale();
    const records = readApprovals(this.dataDir);
    const target = records.find((r) => r.id === id);
    if (!target) throw new Error(`approval not found: ${id}`);
    if (target.status !== 'pending') {
      throw new Error(`approval ${id} is ${target.status}, cannot decide`);
    }
    target.status = decision;
    target.decidedAt = new Date().toISOString();
    target.decidedBy = opts.decidedBy ?? 'local-operator';
    target.decisionNote = opts.note ?? null;
    this.save(records);
    return target;
  }

  /** Atomically consume an approved request so it cannot be replayed. */
  consume(id: string, prompt: string): ApprovalRecord {
    this.expireStale();
    const records = readApprovals(this.dataDir);
    const target = records.find((r) => r.id === id);
    if (!target) throw new Error(`approval not found: ${id}`);
    if (target.status !== 'approved') {
      throw new Error(`approval ${id} is ${target.status}, not approved`);
    }
    if (digestPrompt(prompt) !== target.promptDigest) {
      throw new Error('approval prompt mismatch');
    }
    target.status = 'consumed';
    target.consumedAt = new Date().toISOString();
    this.save(records);
    return target;
  }
}
