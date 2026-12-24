import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOME = homedir();
export const DATA_DIR = process.env.AGENTCTL_DATA_DIR || join(HOME, '.local', 'share', 'agentctl');
export const DB_PATH = join(DATA_DIR, 'registry.db');
export const RUNS_DIR = join(DATA_DIR, 'runs');
export const CONFIG_PATH = join(DATA_DIR, 'config.toml');

export const CAPABILITY_VOCAB = [
  'code.read',
  'code.edit',
  'test.run',
  'shell.exec',
  'doc.write',
  'search.web',
  'model.local',
  'model.route',
  'embedding',
  'knowledge.query',
  'mcp.tools',
] as const;

export const SIDE_EFFECTS = ['none', 'read_only', 'writes_files', 'external'] as const;

export interface SeedCli {
  id: string;
  command: string;
  displayName: string;
  capabilities: string[];
  probeArg?: string;
  defaultArgs?: string[];
  memEstimateMb?: number;
  maxConcurrency?: number;
  coldStartMs?: number;
  costTier?: 'local' | 'free' | 'paid' | 'unknown';
  priority?: number;
}

export const KNOWN_CLIS: SeedCli[] = [
  {
    id: 'claude-code',
    command: 'claude',
    displayName: 'Claude Code',
    capabilities: ['code.read', 'code.edit', 'test.run', 'shell.exec', 'doc.write', 'search.web'],
    probeArg: '--version',
    defaultArgs: ['-p', '{{input}}'],
    costTier: 'paid',
    priority: 80,
  },
  {
    id: 'opencode',
    command: 'opencode',
    displayName: 'opencode',
    capabilities: ['code.read', 'code.edit', 'test.run', 'shell.exec', 'doc.write'],
    probeArg: '--version',
    defaultArgs: ['run', '{{input}}'],
    costTier: 'free',
    priority: 85,
  },
  {
    id: 'codex',
    command: 'codex',
    displayName: 'Codex CLI',
    capabilities: ['code.read', 'code.edit', 'test.run', 'shell.exec'],
    probeArg: '--version',
    defaultArgs: ['exec', '{{input}}'],
    costTier: 'paid',
    priority: 95,
  },
  {
    id: 'hermes',
    command: 'hermes',
    displayName: 'Hermes CLI',
    capabilities: ['code.read', 'code.edit', 'test.run', 'shell.exec', 'doc.write', 'search.web'],
    probeArg: '--version',
    costTier: 'free',
    priority: 90,
  },
  {
    id: 'gemini',
    command: 'gemini',
    displayName: 'Gemini CLI',
    capabilities: ['code.read', 'code.edit', 'doc.write', 'search.web'],
    probeArg: '--version',
    costTier: 'paid',
    priority: 100,
  },
  {
    id: 'ollama-cli',
    command: 'ollama',
    displayName: 'Ollama CLI',
    capabilities: ['model.local', 'embedding'],
    probeArg: '--version',
    memEstimateMb: 2048,
    costTier: 'local',
    priority: 110,
  },
  {
    id: 'llmfit',
    command: 'llmfit',
    displayName: 'llmfit',
    capabilities: ['model.local'],
    probeArg: '--version',
    costTier: 'local',
    priority: 115,
  },
  {
    id: 'gh',
    command: 'gh',
    displayName: 'GitHub CLI',
    capabilities: ['code.read', 'shell.exec'],
    probeArg: '--version',
    costTier: 'free',
    priority: 120,
  },
];

export interface SeedPort {
  id: string;
  displayName: string;
  port: number;
  capabilities: string[];
  memEstimateMb: number;
  maxConcurrency: number;
  coldStartMs: number;
  costTier: 'local' | 'free' | 'paid' | 'unknown';
  probePath: string;
  priority?: number;
}

export const KNOWN_PORTS: SeedPort[] = [
  {
    id: 'ollama',
    displayName: 'Ollama',
    port: 11434,
    capabilities: ['model.local', 'embedding'],
    memEstimateMb: 20480,
    maxConcurrency: 1,
    coldStartMs: 13000,
    costTier: 'local',
    probePath: '/api/tags',
    priority: 70,
  },
  {
    id: 'magpie',
    displayName: 'magpie gateway',
    port: 3425,
    capabilities: ['model.route'],
    memEstimateMb: 0,
    maxConcurrency: 4,
    coldStartMs: 0,
    costTier: 'local',
    probePath: '/health',
    priority: 75,
  },
  {
    id: 'omniroute',
    displayName: 'OmniRoute',
    port: 20128,
    capabilities: ['model.route'],
    memEstimateMb: 0,
    maxConcurrency: 4,
    coldStartMs: 0,
    costTier: 'local',
    probePath: '/health',
    priority: 80,
  },
  {
    id: 'orcarouter',
    displayName: 'OrcaRouter',
    port: 7001,
    capabilities: ['model.route'],
    memEstimateMb: 0,
    maxConcurrency: 4,
    coldStartMs: 0,
    costTier: 'free',
    probePath: '/health',
    priority: 85,
  },
  {
    id: 'chromadb',
    displayName: 'ChromaDB',
    port: 8100,
    capabilities: ['knowledge.query', 'embedding'],
    memEstimateMb: 1024,
    maxConcurrency: 2,
    coldStartMs: 0,
    costTier: 'local',
    probePath: '/api/v1/heartbeat',
    priority: 95,
  },
  {
    id: 'searxng',
    displayName: 'SearXNG',
    port: 8081,
    capabilities: ['search.web'],
    memEstimateMb: 512,
    maxConcurrency: 2,
    coldStartMs: 0,
    costTier: 'local',
    probePath: '/healthz',
    priority: 95,
  },
];

export const MCP_CONFIG_SOURCES = [
  { type: 'json', path: join(HOME, '.workbuddy', 'mcp.json') },
  { type: 'json', path: join(HOME, '.claude.json') },
  { type: 'toml', path: join(HOME, '.codex', 'config.toml') },
  { type: 'json', path: join(HOME, '.config', 'opencode', 'config.json') },
] as const;

export const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_UNKNOWN_MEM_MB = 2048;
export const DEFAULT_MEM_BUDGET_RATIO = 0.75;
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
