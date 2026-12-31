import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR } from './config.js';

export type ModelProviderKind = 'ollama' | 'llamacpp' | 'openai-compatible';
export type ModelPolicy = 'local-first' | 'local-only' | 'auto' | 'cloud-only';
export type ModelCapability = 'chat' | 'code' | 'reasoning' | 'embedding' | 'vision' | 'tools';
export type ModelHealth = 'online' | 'offline' | 'unknown';

export interface ModelProviderConfig {
  id: string;
  kind: ModelProviderKind;
  displayName: string;
  baseUrl: string;
  apiKey?: string;
  local: boolean;
  enabled: boolean;
  priority: number;
  defaultModel?: string;
  /** Explicit model catalog for cloud providers that do not expose /v1/models. */
  models?: string[];
}

export interface ModelInfo {
  id: string;
  providerId: string;
  providerName: string;
  name: string;
  local: boolean;
  kind: ModelProviderKind;
  health: ModelHealth;
  sizeMb: number;
  contextLength?: number;
  capabilities: ModelCapability[];
  loaded: boolean;
  costTier: 'local' | 'free' | 'paid';
  priority: number;
  baseUrl: string;
  hasApiKey: boolean;
}

export interface ProviderSummary {
  id: string;
  displayName: string;
  kind: ModelProviderKind;
  baseUrl: string;
  local: boolean;
  enabled: boolean;
  priority: number;
  health: ModelHealth;
  hasApiKey: boolean;
  modelCount: number;
}

export interface ModelCatalog {
  generatedAt: string;
  providers: ProviderSummary[];
  models: ModelInfo[];
  errors: Array<{ providerId: string; message: string }>;
}

export const MODEL_POLICIES: ModelPolicy[] = ['local-first', 'local-only', 'auto', 'cloud-only'];

const DEFAULT_PROVIDERS: ModelProviderConfig[] = [
  {
    id: 'ollama',
    kind: 'ollama',
    displayName: 'Ollama（本机）',
    baseUrl: 'http://127.0.0.1:11434',
    local: true,
    enabled: true,
    priority: 10,
  },
  {
    id: 'llamacpp',
    kind: 'llamacpp',
    displayName: 'llama.cpp（本机）',
    baseUrl: 'http://127.0.0.1:8080/v1',
    local: true,
    enabled: false,
    priority: 20,
  },
];

export function modelProvidersPath(dataDir = DATA_DIR): string {
  return join(dataDir, 'model-providers.json');
}

export function loadModelProviders(dataDir = DATA_DIR): ModelProviderConfig[] {
  const path = modelProvidersPath(dataDir);
  if (!existsSync(path)) return DEFAULT_PROVIDERS.map((p) => ({ ...p }));
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed?.providers;
  if (!Array.isArray(list)) return DEFAULT_PROVIDERS.map((p) => ({ ...p }));
  return list.filter((p): p is ModelProviderConfig => !!p && typeof p.id === 'string' && typeof p.baseUrl === 'string');
}

export function saveModelProviders(providers: ModelProviderConfig[], dataDir = DATA_DIR): string {
  const path = modelProvidersPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, providers }, null, 2) + '\n', 'utf8');
  try {
    chmodSync(path, 0o600);
  } catch {
    // chmod may be unsupported on some filesystems
  }
  return path;
}

export function upsertModelProvider(config: ModelProviderConfig, dataDir = DATA_DIR): ModelProviderConfig[] {
  const providers = loadModelProviders(dataDir);
  const idx = providers.findIndex((p) => p.id === config.id);
  if (idx >= 0) providers[idx] = { ...providers[idx], ...config };
  else providers.push(config);
  saveModelProviders(providers, dataDir);
  return providers;
}

export function removeModelProvider(id: string, dataDir = DATA_DIR): ModelProviderConfig[] {
  const providers = loadModelProviders(dataDir).filter((p) => p.id !== id);
  saveModelProviders(providers, dataDir);
  return providers;
}

export function inferCapabilities(name: string, extras: string[] = []): ModelCapability[] {
  const n = name.toLowerCase();
  const caps = new Set<ModelCapability>(['chat']);
  if (/embed|bge|e5|nomic/.test(n)) {
    caps.clear();
    caps.add('embedding');
    return [...caps];
  }
  if (/coder|code|qwen3-coder|starcoder|devstral/.test(n)) caps.add('code');
  if (/reason|think|r1|o1|o3|qwq/.test(n)) caps.add('reasoning');
  if (/vision|vl|llava|omni/.test(n)) caps.add('vision');
  if (!/embed/.test(n)) caps.add('tools');
  for (const extra of extras) {
    if (MODEL_CAPABILITIES.includes(extra as ModelCapability)) caps.add(extra as ModelCapability);
  }
  return [...caps];
}

export const MODEL_CAPABILITIES: ModelCapability[] = [
  'chat',
  'code',
  'reasoning',
  'embedding',
  'vision',
  'tools',
];

export function qualifyModelId(providerId: string, name: string): string {
  return `${providerId}:${name}`;
}

export function parseModelId(id: string): { providerId: string; name: string } | null {
  const idx = id.indexOf(':');
  if (idx <= 0) return null;
  return { providerId: id.slice(0, idx), name: id.slice(idx + 1) };
}

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 2500): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

interface OllamaTag {
  name: string;
  model?: string;
  size?: number;
  details?: { parameter_size?: string; quantization_level?: string; family?: string };
}

interface OllamaRunning {
  name: string;
  model?: string;
  size_vram?: number;
}

async function probeOllama(provider: ModelProviderConfig, timeoutMs: number): Promise<ModelInfo[]> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const [tags, ps] = await Promise.all([
    fetchJson(`${base}/api/tags`, {}, timeoutMs) as Promise<{ models?: OllamaTag[] }>,
    fetchJson(`${base}/api/ps`, {}, timeoutMs).catch(() => ({ models: [] as OllamaRunning[] })) as Promise<{
      models?: OllamaRunning[];
    }>,
  ]);
  const loaded = new Set((ps.models || []).map((m) => m.name || m.model || '').filter(Boolean));
  return (tags.models || []).map((m) => {
    const name = m.name || m.model || '';
    return {
      id: qualifyModelId(provider.id, name),
      providerId: provider.id,
      providerName: provider.displayName,
      name,
      local: true,
      kind: provider.kind,
      health: 'online',
      sizeMb: Math.round((m.size || 0) / (1024 * 1024)),
      capabilities: inferCapabilities(name),
      loaded: loaded.has(name),
      costTier: 'local',
      priority: provider.priority,
      baseUrl: base,
      hasApiKey: false,
    };
  });
}

interface OpenAiModel {
  id: string;
  owned_by?: string;
}

async function probeOpenAiCompatible(provider: ModelProviderConfig, timeoutMs: number): Promise<ModelInfo[]> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`;
  const paths = provider.kind === 'llamacpp' ? ['/v1/models', '/models'] : ['/v1/models', '/models'];
  let data: { data?: OpenAiModel[] } | null = null;
  let lastError: unknown = null;
  for (const path of paths) {
    try {
      data = (await fetchJson(`${base}${path}`, { headers }, timeoutMs)) as { data?: OpenAiModel[] };
      break;
    } catch (err) {
      lastError = err;
    }
  }
  const available = Array.isArray(data?.data)
    ? data!.data!.map((m) => m.id).filter(Boolean)
    : (provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []));
  const names =
    provider.models && provider.models.length
      ? provider.models.filter((id) => available.includes(id))
      : available;
  if (!names.length && lastError) throw lastError;
  return names.map((name) => ({
    id: qualifyModelId(provider.id, name),
    providerId: provider.id,
    providerName: provider.displayName,
    name,
    local: provider.local,
    kind: provider.kind,
    health: 'online',
    sizeMb: 0,
    capabilities: inferCapabilities(name),
    loaded: false,
    costTier: provider.local ? 'local' : 'paid',
    priority: provider.priority,
    baseUrl: base,
    hasApiKey: !!provider.apiKey,
  }));
}

export async function probeModels(
  providers: ModelProviderConfig[] = loadModelProviders(),
  timeoutMs = 2500
): Promise<ModelCatalog> {
  const results = await Promise.all(
    providers.map(async (provider) => {
      if (!provider.enabled) {
        return { provider, models: [] as ModelInfo[], health: 'offline' as ModelHealth, error: null as string | null };
      }
      try {
        const models =
          provider.kind === 'ollama'
            ? await probeOllama(provider, timeoutMs)
            : await probeOpenAiCompatible(provider, timeoutMs);
        return { provider, models, health: 'online' as ModelHealth, error: null as string | null };
      } catch (err) {
        return {
          provider,
          models: [] as ModelInfo[],
          health: 'offline' as ModelHealth,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );
  const models: ModelInfo[] = [];
  const summaries: ProviderSummary[] = [];
  const errors: Array<{ providerId: string; message: string }> = [];
  for (const r of results) {
    models.push(...r.models);
    summaries.push({
      id: r.provider.id,
      displayName: r.provider.displayName,
      kind: r.provider.kind,
      baseUrl: r.provider.baseUrl,
      local: r.provider.local,
      enabled: r.provider.enabled,
      priority: r.provider.priority,
      health: r.health,
      hasApiKey: !!r.provider.apiKey,
      modelCount: r.models.length,
    });
    if (r.error && r.provider.enabled) errors.push({ providerId: r.provider.id, message: r.error });
  }
  return { generatedAt: new Date().toISOString(), providers: summaries, models, errors };
}

export function sanitizeProviderForApi(provider: ModelProviderConfig): Record<string, unknown> {
  return {
    id: provider.id,
    displayName: provider.displayName,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    local: provider.local,
    enabled: provider.enabled,
    priority: provider.priority,
    hasApiKey: !!provider.apiKey,
    models: provider.models ?? [],
  };
}

/** Rough completion token estimate when the provider does not report usage. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/.test(ch)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk / 1.5 + other / 3.8));
}

function usageTokens(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const usage = obj.usage as Record<string, unknown> | undefined;
  for (const key of ['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens']) {
    const v = usage?.[key] ?? obj[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v);
  }
  return null;
}

function withThroughput<T extends { content: string; durationMs: number; estimated?: boolean }>(
  out: T,
  reportedTokens: number | null
): T & { completionTokens: number; tokensPerSecond: number; tokensEstimated: boolean } {
  const completionTokens = reportedTokens ?? estimateTokens(out.content);
  const seconds = Math.max(out.durationMs, 1) / 1000;
  return {
    ...out,
    completionTokens,
    tokensPerSecond: Math.round((completionTokens / seconds) * 10) / 10,
    tokensEstimated: reportedTokens === null,
  };
}

/** Direct model inference against an Ollama or OpenAI-compatible endpoint. */
export async function runModelInference(
  model: ModelInfo,
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  timeoutMs = 120_000,
  apiKey?: string
): Promise<{
  content: string;
  model: string;
  durationMs: number;
  completionTokens: number;
  tokensPerSecond: number;
  tokensEstimated: boolean;
}> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (model.kind === 'ollama') {
      const base = model.baseUrl.replace(/\/+$/, '');
      const res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: model.name, messages, stream: false }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Ollama inference failed: HTTP ${res.status}`);
      const data = (await res.json()) as {
        message?: { content?: string };
        model?: string;
        error?: string;
        eval_count?: number;
      };
      if (data.error) throw new Error(data.error);
      return withThroughput(
        { content: data.message?.content || '', model: data.model || model.name, durationMs: Date.now() - started },
        typeof data.eval_count === 'number' ? data.eval_count : null
      );
    }
    const base = model.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const key = apiKey ?? (model.hasApiKey ? loadModelProviders().find((p) => p.id === model.providerId)?.apiKey : undefined);
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: model.name, messages, stream: false }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`model inference failed: HTTP ${res.status}`);
    const raw = await res.text();
    if (raw.trimStart().startsWith('data:') || (res.headers.get('content-type') || '').includes('text/event-stream')) {
      // Some OpenAI-compatible gateways always emit SSE frames.
      let content = '';
      let reportedTokens: number | null = null;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const frame = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
            error?: { message?: string };
            usage?: Record<string, unknown>;
          };
          if (frame.error?.message) throw new Error(frame.error.message);
          content += frame.choices?.[0]?.delta?.content ?? frame.choices?.[0]?.message?.content ?? '';
          reportedTokens = usageTokens(frame) ?? reportedTokens;
        } catch (err) {
          if (err instanceof SyntaxError) continue;
          throw err;
        }
      }
      return withThroughput({ content, model: model.name, durationMs: Date.now() - started }, reportedTokens);
    }
    const data = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    };
    if (data.error?.message) throw new Error(data.error.message);
    return withThroughput(
      { content: data.choices?.[0]?.message?.content || '', model: model.name, durationMs: Date.now() - started },
      usageTokens(data)
    );
  } finally {
    clearTimeout(timer);
  }
}
