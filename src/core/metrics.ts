import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';
import { ulid } from './ids.js';
import { estimateTokens } from './models.js';
import type { ModelPolicy } from './models.js';

export interface InferenceSample {
  id: string;
  at: string;
  sessionId: string;
  policy: ModelPolicy;
  modelId: string | null;
  providerId: string | null;
  local: boolean;
  fallbackUsed: boolean;
  executionMode: 'model-inference' | 'agent-dispatch';
  durationMs: number;
  completionTokens: number;
  tokensPerSecond: number;
  tokensEstimated: boolean;
  error?: string;
  promptPreview: string;
}

export interface GroupStats {
  count: number;
  avgTps: number;
  maxTps: number;
  minTps: number;
  avgDurationMs: number;
  avgTokens: number;
  totalTokens: number;
}

export interface MetricsSummary {
  total: number;
  localCount: number;
  cloudCount: number;
  fallbackCount: number;
  fallbackRate: number;
  local: GroupStats;
  cloud: GroupStats;
  speedupRatio: number | null;
  recent: InferenceSample[];
  timeline: InferenceSample[];
}

const MAX_SAMPLES = 500;

const EMPTY_GROUP: GroupStats = {
  count: 0,
  avgTps: 0,
  maxTps: 0,
  minTps: 0,
  avgDurationMs: 0,
  avgTokens: 0,
  totalTokens: 0,
};

export function metricsPath(dataDir = DATA_DIR): string {
  return join(dataDir, 'metrics.jsonl');
}

export function readSamples(dataDir = DATA_DIR): InferenceSample[] {
  const path = metricsPath(dataDir);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean);
  const out: InferenceSample[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as InferenceSample;
      if (parsed && typeof parsed.at === 'string' && typeof parsed.tokensPerSecond === 'number') out.push(parsed);
    } catch {
      // skip corrupted line
    }
  }
  return out;
}

export function appendSample(
  sample: Omit<InferenceSample, 'id'> & { id?: string },
  dataDir = DATA_DIR
): InferenceSample {
  const full: InferenceSample = { ...sample, id: sample.id || ulid('smp') };
  const all = [...readSamples(dataDir), full].slice(-MAX_SAMPLES);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(metricsPath(dataDir), all.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return full;
}

function groupStats(list: InferenceSample[]): GroupStats {
  if (!list.length) return { ...EMPTY_GROUP };
  const tps = list.map((s) => s.tokensPerSecond);
  const totalTokens = list.reduce((a, s) => a + s.completionTokens, 0);
  return {
    count: list.length,
    avgTps: Math.round((tps.reduce((a, b) => a + b, 0) / list.length) * 10) / 10,
    maxTps: Math.round(Math.max(...tps) * 10) / 10,
    minTps: Math.round(Math.min(...tps) * 10) / 10,
    avgDurationMs: Math.round(list.reduce((a, s) => a + s.durationMs, 0) / list.length),
    avgTokens: Math.round(totalTokens / list.length),
    totalTokens,
  };
}

export function summarizeSamples(samples: InferenceSample[]): MetricsSummary {
  const local = samples.filter((s) => s.local);
  const cloud = samples.filter((s) => !s.local);
  const fallbackCount = samples.filter((s) => s.fallbackUsed).length;
  const ls = groupStats(local);
  const cs = groupStats(cloud);
  return {
    total: samples.length,
    localCount: local.length,
    cloudCount: cloud.length,
    fallbackCount,
    fallbackRate: samples.length ? Math.round((fallbackCount / samples.length) * 1000) / 10 : 0,
    local: ls,
    cloud: cs,
    speedupRatio: cs.avgTps > 0 ? Math.round((ls.avgTps / cs.avgTps) * 100) / 100 : null,
    recent: samples.slice(-60).reverse(),
    timeline: samples.slice(-40),
  };
}

interface SeedMessage {
  role: string;
  content: string;
  createdAt?: string;
  mode?: string;
  modelId?: string;
  durationMs?: number;
  error?: string;
}

interface SeedSession {
  id: string;
  policy?: ModelPolicy;
  mode?: string;
  messages?: SeedMessage[];
}

/** One-time backfill from existing sessions so the comparison panel has history on first open. */
export function seedSamplesFromSessions(
  sessionsDir: string,
  dataDir = DATA_DIR,
  localProviderIds: string[] = ['ollama', 'llamacpp']
): number {
  if (readSamples(dataDir).length > 0 || !existsSync(sessionsDir)) return 0;
  const seeds: InferenceSample[] = [];
  for (const file of readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))) {
    let session: SeedSession;
    try {
      session = JSON.parse(readFileSync(join(sessionsDir, file), 'utf8')) as SeedSession;
    } catch {
      continue;
    }
    const msgs = session.messages ?? [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role !== 'assistant' || m.mode !== 'model-inference' || !m.durationMs || m.durationMs <= 0) continue;
      const modelId = m.modelId || null;
      const local = !!modelId && localProviderIds.some((p) => modelId.startsWith(`${p}:`));
      const policy = session.policy || 'local-first';
      const completionTokens = estimateTokens(m.content);
      const promptPreview = [...msgs.slice(0, i)].reverse().find((x) => x.role === 'user')?.content.slice(0, 80) || '';
      seeds.push({
        id: ulid('smp'),
        at: m.createdAt || new Date().toISOString(),
        sessionId: session.id,
        policy,
        modelId,
        providerId: modelId?.split(':')[0] ?? null,
        local,
        fallbackUsed: !local && policy === 'local-first',
        executionMode: 'model-inference',
        durationMs: m.durationMs,
        completionTokens,
        tokensPerSecond: Math.round((completionTokens / (m.durationMs / 1000)) * 10) / 10,
        tokensEstimated: true,
        error: m.error,
        promptPreview,
      });
    }
  }
  if (!seeds.length) return 0;
  seeds.sort((a, b) => a.at.localeCompare(b.at));
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(metricsPath(dataDir), seeds.slice(-MAX_SAMPLES).map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return seeds.length;
}
