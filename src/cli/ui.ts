import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_VOCAB } from '../core/config.js';
import { loadAlertsFromJsonl, type SchedulerAlert } from '../core/alerts.js';
import type { ApprovalStatus } from '../core/approval.js';
import { buildCalibrationReport, calibrateRouteDecision, saveCalibrationConfig } from '../core/calibration.js';
import { runDiscovery } from '../core/discovery.js';
import { Gateway } from '../core/gateway.js';
import { ulid } from '../core/ids.js';
import { readSamples, summarizeSamples } from '../core/metrics.js';
import { decideModel } from '../core/model-router.js';
import {
  loadModelProviders,
  removeModelProvider,
  sanitizeProviderForApi,
  upsertModelProvider,
  type ModelProviderConfig,
} from '../core/models.js';
import { Registry } from '../core/registry.js';
import { routeTask } from '../core/router.js';
import type { Scheduler } from '../core/scheduler.js';
import { runStressTest, type StressOptions, type StressReport } from '../core/stress.js';
import { Trace } from '../core/trace.js';
import type { TaskSpec } from '../core/types.js';

export interface UiServerOptions {
  registry: Registry;
  scheduler: Scheduler;
  trace: Trace;
  port?: number;
  host?: string;
  staticDir?: string;
  alertSink?: (alert: SchedulerAlert) => void;
  gateway?: Gateway;
}

export interface UiServerHandle {
  url: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function defaultUiStaticDir(): string {
  return fileURLToPath(new URL('../../ui/', import.meta.url));
}

function alertLogPath(trace: Trace): string {
  return join(dirname(trace.baseDir), 'scheduler-alerts.jsonl');
}

function readAlerts(trace: Trace): SchedulerAlert[] {
  const file = alertLogPath(trace);
  return existsSync(file) ? loadAlertsFromJsonl(readFileSync(file, 'utf8')) : [];
}

function listSummaries(dir: string, limit = 20): Array<Record<string, unknown>> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit)
    .flatMap((name) => {
      try {
        const data = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        return [{ id: name.replace(/\.json$/, ''), ...data }];
      } catch {
        return [];
      }
    });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function isLoopbackHost(host: string): boolean {
  const name = host.split(':')[0].replace(/^\[|\]$/g, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '::1' || name === '[::1]';
}

function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function registerAgenthubPlatform(url: string, configPath?: string): string {
  const path = configPath ?? join(homedir(), 'Library', 'Application Support', 'AgentHub', 'platforms.json');
  mkdirSync(dirname(path), { recursive: true });
  const existing: Array<Record<string, unknown>> = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : [];
  if (!Array.isArray(existing)) throw new Error('agenthub platforms.json is not an array');
  const found = existing.find((p) => p.id === 'agentctl');
  if (found) {
    if (found.url !== url) {
      found.url = url;
      writeFileSync(path, JSON.stringify(existing, null, 2) + '\n', 'utf8');
    }
    return path;
  }
  existing.push({
    id: 'agentctl',
    name: 'agentctl 控制台',
    description: '本地 Agent 控制平面：注册表、调度压力、告警与压测',
    url,
    download_url: null,
    cli: null,
    kind: 'user',
  });
  writeFileSync(path, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  return path;
}

function buildSnapshot(opts: UiServerOptions): Record<string, unknown> {
  const agents = opts.registry.list();
  const counts = agents.reduce<Record<string, number>>((acc, a) => {
    acc[a.health] = (acc[a.health] || 0) + 1;
    return acc;
  }, {});
  return {
    generatedAt: new Date().toISOString(),
    counts,
    total: agents.length,
    budgetMb: opts.scheduler.budgetMb,
    scheduler: opts.scheduler.stats(),
    agents,
    runs: opts.registry.listRuns(50),
    tasks: opts.registry.listTasks(50),
    alerts: readAlerts(opts.trace),
    plans: opts.trace.listPlanSummaries(),
    batches: listSummaries(join(opts.trace.baseDir, 'batches')),
    stressReports: listSummaries(join(opts.trace.baseDir, 'stress')),
    capabilities: CAPABILITY_VOCAB,
  };
}

function buildRouteSpec(body: Record<string, unknown>): TaskSpec {
  const caps = Array.isArray(body.capabilities)
    ? body.capabilities.filter((x): x is string => typeof x === 'string')
    : typeof body.capability === 'string' && body.capability
      ? [body.capability]
      : [];
  return {
    version: 1,
    title: typeof body.title === 'string' ? body.title : 'UI dry-run route',
    input: { prompt: typeof body.input === 'string' ? body.input : '' },
    sideEffects: 'none',
    constraints: {
      requiredCapabilities: caps,
      prefer: Array.isArray(body.prefer) ? body.prefer.filter((x): x is string => typeof x === 'string') : [],
      exclude: Array.isArray(body.exclude) ? body.exclude.filter((x): x is string => typeof x === 'string') : [],
      ...(typeof body.maxBudgetMb === 'number' ? { maxBudgetMb: body.maxBudgetMb } : {}),
    },
  };
}

function buildStressOptions(body: Record<string, unknown>): StressOptions {
  const numeric = (key: string): number | undefined =>
    typeof body[key] === 'number' && Number.isFinite(body[key]) ? (body[key] as number) : undefined;
  return {
    tasks: numeric('tasks'),
    concurrency: numeric('concurrency'),
    budgetMb: numeric('budgetMb'),
    waitTimeoutMs: numeric('waitTimeoutMs'),
    holdMs: numeric('holdMs'),
    minFreeMemMb: numeric('minFreeMemMb'),
    warnRatio: numeric('warnRatio'),
    criticalRatio: numeric('criticalRatio'),
    agentMaxConcurrency: numeric('agentMaxConcurrency'),
    seed: numeric('seed'),
  };
}

function saveStressReport(trace: Trace, report: StressReport): string {
  const dir = join(trace.baseDir, 'stress');
  mkdirSync(dir, { recursive: true });
  const id = ulid('stress');
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, ...report }, null, 2) + '\n', 'utf8');
  return id;
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 4173;
  if (!isLoopbackAddress(host) && host !== 'localhost') {
    throw new Error('UI server must bind to loopback only (127.0.0.1 / ::1 / localhost)');
  }
  const staticDir = resolve(opts.staticDir ?? defaultUiStaticDir());
  const dataDir = dirname(opts.trace.baseDir);
  const gateway =
    opts.gateway ??
    new Gateway({
      registry: opts.registry,
      scheduler: opts.scheduler,
      trace: opts.trace,
      dataDir,
    });

  const server = createServer(async (req, res) => {
    try {
      const rawHost = req.headers.host ?? '';
      if (!isLoopbackHost(rawHost)) {
        sendJson(res, 403, { error: 'host not allowed' });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${rawHost}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = req.method ?? 'GET';

      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, service: 'agentctl-ui' });
        return;
      }

      if (pathname === '/api/snapshot' && method === 'GET') {
        sendJson(res, 200, buildSnapshot(opts));
        return;
      }

      // ---- Local-first model layer & unified task gateway ----
      if (pathname === '/api/models' && method === 'GET') {
        const catalog = await gateway.getModelCatalog(url.searchParams.get('refresh') === '1');
        const decision = decideModel(catalog.models, {
          policy: (url.searchParams.get('policy') as never) || undefined,
          maxMemoryMb: opts.scheduler.budgetMb,
        });
        sendJson(res, 200, { ...catalog, decision });
        return;
      }

      if (pathname === '/api/metrics' && method === 'GET') {
        const catalog = await gateway.getModelCatalog(url.searchParams.get('refresh') === '1');
        const policy = url.searchParams.get('policy') || 'local-first';
        const decision = decideModel(catalog.models, {
          policy: policy as never,
          maxMemoryMb: opts.scheduler.budgetMb,
        });
        const samples = readSamples(dataDir);
        sendJson(res, 200, {
          generatedAt: new Date().toISOString(),
          policy,
          decision,
          ...summarizeSamples(samples),
        });
        return;
      }

      if (pathname === '/api/providers' && method === 'GET') {
        sendJson(res, 200, loadModelProviders(dataDir).map(sanitizeProviderForApi));
        return;
      }

      if (pathname === '/api/providers' && method === 'POST') {
        const body = await readJsonBody(req);
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        const kind = body.kind;
        if (!ID_PATTERN.test(id) || !baseUrl) {
          sendJson(res, 400, { error: 'id and baseUrl are required' });
          return;
        }
        if (kind !== 'ollama' && kind !== 'llamacpp' && kind !== 'openai-compatible') {
          sendJson(res, 400, { error: 'invalid provider kind' });
          return;
        }
        let parsed: URL;
        try {
          parsed = new URL(baseUrl);
        } catch {
          sendJson(res, 400, { error: 'invalid baseUrl' });
          return;
        }
        const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
        if (!isLoopback && parsed.protocol !== 'https:') {
          sendJson(res, 400, { error: 'remote provider baseUrl must use https' });
          return;
        }
        const config: ModelProviderConfig = {
          id,
          kind,
          displayName: typeof body.displayName === 'string' && body.displayName ? body.displayName : id,
          baseUrl,
          local: typeof body.local === 'boolean' ? body.local : isLoopback,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : 50,
          ...(typeof body.apiKey === 'string' && body.apiKey ? { apiKey: body.apiKey } : {}),
          ...(Array.isArray(body.models) ? { models: body.models.filter((x): x is string => typeof x === 'string') } : {}),
        };
        const providers = upsertModelProvider(config, dataDir);
        await gateway.getModelCatalog(true);
        sendJson(res, 200, providers.map(sanitizeProviderForApi));
        return;
      }

      const providerDelete = pathname.match(/^\/api\/providers\/([A-Za-z0-9_-]+)$/);
      if (providerDelete && method === 'DELETE') {
        const providers = removeModelProvider(providerDelete[1], dataDir);
        await gateway.getModelCatalog(true);
        sendJson(res, 200, providers.map(sanitizeProviderForApi));
        return;
      }

      if (pathname === '/api/sessions' && method === 'GET') {
        sendJson(res, 200, gateway.sessions.list());
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)$/);
      if (sessionMatch) {
        if (method === 'GET') {
          const session = gateway.sessions.get(sessionMatch[1]);
          if (!session) {
            sendJson(res, 404, { error: 'session not found' });
            return;
          }
          sendJson(res, 200, session);
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, { deleted: gateway.sessions.delete(sessionMatch[1]) });
          return;
        }
      }

      if (pathname === '/api/chat' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await gateway.submit({
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
          ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
          ...(body.mode === 'auto' || body.mode === 'model' || body.mode === 'agent' ? { mode: body.mode } : {}),
          ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
          ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
          ...(typeof body.policy === 'string' ? { policy: body.policy as never } : {}),
          ...(Array.isArray(body.capabilities) ? { capabilities: body.capabilities as never } : {}),
          ...(body.sideEffects === 'none' ||
          body.sideEffects === 'read_only' ||
          body.sideEffects === 'writes_files' ||
          body.sideEffects === 'external'
            ? { sideEffects: body.sideEffects }
            : {}),
          ...(typeof body.maxBudgetMb === 'number' ? { maxBudgetMb: body.maxBudgetMb } : {}),
          ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
          ...(typeof body.approvalId === 'string' ? { approvalId: body.approvalId } : {}),
          ...(typeof body.skipApproval === 'boolean' ? { skipApproval: body.skipApproval } : {}),
          approvalSource: 'ui',
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/logs' && method === 'GET') {
        const runId = url.searchParams.get('runId') ?? '';
        const stream = url.searchParams.get('stream') ?? 'stdout';
        if (!ID_PATTERN.test(runId) || !['stdout', 'stderr', 'timeline'].includes(stream)) {
          sendJson(res, 400, { error: 'invalid runId or stream' });
          return;
        }
        const text = opts.trace.readLog(runId, stream as 'stdout' | 'stderr' | 'timeline');
        if (text === null) {
          sendJson(res, 404, { error: 'log not found' });
          return;
        }
        sendText(res, 200, text);
        return;
      }

      const agentMatch = pathname.match(/^\/api\/agents\/([A-Za-z0-9_-]+)$/);
      if (agentMatch && method === 'GET') {
        const id = agentMatch[1];
        const agent = opts.registry.get(id);
        if (!agent) {
          sendJson(res, 404, { error: `agent not found: ${id}` });
          return;
        }
        const probes = (
          opts.registry.db
            .prepare('SELECT checked_at, latency_ms, status, detail_json FROM agent_probes WHERE agent_id = ? ORDER BY checked_at DESC LIMIT 5')
            .all(id) as Array<{ checked_at: string; latency_ms: number; status: string; detail_json: string | null }>
        ).map((p) => ({
          checkedAt: p.checked_at,
          latencyMs: p.latency_ms,
          status: p.status,
          detail: p.detail_json ? JSON.parse(p.detail_json) : null,
        }));
        sendJson(res, 200, { agent, probes, runs: opts.registry.listRuns().filter((r) => r.agentId === id).slice(0, 5) });
        return;
      }

      if (pathname === '/api/route' && method === 'POST') {
        const body = await readJsonBody(req);
        const decision = calibrateRouteDecision(
          routeTask(opts.registry.list(), buildRouteSpec(body), {
            load: (id) => opts.scheduler.loadRatio(id),
          }),
          gateway.getCalibrationReport()
        );
        sendJson(res, 200, decision);
        return;
      }

      // ---- Human-in-the-loop approvals & historical decision calibration ----
      if (pathname === '/api/approvals' && method === 'GET') {
        const status = url.searchParams.get('status') as ApprovalStatus | null;
        const store = gateway.approvals;
        store.expireStale();
        sendJson(res, 200, store.list(status || undefined));
        return;
      }

      const approvalDecision = pathname.match(/^\/api\/approvals\/([A-Za-z0-9_-]+)\/(approve|reject)$/);
      if (approvalDecision && method === 'POST') {
        const [, id, action] = approvalDecision;
        const body = await readJsonBody(req);
        try {
          const record = gateway.approvals.decide(id, action === 'approve' ? 'approved' : 'rejected', {
            decidedBy: typeof body.decidedBy === 'string' ? body.decidedBy.slice(0, 64) : 'local-operator',
            note: typeof body.note === 'string' ? body.note.slice(0, 500) : undefined,
          });
          sendJson(res, 200, record);
        } catch (err) {
          sendJson(res, 404, { error: (err as Error).message });
        }
        return;
      }

      if (pathname === '/api/calibration' && method === 'GET') {
        sendJson(res, 200, gateway.getCalibrationReport(url.searchParams.get('refresh') === '1'));
        return;
      }

      if (pathname === '/api/calibration' && method === 'POST') {
        const body = await readJsonBody(req);
        const config = saveCalibrationConfig(
          {
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.strength === 'number' ? { strength: body.strength } : {}),
            ...(typeof body.minSamples === 'number' ? { minSamples: body.minSamples } : {}),
          },
          dataDir
        );
        sendJson(res, 200, { config, report: gateway.getCalibrationReport(true) });
        return;
      }

      if (pathname === '/api/scan' && method === 'POST') {
        const result = await runDiscovery(opts.registry, { probe: false });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/stress' && method === 'POST') {
        const body = await readJsonBody(req);
        const report = await runStressTest({
          ...buildStressOptions(body),
          alertSink: opts.alertSink,
        });
        const id = body.save === false ? undefined : saveStressReport(opts.trace, report);
        sendJson(res, 200, { id, report });
        return;
      }

      if (pathname === '/api/stress-reports' && method === 'GET') {
        sendJson(res, 200, listSummaries(join(opts.trace.baseDir, 'stress'), 30));
        return;
      }

      const reportMatch = pathname.match(/^\/api\/stress-reports\/([A-Za-z0-9_-]+)$/);
      if (reportMatch && method === 'GET') {
        const file = join(opts.trace.baseDir, 'stress', `${reportMatch[1]}.json`);
        if (!existsSync(file)) {
          sendJson(res, 404, { error: 'report not found' });
          return;
        }
        sendJson(res, 200, JSON.parse(readFileSync(file, 'utf8')));
        return;
      }

      const planMatch = pathname.match(/^\/api\/plans\/([A-Za-z0-9_-]+)$/);
      if (planMatch && method === 'GET') {
        const data = opts.trace.getPlanSummary(planMatch[1]);
        if (!data) {
          sendJson(res, 404, { error: 'plan not found' });
          return;
        }
        sendJson(res, 200, data);
        return;
      }

      const batchMatch = pathname.match(/^\/api\/batches\/([A-Za-z0-9_-]+)$/);
      if (batchMatch && method === 'GET') {
        const file = join(opts.trace.baseDir, 'batches', `${batchMatch[1]}.json`);
        if (!existsSync(file)) {
          sendJson(res, 404, { error: 'batch not found' });
          return;
        }
        sendJson(res, 200, JSON.parse(readFileSync(file, 'utf8')));
        return;
      }

      if (pathname === '/api/alerts' && method === 'GET') {
        const alerts = readAlerts(opts.trace);
        sendJson(res, 200, { total: alerts.length, alerts });
        return;
      }

      if (pathname === '/api/alerts/clear' && method === 'POST') {
        writeFileSync(alertLogPath(opts.trace), '', 'utf8');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 404, { error: 'unknown endpoint' });
        return;
      }

      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = resolve(staticDir, rel);
      if (filePath !== staticDir && !filePath.startsWith(staticDir + '/')) {
        sendJson(res, 403, { error: 'path not allowed' });
        return;
      }
      if (!existsSync(filePath) || !filePath.startsWith(staticDir)) {
        sendText(res, 404, 'Not found');
        return;
      }
      sendText(res, 200, readFileSync(filePath, 'utf8'), MIME[extname(basename(filePath))] ?? 'application/octet-stream');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    server,
    close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
  };
}
