import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { getAdapter } from '../adapters/index.js';
import { ApprovalStore, type ApprovalRecord, type ApprovalSource } from './approval.js';
import {
  buildCalibrationReport,
  calibrateModelDecision,
  calibrateRouteDecision,
  type CalibrationReport,
} from './calibration.js';
import { DEFAULT_TIMEOUT_MS } from './config.js';
import { ulid } from './ids.js';
import { appendSample, seedSamplesFromSessions } from './metrics.js';
import { decideModel, type ModelDecision } from './model-router.js';
import {
  loadModelProviders,
  probeModels,
  runModelInference,
  type ModelCatalog,
  type ModelInfo,
  type ModelPolicy,
  type ModelProviderConfig,
} from './models.js';
import { Registry } from './registry.js';
import { routeTask } from './router.js';
import type { Scheduler } from './scheduler.js';
import { Trace } from './trace.js';
import type { AgentRecord, RouteDecision, RunResult, SideEffects, TaskSpec } from './types.js';

export type ExecutionMode = 'auto' | 'model' | 'agent';

export interface GatewayRequest {
  prompt: string;
  sessionId?: string;
  mode?: ExecutionMode;
  modelId?: string;
  agentId?: string;
  policy?: ModelPolicy;
  capabilities?: string[];
  sideEffects?: SideEffects;
  maxBudgetMb?: number;
  cwd?: string;
  timeoutMs?: number;
  /** Execute a previously approved request (consume-once). */
  approvalId?: string;
  /** Explicitly bypass the approval queue (e.g. CLI --yes). */
  skipApproval?: boolean;
  approvalSource?: ApprovalSource;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  mode?: 'model-inference' | 'agent-dispatch';
  modelId?: string;
  agentId?: string;
  runId?: string;
  taskId?: string;
  durationMs?: number;
  completionTokens?: number;
  tokensPerSecond?: number;
  tokensEstimated?: boolean;
  fallbackUsed?: boolean;
  approvalId?: string;
  error?: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  policy: ModelPolicy;
  mode: ExecutionMode;
  preferredModelId?: string;
  preferredAgentId?: string;
  messages: ChatMessage[];
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastModelId?: string;
  lastAgentId?: string;
}

export interface GatewayResult {
  session: SessionRecord;
  message: ChatMessage;
  modelDecision: ModelDecision;
  agentDecision: RouteDecision | null;
  executionMode: 'model-inference' | 'agent-dispatch';
  fallbackUsed: boolean;
  approval?: ApprovalRecord | null;
  awaitingApproval?: boolean;
}

export interface GatewayOptions {
  registry: Registry;
  scheduler: Scheduler;
  trace: Trace;
  dataDir: string;
  modelCacheMs?: number;
  probeTimeoutMs?: number;
  providers?: ModelProviderConfig[];
  approvals?: ApprovalStore;
  approvalSource?: ApprovalSource;
  runAgent?: (ctx: {
    agent: AgentRecord;
    prompt: string;
    runId: string;
    cwd: string;
    artifactsDir: string;
    timeoutMs: number;
    signal: AbortSignal;
    env: Record<string, string>;
    onLog: GatewayOptions['trace']['appendLog'] extends (...args: never[]) => unknown
      ? (chunk: { stream: 'stdout' | 'stderr' | 'system'; text: string; at: string }) => void
      : never;
  }) => Promise<RunResult>;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;
const MAX_PROMPT_CHARS = 200_000;
const AGENT_INTENT =
  /(代码|文件|目录|项目|测试|运行|执行|命令|终端|脚本|构建|编译|部署|修改|编辑|创建|重构|修复|排查|debug|fix|refactor|test|build|deploy|run|shell|exec|git|commit|grep|npm|pnpm|yarn|mcp|tool|读取|写入|扫描|search|code|file|shell)/i;

export function detectAgentIntent(prompt: string): boolean {
  return AGENT_INTENT.test(prompt);
}

function writePrivateJson(path: string, data: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore
  }
}

export class SessionStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'sessions');
    mkdirSync(this.dir, { recursive: true });
  }

  private file(id: string): string {
    if (!ID_PATTERN.test(id)) throw new Error(`invalid session id: ${id}`);
    return join(this.dir, `${id}.json`);
  }

  list(): SessionSummary[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as SessionRecord;
          const last = [...s.messages].reverse().find((m) => m.role === 'assistant' || m.role === 'user');
          return [
            {
              id: s.id,
              title: s.title,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              messageCount: s.messages.length,
              lastModelId: last?.modelId,
              lastAgentId: last?.agentId,
            },
          ];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): SessionRecord | null {
    const file = this.file(id);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;
  }

  save(session: SessionRecord): void {
    writePrivateJson(this.file(session.id), session);
  }

  delete(id: string): boolean {
    const file = this.file(id);
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  }
}

function virtualAgentForModel(model: ModelInfo): AgentRecord {
  const now = new Date().toISOString();
  return {
    id: `model:${model.providerId}`,
    displayName: model.providerName,
    adapter: 'http',
    source: 'manual',
    sourceRef: null,
    endpoint: model.baseUrl,
    argsJson: '[]',
    envAllowlist: [],
    capabilities: [...model.capabilities],
    health: 'online',
    lastSeenAt: now,
    memEstimateMb: Math.max(512, model.sizeMb || 1024),
    maxConcurrency: 1,
    coldStartMs: model.loaded ? 0 : model.local ? 12_000 : 0,
    costTier: model.costTier,
    priority: model.priority,
    enabled: true,
    notes: 'virtual model inference slot',
    createdAt: now,
    updatedAt: now,
  };
}

function titleFromPrompt(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, ' ').trim();
  return oneLine.length > 42 ? oneLine.slice(0, 42) + '…' : oneLine || '新任务';
}


export class Gateway {
  readonly sessions: SessionStore;
  readonly approvals: ApprovalStore;
  private catalogCache: ModelCatalog | null = null;
  private catalogAt = 0;
  private calibrationCache: CalibrationReport | null = null;
  private calibrationAt = 0;

  constructor(private readonly opts: GatewayOptions) {
    this.sessions = new SessionStore(opts.dataDir);
    this.approvals = opts.approvals ?? new ApprovalStore(opts.dataDir);
    const localProviders = loadModelProviders(opts.dataDir)
      .filter((p) => p.local)
      .map((p) => p.id);
    seedSamplesFromSessions(join(opts.dataDir, 'sessions'), opts.dataDir, localProviders);
  }

  private openSession(
    prompt: string,
    req: GatewayRequest,
    policy: ModelPolicy,
    mode: ExecutionMode
  ): SessionRecord {
    let session: SessionRecord;
    if (req.sessionId) {
      session = this.sessions.get(req.sessionId) ?? {
        id: req.sessionId,
        title: titleFromPrompt(prompt),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        policy,
        mode,
        messages: [],
      };
    } else {
      const id = ulid('sess');
      session = {
        id,
        title: titleFromPrompt(prompt),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        policy,
        mode,
        messages: [],
      };
    }
    session.policy = policy;
    session.mode = mode;
    if (req.modelId) session.preferredModelId = req.modelId;
    if (req.agentId) session.preferredAgentId = req.agentId;
    return session;
  }

  getCalibrationReport(refresh = false): CalibrationReport {
    if (!refresh && this.calibrationCache && Date.now() - this.calibrationAt < 60_000) {
      return this.calibrationCache;
    }
    const report = buildCalibrationReport(this.opts.registry, this.opts.dataDir);
    this.calibrationCache = report;
    this.calibrationAt = Date.now();
    return report;
  }

  async getModelCatalog(refresh = false): Promise<ModelCatalog> {
    const ttl = this.opts.modelCacheMs ?? 30_000;
    if (!refresh && this.catalogCache && Date.now() - this.catalogAt < ttl) return this.catalogCache;
    const providers = this.opts.providers ?? loadModelProviders(this.opts.dataDir);
    const catalog = await probeModels(providers, this.opts.probeTimeoutMs ?? 2500);
    this.catalogCache = catalog;
    this.catalogAt = Date.now();
    return catalog;
  }

  private async executeModel(
    model: ModelInfo,
    session: SessionRecord,
    prompt: string,
    opts: { maxBudgetMb?: number; timeoutMs?: number; cwd: string }
  ): Promise<{
    content: string;
    runId: string;
    taskId: string;
    durationMs: number;
    completionTokens: number;
    tokensPerSecond: number;
    tokensEstimated: boolean;
  }> {
    const virtual = virtualAgentForModel(model);
    const spec: TaskSpec = {
      version: 1,
      title: `model:${model.name}`,
      input: { prompt },
      sideEffects: 'none',
      constraints: { ...(opts.maxBudgetMb ? { maxBudgetMb: opts.maxBudgetMb } : {}) },
    };
    const decision = routeTask(this.opts.registry.list(), spec, { load: (id) => this.opts.scheduler.loadRatio(id) });
    const task = this.opts.registry.createTask(spec, decision, 'routed');
    const run = this.opts.registry.createRun(task.id, `model:${model.providerId}`);
    const runDir = this.opts.trace.prepare(run.id, {
      taskId: task.id,
      agentId: `model:${model.providerId}`,
      title: spec.title,
      modelId: model.id,
      executionMode: 'model-inference',
    });
    this.opts.registry.updateTask(task.id, 'queued', `model:${model.providerId}`, decision);
    const slot = await this.opts.scheduler.waitForSlot(virtual, run.id);
    this.opts.registry.updateTask(task.id, 'running', `model:${model.providerId}`, decision);
    this.opts.trace.event(run.id, 'inference.started', { modelId: model.id });
    try {
      const messages = session.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .filter((m) => !m.error)
        .slice(-12)
        .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
      const providers = this.opts.providers ?? loadModelProviders(this.opts.dataDir);
      const apiKey = providers.find((p) => p.id === model.providerId)?.apiKey;
      const result = await runModelInference(model, messages, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, apiKey);
      this.opts.trace.appendLog(run.id, {
        stream: 'stdout',
        text: result.content,
        at: new Date().toISOString(),
      });
      this.opts.registry.finishRun(run.id, {
        exitCode: 0,
        durationMs: result.durationMs,
        logPath: join(runDir, 'stdout.log'),
        artifactsDir: join(runDir, 'artifacts'),
        error: undefined,
      });
      this.opts.registry.updateTask(task.id, 'succeeded', `model:${model.providerId}`, decision);
      this.opts.trace.writeMeta(run.id, {
        modelId: model.id,
        executionMode: 'model-inference',
        completionTokens: result.completionTokens,
        tokensPerSecond: result.tokensPerSecond,
        tokensEstimated: result.tokensEstimated,
      });
      this.opts.trace.event(run.id, 'inference.finished', {
        durationMs: result.durationMs,
        completionTokens: result.completionTokens,
        tokensPerSecond: result.tokensPerSecond,
      });
      return {
        content: result.content,
        runId: run.id,
        taskId: task.id,
        durationMs: result.durationMs,
        completionTokens: result.completionTokens,
        tokensPerSecond: result.tokensPerSecond,
        tokensEstimated: result.tokensEstimated,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.registry.finishRun(run.id, {
        exitCode: 1,
        durationMs: 0,
        logPath: join(runDir, 'stdout.log'),
        artifactsDir: join(runDir, 'artifacts'),
        error: message,
      });
      this.opts.registry.updateTask(task.id, 'failed', `model:${model.providerId}`, decision);
      this.opts.trace.event(run.id, 'inference.failed', { error: message });
      throw err;
    } finally {
      this.opts.scheduler.release(run.id);
    }
  }

  private async executeAgent(
    agent: AgentRecord,
    prompt: string,
    model: ModelInfo | null,
    opts: { maxBudgetMb?: number; timeoutMs?: number; cwd: string; sideEffects: SideEffects }
  ): Promise<{ content: string; runId: string; taskId: string; durationMs: number }> {
    const spec: TaskSpec = {
      version: 1,
      title: `agent:${agent.id}`,
      input: { prompt },
      sideEffects: opts.sideEffects,
      constraints: {
        ...(opts.maxBudgetMb ? { maxBudgetMb: opts.maxBudgetMb } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      },
    };
    const decision = routeTask(this.opts.registry.list(), spec, { load: (id) => this.opts.scheduler.loadRatio(id) });
    decision.selectedAgentId = agent.id;
    const task = this.opts.registry.createTask(spec, decision, 'routed');
    const run = this.opts.registry.createRun(task.id, agent.id);
    const runDir = this.opts.trace.prepare(run.id, {
      taskId: task.id,
      agentId: agent.id,
      title: spec.title,
      modelId: model?.id ?? null,
      executionMode: 'agent-dispatch',
      decision,
    });
    this.opts.registry.updateTask(task.id, 'queued', agent.id, decision);
    const slot = await this.opts.scheduler.waitForSlot(agent, run.id);
    this.opts.registry.updateTask(task.id, 'running', agent.id, decision);
    this.opts.trace.event(run.id, 'run.started', { modelId: model?.id ?? null });
    const env: Record<string, string> = {};
    if (model) {
      env.AGENTCTL_MODEL = model.name;
      env.AGENTCTL_MODEL_PROVIDER = model.providerId;
    }
    const started = Date.now();
    try {
      const result = this.opts.runAgent
        ? await this.opts.runAgent({
            agent,
            prompt,
            runId: run.id,
            cwd: opts.cwd,
            artifactsDir: join(runDir, 'artifacts'),
            timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            signal: slot.controller.signal,
            env,
            onLog: (chunk) => this.opts.trace.appendLog(run.id, chunk),
          })
        : await getAdapter(agent.adapter).run({
            runId: run.id,
            agent,
            input: prompt,
            cwd: opts.cwd,
            artifactsDir: join(runDir, 'artifacts'),
            timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            signal: slot.controller.signal,
            env,
            onLog: (chunk) => this.opts.trace.appendLog(run.id, chunk),
          });
      const durationMs =
        result.startedAt && result.endedAt
          ? Math.max(0, new Date(result.endedAt).getTime() - new Date(result.startedAt).getTime())
          : Date.now() - started;
      const content = result.stdout.trim() || result.stderr.trim() || result.error || '(agent returned no output)';
      this.opts.registry.finishRun(run.id, {
        exitCode: result.exitCode,
        durationMs,
        logPath: join(runDir, 'stdout.log'),
        artifactsDir: join(runDir, 'artifacts'),
        error: result.error,
      });
      this.opts.registry.updateTask(task.id, result.exitCode === 0 ? 'succeeded' : 'failed', agent.id, decision);
      this.opts.trace.writeMeta(run.id, { modelId: model?.id ?? null, executionMode: 'agent-dispatch' });
      this.opts.trace.event(run.id, 'run.finished', { exitCode: result.exitCode });
      return { content, runId: run.id, taskId: task.id, durationMs };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.registry.finishRun(run.id, {
        exitCode: 1,
        durationMs: Date.now() - started,
        logPath: join(runDir, 'stdout.log'),
        artifactsDir: join(runDir, 'artifacts'),
        error: message,
      });
      this.opts.registry.updateTask(task.id, 'failed', agent.id, decision);
      this.opts.trace.event(run.id, 'run.failed', { error: message });
      throw err;
    } finally {
      this.opts.scheduler.release(run.id);
    }
  }

  async submit(req: GatewayRequest): Promise<GatewayResult> {
    const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
    if (!prompt) throw new Error('prompt is required');
    if (prompt.length > MAX_PROMPT_CHARS) throw new Error('prompt too long');

    let consumedApproval: ApprovalRecord | null = null;
    if (req.approvalId) {
      consumedApproval = this.approvals.consume(req.approvalId, prompt);
      req = {
        ...consumedApproval.request,
        ...req,
        prompt,
        approvalId: undefined,
        skipApproval: true,
      };
    } else if ((req.sideEffects ?? 'none') !== 'none' && !req.skipApproval) {
      const catalog = await this.getModelCatalog();
      const preDecision = calibrateModelDecision(
        decideModel(catalog.models, {
          policy: req.policy ?? 'local-first',
          maxMemoryMb: req.maxBudgetMb ?? this.opts.scheduler.budgetMb,
        }),
        this.getCalibrationReport()
      );
      const agents = this.opts.registry.list().filter((a) => a.enabled && a.health !== 'offline');
      const mode = req.mode ?? 'auto';
      const needsAgent = detectAgentIntent(prompt);
      const execMode: 'model-inference' | 'agent-dispatch' =
        mode === 'agent' || req.agentId
          ? 'agent-dispatch'
          : mode === 'model'
            ? 'model-inference'
            : needsAgent && agents.length > 0
              ? 'agent-dispatch'
              : preDecision.selected
                ? 'model-inference'
                : agents.length > 0
                  ? 'agent-dispatch'
                  : 'model-inference';
      const approval = this.approvals.create({
        source: req.approvalSource ?? this.opts.approvalSource ?? 'ui',
        request: { ...req, prompt },
        executionMode: execMode,
        modelId: preDecision.selected?.id ?? null,
        agentId: req.agentId ?? null,
        policy: req.policy ?? 'local-first',
      });
      const session = this.openSession(prompt, req, req.policy ?? 'local-first', req.mode ?? 'auto');
      const assistant: ChatMessage = {
        id: ulid('msg'),
        role: 'assistant',
        content: `已创建审批请求 ${approval.id}（风险 ${approval.risk}，sideEffects=${approval.sideEffects}）。批准后可凭该 ID 执行，拒绝或过期则不会触发任何副作用。`,
        createdAt: new Date().toISOString(),
        approvalId: approval.id,
        modelId: preDecision.selected?.id,
        agentId: approval.agentId ?? undefined,
      };
      session.messages.push(assistant);
      session.updatedAt = assistant.createdAt;
      this.sessions.save(session);
      return {
        session,
        message: assistant,
        modelDecision: preDecision,
        agentDecision: null,
        executionMode: execMode,
        fallbackUsed: preDecision.fallbackUsed,
        approval,
        awaitingApproval: true,
      };
    }

    const mode: ExecutionMode = req.mode ?? 'auto';
    const policy: ModelPolicy = req.policy ?? 'local-first';
    const sideEffects: SideEffects = req.sideEffects ?? 'none';
    const cwd = req.cwd || process.cwd();
    const catalog = await this.getModelCatalog();
    const calibration = this.getCalibrationReport();
    const modelDecision = calibrateModelDecision(
      decideModel(catalog.models, {
        policy,
        modelId: req.modelId,
        requiredCapabilities: req.capabilities as never,
        maxMemoryMb: req.maxBudgetMb ?? this.opts.scheduler.budgetMb,
      }),
      calibration
    );
    const model = modelDecision.selected;

    const session = this.openSession(prompt, req, policy, mode);

    const userMessage: ChatMessage = {
      id: ulid('msg'),
      role: 'user',
      content: prompt,
      createdAt: new Date().toISOString(),
      modelId: model?.id,
      agentId: req.agentId,
    };
    session.messages.push(userMessage);
    this.sessions.save(session);

    const agents = this.opts.registry.list().filter((a) => a.enabled && a.health !== 'offline');
    const needsAgent = detectAgentIntent(prompt);
    const chosenAgent = agents.find(
      (a) => a.id === (req.agentId ?? session.preferredAgentId) && a.enabled && a.health !== 'offline'
    );
    if (req.agentId && !chosenAgent) throw new Error(`agent not found or unavailable: ${req.agentId}`);

    let executionMode: 'model-inference' | 'agent-dispatch';
    if (mode === 'agent' || chosenAgent) executionMode = 'agent-dispatch';
    else if (mode === 'model') executionMode = 'model-inference';
    else if (needsAgent && agents.length > 0) executionMode = 'agent-dispatch';
    else if (model) executionMode = 'model-inference';
    else if (agents.length > 0) executionMode = 'agent-dispatch';
    else executionMode = 'model-inference';

    let agentDecision: RouteDecision | null = null;
    let agent: AgentRecord | undefined;
    if (executionMode === 'agent-dispatch') {
      const spec: TaskSpec = {
        version: 1,
        title: titleFromPrompt(prompt),
        input: { prompt },
        sideEffects,
        constraints: {
          requiredCapabilities: req.capabilities,
          prefer: chosenAgent ? [chosenAgent.id] : [],
          maxBudgetMb: req.maxBudgetMb,
        },
      };
      agentDecision = calibrateRouteDecision(
        routeTask(agents, spec, { load: (id) => this.opts.scheduler.loadRatio(id) }),
        calibration
      );
      agent = chosenAgent ?? agents.find((a) => a.id === agentDecision!.selectedAgentId);
      if (!agent) {
        executionMode = 'model-inference';
        agentDecision = null;
      }
    }

    let content = '';
    let runId: string | undefined;
    let taskId: string | undefined;
    let durationMs = 0;
    let error: string | undefined;
    let completionTokens: number | undefined;
    let tokensPerSecond: number | undefined;
    let tokensEstimated: boolean | undefined;
    const started = Date.now();
    try {
      if (executionMode === 'agent-dispatch' && agent) {
        const out = await this.executeAgent(agent, prompt, model, {
          maxBudgetMb: req.maxBudgetMb,
          timeoutMs: req.timeoutMs,
          cwd,
          sideEffects,
        });
        content = out.content;
        runId = out.runId;
        taskId = out.taskId;
        durationMs = out.durationMs;
      } else if (model) {
        const out = await this.executeModel(model, session, prompt, {
          maxBudgetMb: req.maxBudgetMb,
          timeoutMs: req.timeoutMs,
          cwd,
        });
        content = out.content;
        runId = out.runId;
        taskId = out.taskId;
        durationMs = out.durationMs;
        completionTokens = out.completionTokens;
        tokensPerSecond = out.tokensPerSecond;
        tokensEstimated = out.tokensEstimated;
      } else {
        throw new Error('no local or cloud model available; configure a model provider or add an agent');
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      durationMs = Date.now() - started;
      content = `执行失败：${error}`;
    }

    const assistant: ChatMessage = {
      id: ulid('msg'),
      role: 'assistant',
      content,
      createdAt: new Date().toISOString(),
      mode: executionMode,
      modelId: model?.id,
      agentId: executionMode === 'agent-dispatch' ? agent?.id : undefined,
      runId,
      taskId,
      durationMs,
      completionTokens,
      tokensPerSecond,
      tokensEstimated,
      fallbackUsed: modelDecision.fallbackUsed,
      approvalId: consumedApproval?.id,
      error,
    };
    session.messages.push(assistant);
    session.updatedAt = new Date().toISOString();
    this.sessions.save(session);
    if (executionMode === 'model-inference' && model) {
      appendSample(
        {
          at: assistant.createdAt,
          sessionId: session.id,
          policy,
          modelId: model.id,
          providerId: model.providerId,
          local: model.local,
          fallbackUsed: modelDecision.fallbackUsed,
          executionMode,
          durationMs,
          completionTokens: completionTokens ?? 0,
          tokensPerSecond: tokensPerSecond ?? 0,
          tokensEstimated: tokensEstimated ?? true,
          error,
          promptPreview: prompt.slice(0, 80),
        },
        this.opts.dataDir
      );
    }
    return {
      session,
      message: assistant,
      modelDecision,
      agentDecision,
      executionMode,
      fallbackUsed: modelDecision.fallbackUsed,
      approval: consumedApproval,
      awaitingApproval: false,
    };
  }
}
