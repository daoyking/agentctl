import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DB_PATH } from './config.js';
import { nowIso, ulid } from './ids.js';
import type {
  AgentRecord,
  Health,
  NewAgent,
  RouteDecision,
  RunRecord,
  Source,
  TaskRecord,
  TaskSpec,
  TaskState,
} from './types.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id              TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  adapter         TEXT NOT NULL CHECK (adapter IN ('stdio','http','mcp')),
  source          TEXT NOT NULL,
  source_ref      TEXT,
  endpoint        TEXT NOT NULL,
  args_json       TEXT NOT NULL DEFAULT '[]',
  env_allowlist   TEXT NOT NULL DEFAULT '[]',
  capabilities    TEXT NOT NULL DEFAULT '[]',
  health          TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (health IN ('online','offline','degraded','disabled','unknown')),
  last_seen_at    TEXT,
  mem_estimate_mb INTEGER NOT NULL DEFAULT 0,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  cold_start_ms   INTEGER NOT NULL DEFAULT 0,
  cost_tier       TEXT NOT NULL DEFAULT 'local'
                  CHECK (cost_tier IN ('local','free','paid','unknown')),
  priority        INTEGER NOT NULL DEFAULT 100,
  enabled         INTEGER NOT NULL DEFAULT 1,
  notes           TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_probes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  checked_at  TEXT NOT NULL,
  latency_ms  INTEGER,
  status      TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_probes_agent_time ON agent_probes(agent_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id             TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  spec_json      TEXT NOT NULL,
  state          TEXT NOT NULL,
  selected_agent TEXT,
  decision_json  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL,
  attempt       INTEGER NOT NULL DEFAULT 1,
  started_at    TEXT NOT NULL,
  ended_at      TEXT,
  exit_code     INTEGER,
  duration_ms   INTEGER,
  mem_peak_mb   INTEGER,
  log_path      TEXT,
  artifacts_dir TEXT,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, attempt);

CREATE TABLE IF NOT EXISTS lsh_snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  imported_at  TEXT NOT NULL,
  source_path  TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
`;

interface AgentRow {
  id: string;
  display_name: string;
  adapter: AgentRecord['adapter'];
  source: Source;
  source_ref: string | null;
  endpoint: string;
  args_json: string;
  env_allowlist: string;
  capabilities: string;
  health: Health;
  last_seen_at: string | null;
  mem_estimate_mb: number;
  max_concurrency: number;
  cold_start_ms: number;
  cost_tier: AgentRecord['costTier'];
  priority: number;
  enabled: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapAgent(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    adapter: row.adapter,
    source: row.source,
    sourceRef: row.source_ref,
    endpoint: row.endpoint,
    argsJson: row.args_json,
    envAllowlist: parseJson<string[]>(row.env_allowlist, []),
    capabilities: parseJson<string[]>(row.capabilities, []),
    health: row.health,
    lastSeenAt: row.last_seen_at,
    memEstimateMb: row.mem_estimate_mb,
    maxConcurrency: row.max_concurrency,
    coldStartMs: row.cold_start_ms,
    costTier: row.cost_tier,
    priority: row.priority,
    enabled: row.enabled === 1,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface AgentFilter {
  adapter?: AgentRecord['adapter'];
  health?: Health;
  capability?: string;
  enabled?: boolean;
  source?: Source;
}

export class Registry {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(dbPath = DB_PATH) {
    this.path = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  get(id: string): AgentRecord | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined;
    return row ? mapAgent(row) : null;
  }

  findByEndpoint(endpoint: string, adapter?: AgentRecord['adapter']): AgentRecord | null {
    const row = (
      adapter
        ? this.db.prepare('SELECT * FROM agents WHERE endpoint = ? AND adapter = ?').get(endpoint, adapter)
        : this.db.prepare('SELECT * FROM agents WHERE endpoint = ?').get(endpoint)
    ) as AgentRow | undefined;
    return row ? mapAgent(row) : null;
  }

  list(filter: AgentFilter = {}): AgentRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.adapter) {
      clauses.push('adapter = ?');
      params.push(filter.adapter);
    }
    if (filter.health) {
      clauses.push('health = ?');
      params.push(filter.health);
    }
    if (filter.enabled !== undefined) {
      clauses.push('enabled = ?');
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter.source) {
      clauses.push('source = ?');
      params.push(filter.source);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM agents ${where} ORDER BY priority ASC, id ASC`)
      .all(...params) as unknown as AgentRow[];
    let result = rows.map(mapAgent);
    if (filter.capability) {
      result = result.filter((a) => a.capabilities.includes(filter.capability!));
    }
    return result;
  }

  upsert(candidate: NewAgent): { action: 'added' | 'changed' | 'unchanged'; agent: AgentRecord } {
    const existing =
      (candidate.source === 'config' ? this.findBySourceRef(candidate.sourceRef || '') : null) ||
      this.get(candidate.id) ||
      (candidate.source === 'config' ? null : this.findByEndpoint(candidate.endpoint, candidate.adapter));

    const now = nowIso();
    const next = {
      id: candidate.id,
      displayName: candidate.displayName || candidate.id,
      adapter: candidate.adapter,
      source: candidate.source,
      sourceRef: candidate.sourceRef ?? null,
      endpoint: candidate.endpoint,
      args: candidate.args ?? [],
      envAllowlist: candidate.envAllowlist ?? [],
      capabilities: candidate.capabilities ?? [],
      health: candidate.health ?? 'unknown',
      memEstimateMb: candidate.memEstimateMb ?? 0,
      maxConcurrency: candidate.maxConcurrency ?? 1,
      coldStartMs: candidate.coldStartMs ?? 0,
      costTier: candidate.costTier ?? 'unknown',
      priority: candidate.priority ?? 100,
      enabled: candidate.enabled ?? true,
      notes: candidate.notes ?? null,
    };

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO agents (
            id, display_name, adapter, source, source_ref, endpoint, args_json, env_allowlist,
            capabilities, health, last_seen_at, mem_estimate_mb, max_concurrency, cold_start_ms,
            cost_tier, priority, enabled, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          next.id,
          next.displayName,
          next.adapter,
          next.source,
          next.sourceRef ?? null,
          next.endpoint,
          JSON.stringify(next.args),
          JSON.stringify(next.envAllowlist),
          JSON.stringify(next.capabilities),
          next.health,
          now,
          next.memEstimateMb,
          next.maxConcurrency,
          next.coldStartMs,
          next.costTier,
          next.priority,
          next.enabled ? 1 : 0,
          next.notes,
          now,
          now
        );
      return { action: 'added', agent: this.get(next.id)! };
    }

    if (existing.source === 'manual' && candidate.source !== 'manual') {
      this.setHealth(existing.id, next.health!, now);
      return { action: 'unchanged', agent: this.get(existing.id)! };
    }

    const fields = {
      displayName: next.displayName,
      adapter: next.adapter,
      sourceRef: next.sourceRef,
      endpoint: next.endpoint,
      argsJson: JSON.stringify(next.args),
      capabilities: next.capabilities,
      memEstimateMb: next.memEstimateMb,
      maxConcurrency: next.maxConcurrency,
      coldStartMs: next.coldStartMs,
      costTier: next.costTier,
      priority: next.priority,
    };
    const changed: string[] = [];
    for (const [key, value] of Object.entries(fields)) {
      const current = (existing as unknown as Record<string, unknown>)[key];
      if (JSON.stringify(current) !== JSON.stringify(value)) changed.push(key);
    }
    if (existing.health !== next.health && existing.health !== 'disabled') changed.push('health');
    if (existing.enabled !== next.enabled) changed.push('enabled');

    if (changed.length === 0) {
      this.setHealth(existing.id, existing.health, now);
      return { action: 'unchanged', agent: this.get(existing.id)! };
    }

    this.db
      .prepare(
        `UPDATE agents SET
          display_name = ?, adapter = ?, source_ref = ?, endpoint = ?, args_json = ?,
          capabilities = ?, health = ?, last_seen_at = ?, mem_estimate_mb = ?,
          max_concurrency = ?, cold_start_ms = ?, cost_tier = ?, priority = ?,
          enabled = ?, updated_at = ?
        WHERE id = ?`
      )
      .run(
        fields.displayName,
        fields.adapter,
        fields.sourceRef ?? null,
        fields.endpoint,
        fields.argsJson,
        JSON.stringify(fields.capabilities),
        existing.health === 'disabled' ? 'disabled' : next.health,
        now,
        fields.memEstimateMb,
        fields.maxConcurrency,
        fields.coldStartMs,
        fields.costTier,
        fields.priority,
        (existing.health === 'disabled' ? false : next.enabled!) ? 1 : 0,
        now,
        existing.id
      );
    return { action: 'changed', agent: this.get(existing.id)! };
  }

  private findBySourceRef(sourceRef: string): AgentRecord | null {
    if (!sourceRef) return null;
    const row = this.db.prepare('SELECT * FROM agents WHERE source_ref = ?').get(sourceRef) as
      | AgentRow
      | undefined;
    return row ? mapAgent(row) : null;
  }

  setHealth(id: string, health: Health, seenAt = nowIso()): void {
    this.db
      .prepare('UPDATE agents SET health = ?, last_seen_at = ?, updated_at = ? WHERE id = ?')
      .run(health, seenAt, nowIso(), id);
  }

  setEnabled(id: string, enabled: boolean): AgentRecord | null {
    const health = enabled ? 'unknown' : 'disabled';
    this.db
      .prepare('UPDATE agents SET enabled = ?, health = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, health, nowIso(), id);
    return this.get(id);
  }

  update(id: string, patch: Partial<Omit<AgentRecord, 'id' | 'createdAt' | 'updatedAt'>>): AgentRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    const merged: AgentRecord = { ...existing, ...patch };
    this.db
      .prepare(
        `UPDATE agents SET
          display_name = ?, endpoint = ?, args_json = ?, env_allowlist = ?, capabilities = ?,
          health = ?, mem_estimate_mb = ?, max_concurrency = ?, cold_start_ms = ?,
          cost_tier = ?, priority = ?, enabled = ?, notes = ?, updated_at = ?
        WHERE id = ?`
      )
      .run(
        merged.displayName,
        merged.endpoint,
        JSON.stringify(merged.argsJson),
        JSON.stringify(merged.envAllowlist),
        JSON.stringify(merged.capabilities),
        merged.health,
        merged.memEstimateMb,
        merged.maxConcurrency,
        merged.coldStartMs,
        merged.costTier,
        merged.priority,
        merged.enabled ? 1 : 0,
        merged.notes ?? null,
        nowIso(),
        id
      );
    return this.get(id);
  }

  remove(id: string): boolean {
    const result = this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return result.changes > 0;
  }

  recordProbe(agentId: string, status: Health, latencyMs: number, detail?: Record<string, unknown>): void {
    this.db
      .prepare(
        'INSERT INTO agent_probes (agent_id, checked_at, latency_ms, status, detail_json) VALUES (?, ?, ?, ?, ?)'
      )
      .run(agentId, nowIso(), latencyMs, status, detail ? JSON.stringify(detail) : null);
    this.setHealth(agentId, status);
  }

  markOfflineIfStale(seenIds: Set<string>, days = 30): string[] {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare("SELECT id FROM agents WHERE source != 'manual' AND health != 'disabled'")
      .all() as { id: string }[];
    const marked: string[] = [];
    for (const row of rows) {
      if (seenIds.has(row.id)) continue;
      const agent = this.get(row.id);
      if (agent && agent.lastSeenAt && agent.lastSeenAt < cutoff) {
        this.setHealth(row.id, 'offline');
        marked.push(row.id);
      }
    }
    return marked;
  }

  createTask(spec: TaskSpec, decision: RouteDecision | null, state: TaskState = 'draft'): TaskRecord {
    const id = spec.id || ulid('task');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, spec_json, state, selected_agent, decision_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        spec.title,
        JSON.stringify(spec),
        state,
        decision?.selectedAgentId ?? null,
        decision ? JSON.stringify(decision) : null,
        now,
        now
      );
    return this.getTask(id)!;
  }

  updateTask(id: string, state: TaskState, selectedAgent?: string | null, decision?: RouteDecision | null): void {
    const existing = this.getTask(id);
    if (!existing) return;
    this.db
      .prepare('UPDATE tasks SET state = ?, selected_agent = ?, decision_json = ?, updated_at = ? WHERE id = ?')
      .run(
        state,
        selectedAgent !== undefined ? selectedAgent : existing.selectedAgent,
        decision !== undefined ? JSON.stringify(decision) : JSON.stringify(existing.decision),
        nowIso(),
        id
      );
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | {
          id: string;
          title: string;
          spec_json: string;
          state: TaskState;
          selected_agent: string | null;
          decision_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(limit = 50): TaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit) as Array<{
      id: string;
      title: string;
      spec_json: string;
      state: TaskState;
      selected_agent: string | null;
      decision_json: string | null;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => this.mapTask(r));
  }

  private mapTask(row: {
    id: string;
    title: string;
    spec_json: string;
    state: TaskState;
    selected_agent: string | null;
    decision_json: string | null;
    created_at: string;
    updated_at: string;
  }): TaskRecord {
    return {
      id: row.id,
      title: row.title,
      spec: parseJson<TaskSpec>(row.spec_json, { version: 1, title: row.title, input: {}, sideEffects: 'none' }),
      state: row.state,
      selectedAgent: row.selected_agent,
      decision: parseJson<RouteDecision | null>(row.decision_json, null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createRun(taskId: string, agentId: string, attempt = 1): RunRecord {
    const id = ulid('run');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runs (id, task_id, agent_id, attempt, started_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, taskId, agentId, attempt, now);
    return this.getRun(id)!;
  }

  finishRun(
    id: string,
    patch: {
      exitCode: number;
      durationMs: number;
      memPeakMb?: number;
      logPath?: string;
      artifactsDir?: string;
      error?: string;
    }
  ): void {
    this.db
      .prepare(
        `UPDATE runs SET ended_at = ?, exit_code = ?, duration_ms = ?, mem_peak_mb = ?,
         log_path = ?, artifacts_dir = ?, error = ? WHERE id = ?`
      )
      .run(
        nowIso(),
        patch.exitCode,
        patch.durationMs,
        patch.memPeakMb ?? null,
        patch.logPath ?? null,
        patch.artifactsDir ?? null,
        patch.error ?? null,
        id
      );
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
      | {
          id: string;
          task_id: string;
          agent_id: string;
          attempt: number;
          started_at: string;
          ended_at: string | null;
          exit_code: number | null;
          duration_ms: number | null;
          mem_peak_mb: number | null;
          log_path: string | null;
          artifacts_dir: string | null;
          error: string | null;
        }
      | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRunsByTask(taskId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY attempt ASC')
      .all(taskId) as Array<{
      id: string;
      task_id: string;
      agent_id: string;
      attempt: number;
      started_at: string;
      ended_at: string | null;
      exit_code: number | null;
      duration_ms: number | null;
      mem_peak_mb: number | null;
      log_path: string | null;
      artifacts_dir: string | null;
      error: string | null;
    }>;
    return rows.map((r) => this.mapRun(r));
  }

  listRuns(limit = 50): RunRecord[] {
    const rows = this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit) as Array<{
      id: string;
      task_id: string;
      agent_id: string;
      attempt: number;
      started_at: string;
      ended_at: string | null;
      exit_code: number | null;
      duration_ms: number | null;
      mem_peak_mb: number | null;
      log_path: string | null;
      artifacts_dir: string | null;
      error: string | null;
    }>;
    return rows.map((r) => this.mapRun(r));
  }

  private mapRun(row: {
    id: string;
    task_id: string;
    agent_id: string;
    attempt: number;
    started_at: string;
    ended_at: string | null;
    exit_code: number | null;
    duration_ms: number | null;
    mem_peak_mb: number | null;
    log_path: string | null;
    artifacts_dir: string | null;
    error: string | null;
  }): RunRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      agentId: row.agent_id,
      attempt: row.attempt,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      exitCode: row.exit_code,
      durationMs: row.duration_ms,
      memPeakMb: row.mem_peak_mb,
      logPath: row.log_path,
      artifactsDir: row.artifacts_dir,
      error: row.error,
    };
  }

  importLshSnapshot(sourcePath: string, payload: unknown): void {
    this.db
      .prepare('INSERT INTO lsh_snapshots (imported_at, source_path, payload_json) VALUES (?, ?, ?)')
      .run(nowIso(), sourcePath, JSON.stringify(payload));
  }
}
