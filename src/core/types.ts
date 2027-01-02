export type AdapterKind = 'stdio' | 'http' | 'mcp';
export type Health = 'online' | 'offline' | 'degraded' | 'disabled' | 'unknown';
export type CostTier = 'local' | 'free' | 'paid' | 'unknown';
export type Source = 'path' | 'config' | 'port' | 'lsh' | 'manual';
export type SideEffects = 'none' | 'read_only' | 'writes_files' | 'external';
export type TaskState =
  | 'draft'
  | 'routed'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface AgentRecord {
  id: string;
  displayName: string;
  adapter: AdapterKind;
  source: Source;
  sourceRef: string | null;
  endpoint: string;
  argsJson: string;
  envAllowlist: string[];
  capabilities: string[];
  health: Health;
  lastSeenAt: string | null;
  memEstimateMb: number;
  maxConcurrency: number;
  coldStartMs: number;
  costTier: CostTier;
  priority: number;
  enabled: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewAgent {
  id: string;
  displayName?: string;
  adapter: AdapterKind;
  source: Source;
  sourceRef?: string | null;
  endpoint: string;
  args?: string[];
  envAllowlist?: string[];
  capabilities?: string[];
  health?: Health;
  memEstimateMb?: number;
  maxConcurrency?: number;
  coldStartMs?: number;
  costTier?: CostTier;
  priority?: number;
  enabled?: boolean;
  notes?: string | null;
}

export interface TaskSpec {
  version: number;
  id?: string;
  title: string;
  description?: string;
  input: {
    prompt?: string;
    file?: string;
    files?: string[];
  };
  constraints?: {
    cwd?: string;
    prefer?: string[];
    exclude?: string[];
    requiredCapabilities?: string[];
    maxBudgetMb?: number;
    timeoutMs?: number;
    maxDepth?: number;
  };
  sideEffects: SideEffects;
  acceptance?: string[];
  artifacts?: {
    collect?: string[];
  };
}

export interface LogChunk {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  at: string;
}

export interface ProbeResult {
  status: Health;
  latencyMs: number;
  detail?: Record<string, unknown>;
}

export interface AdapterContext {
  runId: string;
  agent: AgentRecord;
  input: string;
  cwd: string;
  artifactsDir: string;
  timeoutMs: number;
  signal: AbortSignal;
  env: Record<string, string>;
  onLog: (chunk: LogChunk) => void;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  artifacts: string[];
  startedAt: string;
  endedAt: string;
  peakMemMb?: number;
  error?: string;
}

export interface AgentAdapter {
  readonly kind: AdapterKind;
  probe(agent: AgentRecord, timeoutMs?: number): Promise<ProbeResult>;
  run(ctx: AdapterContext): Promise<RunResult>;
  cancel(runId: string): Promise<void>;
}

export interface ScoreBreakdown {
  capabilityCoverage: number;
  healthFactor: number;
  resourceFit: number;
  preferenceBonus: number;
  costTierWeight: number;
  priorityNormalized: number;
  coldStartPenalty: number;
  loadPenalty: number;
  /** Optional historical reliability adjustment applied by calibration. */
  calibrationBonus?: number;
  total: number;
}

export interface RankedCandidate {
  agent: AgentRecord;
  score: ScoreBreakdown;
  reasons: string[];
  excluded: boolean;
  excludeReason?: string;
}

export interface RouteDecision {
  generatedAt: string;
  title: string;
  requiredCapabilities: string[];
  maxBudgetMb?: number;
  ranked: RankedCandidate[];
  selectedAgentId: string | null;
}

export interface TaskRecord {
  id: string;
  title: string;
  spec: TaskSpec;
  state: TaskState;
  selectedAgent: string | null;
  decision: RouteDecision | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunRecord {
  id: string;
  taskId: string;
  agentId: string;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  durationMs: number | null;
  memPeakMb: number | null;
  logPath: string | null;
  artifactsDir: string | null;
  error: string | null;
}

export interface ScanDiff {
  added: string[];
  changed: string[];
  unchanged: string[];
  disabled: string[];
}
