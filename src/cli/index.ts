#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Command } from 'commander';
import { getAdapter } from '../adapters/index.js';
import { MCP_HANDSHAKE_TIMEOUT_MS, connectMcp, renderMcpContent, type McpClient } from '../adapters/mcp.js';
import {
  CAPABILITY_VOCAB,
  DATA_DIR,
  DB_PATH,
  DEFAULT_TIMEOUT_MS,
  RUNS_DIR,
} from '../core/config.js';
import {
  AlertManager,
  clampRatio,
  loadAlertsFromJsonl,
  type SchedulerAlert,
} from '../core/alerts.js';
import {
  buildCalibrationReport,
  calibrateModelDecision,
  calibrateRouteDecision,
  saveCalibrationConfig,
} from '../core/calibration.js';
import { discoverConfig, discoverLsh, discoverPath, discoverPorts, runDiscovery } from '../core/discovery.js';
import { Gateway } from '../core/gateway.js';
import { ulid } from '../core/ids.js';
import { startMcpHttpServer, startMcpStdioServer } from '../core/mcp-server.js';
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
import { Scheduler } from '../core/scheduler.js';
import { runStressTest } from '../core/stress.js';
import { Trace } from '../core/trace.js';
import type { AgentRecord, RouteDecision, TaskSpec } from '../core/types.js';
import { startTui } from '../tui/app.js';
import type { LogStream } from '../tui/state.js';
import { emit, shorten, table } from './format.js';
import { registerAgenthubPlatform, startUiServer } from './ui.js';
import {
  buildBatchTaskSpec,
  buildPhaseSpec,
  loadBatchSpec,
  loadPlanSpec,
  loadTaskSpec,
  type TaskOverrides,
} from './spec.js';

const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  NO_AGENT: 3,
  NEED_CONFIRM: 4,
  TIMEOUT: 5,
  CANCELLED: 6,
  UPSTREAM: 7,
} as const;

const program = new Command();
let registry: Registry;
let scheduler: Scheduler;
let trace: Trace;
let gateway: Gateway;
let jsonMode = false;

function alertLogPath(): string {
  return join(dirname(trace.baseDir), 'scheduler-alerts.jsonl');
}

function appendAlertRecord(alert: SchedulerAlert): void {
  const file = alertLogPath();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(alert) + '\n', 'utf8');
}

function readAlertHistory(): SchedulerAlert[] {
  const file = alertLogPath();
  return existsSync(file) ? loadAlertsFromJsonl(readFileSync(file, 'utf8')) : [];
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseArgsOption(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('--args must be a JSON array or comma-separated string');
    return parsed.map(String);
  }
  return trimmed ? trimmed.split(',').map((s) => s.trim()) : [];
}

function resolveRunId(id: string): { runId: string; taskId?: string } {
  if (id.startsWith('run_')) return { runId: id };
  const runs = registry.listRunsByTask(id);
  if (runs.length) return { runId: runs[runs.length - 1].id, taskId: id };
  throw new Error(`unknown task or run id: ${id}`);
}

function formatAgentRow(a: AgentRecord): string[] {
  return [
    a.id,
    a.adapter,
    a.health,
    a.enabled ? 'yes' : 'no',
    a.costTier,
    String(a.memEstimateMb || '-'),
    a.capabilities.slice(0, 3).join(',') || '-',
  ];
}

function printDecision(decision: RouteDecision): void {
  const ranking = decision.ranked.filter((c) => !c.excluded);
  const excluded = decision.ranked.filter((c) => c.excluded);
  console.log(`Task: ${decision.title}`);
  console.log(
    `Required: ${decision.requiredCapabilities.join(', ') || 'any'} | Budget: ${
      decision.maxBudgetMb !== undefined ? `${decision.maxBudgetMb}MB` : 'unbounded'
    } | Side effects: see spec`
  );
  console.log('');
  if (ranking.length) {
    console.log(
      table(
        ['RANK', 'AGENT', 'ADAPTER', 'SCORE', 'REASON'],
        ranking.map((c, i) => [
          String(i + 1),
          c.agent.id,
          c.agent.adapter,
          c.score.total.toFixed(1),
          shorten(c.reasons.join(' · '), 90),
        ])
      )
    );
  } else {
    console.log('No eligible agent.');
  }
  if (excluded.length) {
    console.log('');
    console.log('EXCLUDED');
    for (const c of excluded) console.log(`  ${c.agent.id.padEnd(22)} ${c.excludeReason}`);
  }
}

interface ExecuteOutcome {
  taskId: string;
  runId: string;
  agentId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  artifacts: string[];
  logPath: string;
  error?: string;
}

async function executeTask(spec: TaskSpec, overrides: TaskOverrides = {}): Promise<ExecuteOutcome> {
  const rawDecision = routeTask(registry.list(), spec, { load: scheduler.loadRatio });
  const decision = calibrateRouteDecision(rawDecision, buildCalibrationReport(registry, DATA_DIR));

  let agent: AgentRecord | undefined;
  if (overrides.agent) {
    agent = registry.get(overrides.agent) || undefined;
    if (!agent) throw new Error(`agent not found: ${overrides.agent}`);
    decision.selectedAgentId = agent.id;
  } else {
    agent = registry.get(decision.selectedAgentId || '') || undefined;
  }
  if (!agent) throw new Error('no eligible agent found for this task');

  if (spec.sideEffects !== 'none' && !overrides.yes) {
    const err = new Error(
      `task has sideEffects=${spec.sideEffects}; pass --yes to confirm execution`
    ) as Error & { exitCode?: number };
    err.exitCode = EXIT.NEED_CONFIRM;
    throw err;
  }

  const task = registry.createTask(spec, decision, 'routed');
  const run = registry.createRun(task.id, agent.id);
  const cwd = spec.constraints?.cwd || process.cwd();
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(agent.argsJson);
  } catch {
    parsedArgs = [];
  }
  const commandArgs = Array.isArray(parsedArgs) ? parsedArgs.map(String) : [];
  const runDir = trace.prepare(run.id, {
    taskId: task.id,
    agentId: agent.id,
    title: spec.title,
    sideEffects: spec.sideEffects,
    decision,
    command: [agent.endpoint, ...commandArgs],
  });
  trace.event(run.id, 'run.created', { agentId: agent.id, cwd });

  registry.updateTask(task.id, 'queued', agent.id, decision);
  const slot = await scheduler.waitForSlot(agent, run.id);
  registry.updateTask(task.id, 'running', agent.id, decision);
  trace.event(run.id, 'run.started', { budgetMb: scheduler.budgetMb });

  const ctx = {
    runId: run.id,
    agent,
    input: spec.input.prompt || '',
    cwd,
    artifactsDir: join(runDir, 'artifacts'),
    timeoutMs: spec.constraints?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: slot.controller.signal,
    env: {},
    onLog: (chunk: { stream: 'stdout' | 'stderr' | 'system'; text: string; at: string }) =>
      trace.appendLog(run.id, chunk),
  };

  try {
    const adapter = getAdapter(agent.adapter);
    const result = await adapter.run(ctx);
    const collected = trace.collectArtifacts(run.id, cwd, spec.artifacts?.collect || []);
    const durationMs = new Date(result.endedAt).getTime() - new Date(result.startedAt).getTime();
    registry.finishRun(run.id, {
      exitCode: result.exitCode,
      durationMs,
      logPath: join(runDir, 'stdout.log'),
      artifactsDir: join(runDir, 'artifacts'),
      error: result.error,
    });
    registry.updateTask(task.id, result.exitCode === 0 ? 'succeeded' : 'failed', agent.id, decision);
    trace.writeMeta(run.id, { artifacts: collected, exitCode: result.exitCode });
    trace.event(run.id, 'run.finished', { exitCode: result.exitCode, artifacts: collected });
    return {
      taskId: task.id,
      runId: run.id,
      agentId: agent.id,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      artifacts: collected,
      logPath: join(runDir, 'stdout.log'),
      error: result.error,
    };
  } catch (err) {
    const message = (err as Error).message;
    registry.finishRun(run.id, {
      exitCode: 1,
      durationMs: 0,
      logPath: join(runDir, 'stdout.log'),
      artifactsDir: join(runDir, 'artifacts'),
      error: message,
    });
    registry.updateTask(task.id, 'failed', agent.id, decision);
    trace.event(run.id, 'run.failed', { error: message });
    throw err;
  } finally {
    scheduler.release(run.id);
  }
}

program
  .name('agentctl')
  .description('Local Agent Control Plane: discover, route and dispatch local agents')
  .version('0.1.0')
  .option('--json', 'emit machine-readable JSON')
  .option('--data-dir <dir>', 'override data directory')
  .option('--max-concurrency <n>', 'global max concurrent runs', Number)
  .option('--mem-budget <mb>', 'global memory budget in MB', Number)
  .option('--min-free <mb>', 'minimum free physical memory to reserve in MB', Number)
  .option('--wait-timeout <ms>', 'resource slot wait timeout in ms', Number)
  .option('--warn-ratio <r>', 'pressure warning ratio (0..1)', Number)
  .option('--critical-ratio <r>', 'pressure critical ratio (0..1)', Number)
  .hook('preAction', (thisCommand) => {
    const opts = thisCommand.opts();
    jsonMode = !!opts.json;
    const dataDir = opts.dataDir ? resolve(opts.dataDir) : undefined;
    const resolvedDataDir = dataDir ?? DATA_DIR;
    registry = new Registry(join(resolvedDataDir, 'registry.db'));
    trace = new Trace(join(resolvedDataDir, 'runs'));
    const alertThresholds = {
      ...(opts.warnRatio !== undefined ? { warnRatio: clampRatio(opts.warnRatio, 0.75) } : {}),
      ...(opts.criticalRatio !== undefined ? { criticalRatio: clampRatio(opts.criticalRatio, 0.9) } : {}),
    };
    const alerts = new AlertManager({
      thresholds: alertThresholds,
      sink: appendAlertRecord,
    });
    scheduler = new Scheduler({
      ...(opts.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
      ...(opts.memBudget !== undefined ? { budgetMb: opts.memBudget } : {}),
      ...(opts.minFree !== undefined ? { minFreeMemMb: opts.minFree } : {}),
      ...(opts.waitTimeout !== undefined ? { waitTimeoutMs: opts.waitTimeout } : {}),
      alerts,
    });
    gateway = new Gateway({
      registry,
      scheduler,
      trace,
      dataDir: resolvedDataDir,
    });
  });

program
  .command('scan')
  .description('Discover local CLI agents, MCP configs and known HTTP services')
  .option('--probe', 'actively probe CLI versions and HTTP health')
  .option('--prune', 'mark stale auto-discovered agents offline')
  .option('--lsh <path>', 'import LSH probe snapshot read-only')
  .option('--dry-run', 'show candidates without writing to registry')
  .action(async (opts) => {
    if (opts.dryRun) {
      const [paths, ports] = await Promise.all([discoverPath(!!opts.probe), discoverPorts()]);
      const candidates = [...paths, ...discoverConfig(), ...ports];
      emit(
        candidates,
        jsonMode,
        () =>
          console.log(
            table(
              ['ID', 'ADAPTER', 'HEALTH', 'ENDPOINT'],
              candidates.map((c) => [c.id, c.adapter, c.health || 'unknown', shorten(c.endpoint, 60)])
            )
          )
      );
      return;
    }
    const result = await runDiscovery(registry, {
      probe: !!opts.probe,
      prune: !!opts.prune,
      lshPath: opts.lsh,
    });
    emit(
      result,
      jsonMode,
      () => {
        console.log(
          `Scan complete: +${result.diff.added.length} added, ~${result.diff.changed.length} changed, =${result.diff.unchanged.length} unchanged`
        );
        if (result.diff.added.length) console.log(`  added:    ${result.diff.added.join(', ')}`);
        if (result.diff.changed.length) console.log(`  changed:  ${result.diff.changed.join(', ')}`);
        if (result.diff.disabled.length) console.log(`  disabled: ${result.diff.disabled.join(', ')}`);
        if (result.pruned.length) console.log(`  pruned:   ${result.pruned.join(', ')}`);
        if (result.lshImported) console.log(`  LSH snapshot imported: ${opts.lsh}`);
      }
    );
  });

program
  .command('status')
  .description('Show registry summary or one agent detail')
  .argument('[agent]', 'agent id')
  .action((id) => {
    if (id) {
      const agent = registry.get(id);
      if (!agent) {
        console.error(`agent not found: ${id}`);
        process.exitCode = EXIT.NO_AGENT;
        return;
      }
      const probes = (
        registry.db
          .prepare('SELECT checked_at, latency_ms, status, detail_json FROM agent_probes WHERE agent_id = ? ORDER BY checked_at DESC LIMIT 5')
          .all(id) as Array<{ checked_at: string; latency_ms: number; status: string; detail_json: string | null }>
      ).map((p) => ({
        checkedAt: p.checked_at,
        latencyMs: p.latency_ms,
        status: p.status,
        detail: p.detail_json ? JSON.parse(p.detail_json) : null,
      }));
      const runs = registry.listRuns().filter((r) => r.agentId === id).slice(0, 5);
      emit(
        { agent, probes, runs },
        jsonMode,
        () => {
          console.log(table(['FIELD', 'VALUE'], Object.entries(agent).map(([k, v]) => [k, String(v)])));
          console.log('');
          console.log('Capabilities:', agent.capabilities.join(', ') || '-');
          console.log('Args:', agent.argsJson);
          console.log('Recent probes:', probes.length);
          console.log('Recent runs:', runs.length);
        }
      );
      return;
    }
    const agents = registry.list();
    const counts = agents.reduce<Record<string, number>>((acc, a) => {
      acc[a.health] = (acc[a.health] || 0) + 1;
      return acc;
    }, {});
    emit(
      { counts, total: agents.length, budgetMb: scheduler.budgetMb, scheduler: scheduler.stats(), agents },
      jsonMode,
      () => {
        console.log(
          `Total ${agents.length} | online ${counts.online || 0} | offline ${counts.offline || 0} | disabled ${counts.disabled || 0} | unknown ${counts.unknown || 0} | degraded ${counts.degraded || 0}`
        );
        const stats = scheduler.stats();
        console.log(
          `Scheduler: budget ${stats.budgetMb}MB | free ${stats.freeMemMb}MB | reserved ${stats.minFreeMemMb}MB | concurrency ${stats.maxConcurrency} | active ${stats.activeCount} | queued ${stats.waiters} | peak ${stats.peakActiveCount}/${stats.peakUsedMemMb}MB`
        );
        console.log(
          `Pressure: ${stats.pressure} (${(stats.pressureScore * 100).toFixed(0)}%) | rejections ${stats.rejections} | timeouts ${stats.timeouts} | alerts ${stats.alerts.total} (${stats.alerts.warning} warn / ${stats.alerts.critical} critical)`
        );
        console.log('');
        console.log(
          table(
            ['ID', 'ADAPTER', 'HEALTH', 'ENABLED', 'COST', 'MEM_MB', 'CAPABILITIES'],
            agents.map(formatAgentRow)
          )
        );
      }
    );
  });

const agentCmd = program.command('agent').description('Manage registry entries');

agentCmd
  .command('list')
  .description('List registered agents')
  .option('--adapter <kind>', 'filter by adapter')
  .option('--health <status>', 'filter by health')
  .option('--capability <cap>', 'filter by capability')
  .action((opts) => {
    const agents = registry.list({
      adapter: opts.adapter,
      health: opts.health,
      capability: opts.capability,
    });
    emit(
      agents,
      jsonMode,
      () =>
        console.log(
          table(
            ['ID', 'ADAPTER', 'HEALTH', 'ENABLED', 'COST', 'MEM_MB', 'CAPABILITIES'],
            agents.map(formatAgentRow)
          )
        )
    );
  });

agentCmd
  .command('show <id>')
  .description('Show one agent')
  .action((id) => {
    const agent = registry.get(id);
    if (!agent) {
      console.error(`agent not found: ${id}`);
      process.exitCode = EXIT.NO_AGENT;
      return;
    }
    emit(agent, jsonMode, () =>
      console.log(table(['FIELD', 'VALUE'], Object.entries(agent).map(([k, v]) => [k, String(v)])))
    );
  });

agentCmd
  .command('add <id>')
  .description('Register a manual agent entry')
  .requiredOption('--adapter <kind>', 'stdio | http | mcp')
  .requiredOption('--endpoint <endpoint>', 'command path, base URL or MCP launch command')
  .option('--display-name <name>')
  .option('--capability <cap>', 'repeatable capability tag', collect, [])
  .option('--args <args>', 'JSON array or comma-separated args')
  .option('--mem <mb>', 'estimated peak memory in MB', Number)
  .option('--concurrency <n>', 'max concurrent runs', Number)
  .option('--cost <tier>', 'local | free | paid | unknown')
  .option('--priority <n>', 'routing priority (lower is preferred)', Number)
  .option('--notes <text>')
  .action(async (id, opts) => {
    const outcome = registry.upsert({
      id,
      displayName: opts.displayName,
      adapter: opts.adapter as AgentRecord['adapter'],
      source: 'manual',
      endpoint: opts.endpoint,
      args: parseArgsOption(opts.args),
      capabilities: opts.capability,
      health: 'unknown',
      memEstimateMb: opts.mem,
      maxConcurrency: opts.concurrency,
      costTier: opts.cost as AgentRecord['costTier'] | undefined,
      priority: opts.priority,
      notes: opts.notes,
    });
    try {
      const probe = await getAdapter(outcome.agent.adapter).probe(outcome.agent);
      registry.recordProbe(id, probe.status, probe.latencyMs, probe.detail);
    } catch (err) {
      registry.recordProbe(id, 'offline', 0, { reason: (err as Error).message });
    }
    const agent = registry.get(id);
    emit({ action: outcome.action, agent }, jsonMode, () =>
      console.log(`${outcome.action}: ${id} (${agent?.health})`)
    );
  });

agentCmd
  .command('edit <id>')
  .description('Edit an agent entry')
  .option('--endpoint <endpoint>')
  .option('--args <args>', 'JSON array or comma-separated args')
  .option('--capability <cap>', 'replace capability list (repeatable)', collect, [])
  .option('--mem <mb>', 'estimated peak memory in MB', Number)
  .option('--concurrency <n>', 'max concurrent runs', Number)
  .option('--cost <tier>')
  .option('--priority <n>', 'routing priority', Number)
  .option('--notes <text>')
  .action(async (id, opts) => {
    const existing = registry.get(id);
    if (!existing) {
      console.error(`agent not found: ${id}`);
      process.exitCode = EXIT.NO_AGENT;
      return;
    }
    const args = parseArgsOption(opts.args);
    const updated = registry.update(id, {
      endpoint: opts.endpoint ?? existing.endpoint,
      argsJson: args !== undefined ? JSON.stringify(args) : existing.argsJson,
      capabilities: opts.capability.length ? opts.capability : existing.capabilities,
      memEstimateMb: opts.mem ?? existing.memEstimateMb,
      maxConcurrency: opts.concurrency ?? existing.maxConcurrency,
      costTier: (opts.cost ?? existing.costTier) as AgentRecord['costTier'],
      priority: opts.priority ?? existing.priority,
      notes: opts.notes ?? existing.notes,
    });
    if (updated) {
      try {
        const probe = await getAdapter(updated.adapter).probe(updated);
        registry.recordProbe(id, probe.status, probe.latencyMs, probe.detail);
      } catch (err) {
        registry.recordProbe(id, 'offline', 0, { reason: (err as Error).message });
      }
    }
    emit(registry.get(id), jsonMode, () => console.log(`updated: ${id} (${registry.get(id)?.health})`));
  });

for (const [name, enabled] of [['enable', true], ['disable', false]] as const) {
  agentCmd
    .command(name)
    .description(`${enabled ? 'Enable' : 'Disable'} an agent`)
    .argument('<id>')
    .action((id) => {
      const agent = registry.setEnabled(id, enabled);
      if (!agent) {
        console.error(`agent not found: ${id}`);
        process.exitCode = EXIT.NO_AGENT;
        return;
      }
      emit(agent, jsonMode, () => console.log(`${name}d: ${id}`));
    });
}

agentCmd
  .command('remove <id>')
  .description('Remove an agent from registry')
  .action((id) => {
    const ok = registry.remove(id);
    if (!ok) {
      console.error(`agent not found: ${id}`);
      process.exitCode = EXIT.NO_AGENT;
      return;
    }
    emit({ removed: id }, jsonMode, () => console.log(`removed: ${id}`));
  });

program
  .command('capabilities')
  .description('List capability vocabulary or capabilities of one agent')
  .argument('[agent]')
  .action((id) => {
    if (id) {
      const agent = registry.get(id);
      if (!agent) {
        console.error(`agent not found: ${id}`);
        process.exitCode = EXIT.NO_AGENT;
        return;
      }
      emit(agent.capabilities, jsonMode, () => console.log(agent.capabilities.join('\n')));
      return;
    }
    const agents = registry.list();
    const data = CAPABILITY_VOCAB.map((cap) => ({
      capability: cap,
      agents: agents.filter((a) => a.capabilities.includes(cap)).map((a) => a.id),
    }));
    emit(data, jsonMode, () =>
      console.log(table(['CAPABILITY', 'COUNT', 'AGENTS'], data.map((d) => [d.capability, String(d.agents.length), d.agents.slice(0, 5).join(', ')])))
    );
  });

const mcpCmd = program.command('mcp').description('Inspect and invoke MCP servers (tools/list, tools/call)');

mcpCmd
  .command('tools <agent>')
  .description('List tools exposed by an MCP server and cache the result in probe history')
  .option('--timeout <ms>', 'handshake / request timeout in ms', Number, 15_000)
  .action(async (id, opts) => {
    const agent = registry.get(id);
    if (!agent) {
      console.error(`agent not found: ${id}`);
      process.exitCode = EXIT.NO_AGENT;
      return;
    }
    const started = Date.now();
    let client: McpClient | undefined;
    try {
      client = await connectMcp(agent, { timeoutMs: opts.timeout });
      const tools = await client.listTools(opts.timeout);
      const transport = client.info.transport;
      registry.recordProbe(id, 'online', Date.now() - started, {
        protocolVersion: client.info.protocolVersion,
        serverInfo: client.info.serverInfo,
        transport,
        toolCount: tools.length,
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      });
      emit(tools, jsonMode, () => {
        console.log(`MCP: ${id} | transport: ${transport} | tools: ${tools.length}`);
        if (tools.length) {
          console.log(
            table(
              ['NAME', 'DESCRIPTION'],
              tools.map((t) => [t.name, shorten(t.description || '', 100)])
            )
          );
        }
      });
    } catch (err) {
      const message = (err as Error).message;
      registry.recordProbe(id, 'offline', Date.now() - started, { reason: message });
      if (jsonMode) console.log(JSON.stringify({ error: message }, null, 2));
      else console.error(`mcp tools failed: ${message}`);
      process.exitCode = EXIT.UPSTREAM;
    } finally {
      await client?.close().catch(() => {});
    }
  });

mcpCmd
  .command('call <agent> <tool>')
  .description('Call a tool on an MCP server')
  .option('--args <json>', 'arguments JSON object')
  .option('--timeout <ms>', 'request timeout in ms', Number, 60_000)
  .action(async (id, tool, opts) => {
    const agent = registry.get(id);
    if (!agent) {
      console.error(`agent not found: ${id}`);
      process.exitCode = EXIT.NO_AGENT;
      return;
    }
    let args: Record<string, unknown> = {};
    if (opts.args) {
      try {
        const parsed = JSON.parse(opts.args);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('arguments must be a JSON object');
        }
        args = parsed as Record<string, unknown>;
      } catch (err) {
        console.error(`invalid --args: ${(err as Error).message}`);
        process.exitCode = EXIT.USAGE;
        return;
      }
    }
    let client: McpClient | undefined;
    try {
      client = await connectMcp(agent, { timeoutMs: Math.min(MCP_HANDSHAKE_TIMEOUT_MS, opts.timeout) });
      const result = await client.callTool(tool, args, opts.timeout);
      const text = renderMcpContent(result.content);
      emit({ tool, isError: !!result.isError, text, content: result.content }, jsonMode, () => {
        console.log(`Tool: ${tool}${result.isError ? ' (isError)' : ''}`);
        console.log(text || '(no content)');
      });
      if (result.isError) process.exitCode = EXIT.UPSTREAM;
    } catch (err) {
      const message = (err as Error).message;
      if (jsonMode) console.log(JSON.stringify({ error: message }, null, 2));
      else console.error(`mcp call failed: ${message}`);
      process.exitCode = EXIT.UPSTREAM;
    } finally {
      await client?.close().catch(() => {});
    }
  });

mcpCmd
  .command('serve')
  .description('Expose agentctl itself as an MCP server (stdio or loopback Streamable HTTP)')
  .option('--transport <stdio|http>', 'transport', 'stdio')
  .option('--port <n>', 'HTTP port (loopback only)', Number, 4174)
  .option('--host <host>', 'HTTP host (loopback only)', '127.0.0.1')
  .action(async (opts) => {
    const deps = { gateway, registry, scheduler, dataDir: DATA_DIR };
    if (opts.transport === 'stdio') {
      const server = startMcpStdioServer(deps);
      await new Promise<void>((resolve) => {
        process.stdin.on('close', () => {
          server.close();
          resolve();
        });
      });
      return;
    }
    if (opts.transport !== 'http') {
      console.error(`invalid transport: ${opts.transport} (expected stdio or http)`);
      process.exitCode = EXIT.USAGE;
      return;
    }
    try {
      const handle = await startMcpHttpServer(deps, { port: opts.port, host: opts.host });
      console.log(`agentctl MCP server listening on ${handle.url}`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          void handle.close().then(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    } catch (err) {
      console.error(`mcp serve failed: ${(err as Error).message}`);
      process.exitCode = EXIT.USAGE;
    }
  });

program
  .command('route')
  .description('Dry-run routing decision for a task spec or natural language prompt')
  .argument('<task>', 'task.yaml path or natural language prompt')
  .option('--prefer <id>', 'soft preference (repeatable)', collect, [])
  .option('--exclude <id>', 'hard exclusion (repeatable)', collect, [])
  .option('--capability <cap>', 'required capability (repeatable)', collect, [])
  .option('--budget <mb>', 'max estimated memory in MB', Number)
  .action((task, opts) => {
    const spec = loadTaskSpec(task, {
      prefer: opts.prefer,
      exclude: opts.exclude,
      capability: opts.capability,
      budget: opts.budget,
    });
    const decision = routeTask(registry.list(), spec, { load: scheduler.loadRatio });
    emit(decision, jsonMode, () => printDecision(decision));
    if (!decision.selectedAgentId) process.exitCode = EXIT.NO_AGENT;
  });

program
  .command('run')
  .description('Route and dispatch a task to a local agent')
  .argument('<task>', 'task.yaml path or natural language prompt')
  .option('--agent <id>', 'skip routing and use this agent')
  .option('--yes', 'confirm tasks with side effects')
  .option('--cwd <dir>', 'working directory')
  .option('--timeout <ms>', 'timeout in milliseconds', Number)
  .option('--prefer <id>', 'soft preference (repeatable)', collect, [])
  .option('--exclude <id>', 'hard exclusion (repeatable)', collect, [])
  .option('--capability <cap>', 'required capability (repeatable)', collect, [])
  .option('--budget <mb>', 'max estimated memory in MB', Number)
  .action(async (task, opts) => {
    try {
      const spec = loadTaskSpec(task, {
        cwd: opts.cwd,
        prefer: opts.prefer,
        exclude: opts.exclude,
        capability: opts.capability,
        budget: opts.budget,
        timeout: opts.timeout,
        agent: opts.agent,
        yes: opts.yes,
      });
      const outcome = await executeTask(spec, { agent: opts.agent, yes: !!opts.yes });
      emit(outcome, jsonMode, () => {
        console.log(`Task:   ${outcome.taskId}`);
        console.log(`Run:    ${outcome.runId}`);
        console.log(`Agent:  ${outcome.agentId}`);
        console.log(`Status: exit ${outcome.exitCode}${outcome.error ? ` (${outcome.error})` : ''}`);
        console.log(`Log:    ${outcome.logPath}`);
        if (outcome.artifacts.length) console.log(`Artifacts: ${outcome.artifacts.join(', ')}`);
        if (outcome.stdout) console.log('--- stdout ---\n' + shorten(outcome.stdout, 4000));
        if (outcome.stderr) console.log('--- stderr ---\n' + shorten(outcome.stderr, 2000));
      });
      if (outcome.exitCode !== 0) process.exitCode = outcome.error?.includes('timeout') ? EXIT.TIMEOUT : EXIT.UPSTREAM;
    } catch (err) {
      const code = (err as Error & { exitCode?: number }).exitCode;
      if (!jsonMode) console.error(`error: ${(err as Error).message}`);
      else console.log(JSON.stringify({ error: (err as Error).message }, null, 2));
      process.exitCode = code ?? EXIT.ERROR;
    }
  });

interface PlanPhaseResult {
  index: number;
  title: string;
  taskId?: string;
  runId?: string;
  agentId?: string;
  exitCode?: number;
  artifacts: string[];
  error?: string;
}

program
  .command('dispatch')
  .description('Execute a linear multi-phase plan')
  .argument('<plan.yaml>')
  .option('--yes', 'confirm tasks with side effects')
  .option('--dry-run', 'validate plan without executing')
  .action(async (planPath, opts) => {
    let plan;
    try {
      plan = loadPlanSpec(planPath);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      process.exitCode = EXIT.USAGE;
      return;
    }
    const planId = ulid('plan');
    if (opts.dryRun) {
      emit({ planId, dryRun: true, ...plan }, jsonMode, () => {
        console.log(`Plan: ${plan.title} (${plan.phases.length} phases)`);
        console.log(
          table(
            ['PHASE', 'TITLE', 'AGENT', 'CAPABILITIES', 'SIDE_EFFECTS', 'PASS_OUTPUT'],
            plan.phases.map((p, i) => [
              String(i + 1),
              shorten(p.title || p.task, 40),
              p.agent || 'auto',
              (p.capability || []).join(',') || '-',
              p.sideEffects || 'none',
              p.passOutput ? 'yes' : 'no',
            ])
          )
        );
      });
      return;
    }

    let prevOutput = '';
    const phaseResults: PlanPhaseResult[] = [];
    let status = 'succeeded';
    let summaryPath = '';
    const writeSummary = () => {
      summaryPath = trace.writePlanSummary(planId, {
        title: plan.title,
        planPath: resolve(planPath),
        status,
        phases: phaseResults,
      });
    };

    try {
      for (let i = 0; i < plan.phases.length; i++) {
        const phase = plan.phases[i];
        const spec = buildPhaseSpec(phase, prevOutput);
        const outcome = await executeTask(spec, { agent: phase.agent, yes: !!opts.yes });
        phaseResults.push({
          index: i + 1,
          title: spec.title,
          taskId: outcome.taskId,
          runId: outcome.runId,
          agentId: outcome.agentId,
          exitCode: outcome.exitCode,
          artifacts: outcome.artifacts,
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        prevOutput = outcome.stdout;
        if (!jsonMode) {
          console.log(`[${i + 1}/${plan.phases.length}] ${outcome.agentId} -> exit ${outcome.exitCode} (${outcome.runId})`);
        }
        if (outcome.exitCode !== 0) {
          status = 'failed';
          process.exitCode = outcome.error?.includes('timeout') ? EXIT.TIMEOUT : EXIT.UPSTREAM;
          break;
        }
      }
    } catch (err) {
      status = 'failed';
      const message = (err as Error).message;
      phaseResults.push({
        index: phaseResults.length + 1,
        title: plan.phases[phaseResults.length]?.title || '',
        artifacts: [],
        error: message,
      });
      const code = (err as Error & { exitCode?: number }).exitCode;
      process.exitCode = code ?? EXIT.ERROR;
      if (!jsonMode) console.error(`error: ${message}`);
    } finally {
      writeSummary();
    }

    emit(
      {
        planId,
        title: plan.title,
        status,
        completed: phaseResults.filter((p) => p.exitCode === 0).length,
        total: plan.phases.length,
        phases: phaseResults,
        summaryPath,
      },
      jsonMode,
      () => {
        console.log(`Plan: ${planId} | ${status} | ${phaseResults.length}/${plan.phases.length} phases`);
        console.log(`Summary: ${summaryPath}`);
      }
    );
  });

interface BatchTaskResult {
  index: number;
  title: string;
  status: 'succeeded' | 'failed' | 'skipped';
  taskId?: string;
  runId?: string;
  agentId?: string;
  exitCode?: number;
  artifacts: string[];
  durationMs: number;
  error?: string;
}

program
  .command('batch')
  .description('Execute multiple tasks concurrently under resource budget')
  .argument('<batch.yaml>')
  .option('--yes', 'confirm tasks with side effects')
  .option('--dry-run', 'validate batch without executing')
  .option('--fail-fast', 'cancel remaining tasks on first failure')
  .action(async (batchPath, opts) => {
    let batch;
    try {
      batch = loadBatchSpec(batchPath);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      process.exitCode = EXIT.USAGE;
      return;
    }
    const base = scheduler.stats();
    const batchScheduler = new Scheduler({
      budgetMb: opts.memBudget ?? batch.memBudgetMb ?? base.budgetMb,
      maxConcurrency: opts.maxConcurrency ?? batch.concurrency ?? base.maxConcurrency,
      minFreeMemMb: opts.minFree ?? batch.minFreeMemMb ?? base.minFreeMemMb,
      waitTimeoutMs: opts.waitTimeout ?? batch.waitTimeoutMs ?? base.waitTimeoutMs,
    });
    const failFast = !!opts.failFast || !!batch.failFast;

    let specs;
    try {
      specs = batch.tasks.map(buildBatchTaskSpec);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      process.exitCode = EXIT.USAGE;
      return;
    }

    const guarded = specs.find((s) => s.sideEffects !== 'none' && !opts.yes);
    if (guarded) {
      const msg = `batch task "${guarded.title}" has sideEffects=${guarded.sideEffects}; pass --yes to confirm execution`;
      if (!jsonMode) console.error(`error: ${msg}`);
      else console.log(JSON.stringify({ error: msg }, null, 2));
      process.exitCode = EXIT.NEED_CONFIRM;
      return;
    }

    const batchId = ulid('batch');
    if (opts.dryRun) {
      emit(
        {
          batchId,
          dryRun: true,
          title: batch.title || shorten(batchPath, 60),
          scheduler: batchScheduler.stats(),
          failFast,
          tasks: specs.map((s, i) => ({ index: i + 1, title: s.title, sideEffects: s.sideEffects })),
        },
        jsonMode,
        () => {
          console.log(`Batch: ${batch.title || batchPath} (${specs.length} tasks)`);
          console.log(
            `Scheduler: budget ${batchScheduler.budgetMb}MB | concurrency ${batchScheduler.maxConcurrency} | reserved ${batchScheduler.minFreeMemMb}MB | wait ${batchScheduler.waitTimeoutMs}ms`
          );
          console.log(
            table(
              ['TASK', 'TITLE', 'SIDE_EFFECTS'],
              specs.map((s, i) => [String(i + 1), shorten(s.title, 60), s.sideEffects])
            )
          );
        }
      );
      return;
    }

    const previousScheduler = scheduler;
    scheduler = batchScheduler;
    const results: BatchTaskResult[] = new Array(specs.length);
    let cancelled = false;
    try {
      await Promise.all(
        specs.map(async (spec, i) => {
          if (cancelled) {
            results[i] = { index: i + 1, title: spec.title, status: 'skipped', artifacts: [], durationMs: 0 };
            return;
          }
          const started = Date.now();
          try {
            const outcome = await executeTask(spec, { yes: !!opts.yes });
            const wasCancelled = cancelled && outcome.error === 'cancelled';
            results[i] = {
              index: i + 1,
              title: spec.title,
              status: wasCancelled ? 'skipped' : outcome.exitCode === 0 ? 'succeeded' : 'failed',
              taskId: outcome.taskId,
              runId: outcome.runId,
              agentId: outcome.agentId,
              exitCode: outcome.exitCode,
              artifacts: outcome.artifacts,
              durationMs: Date.now() - started,
              ...(wasCancelled || !outcome.error ? {} : { error: outcome.error }),
            };
            if (!wasCancelled && outcome.exitCode !== 0 && failFast) {
              cancelled = true;
              for (const slot of batchScheduler.activeSlots) batchScheduler.cancel(slot.runId);
            }
          } catch (err) {
            const message = (err as Error).message;
            const wasCancelled = cancelled && /cancelled/i.test(message);
            results[i] = {
              index: i + 1,
              title: spec.title,
              status: wasCancelled ? 'skipped' : 'failed',
              artifacts: [],
              durationMs: Date.now() - started,
              ...(wasCancelled ? {} : { error: message }),
            };
            if (failFast && !wasCancelled) {
              cancelled = true;
              for (const slot of batchScheduler.activeSlots) batchScheduler.cancel(slot.runId);
            }
          }
        })
      );
    } finally {
      scheduler = previousScheduler;
    }

    const status = results.every((r) => r.status === 'succeeded') ? 'succeeded' : 'failed';
    if (status === 'failed') {
      process.exitCode = results.some((r) => r.error?.includes('timed out'))
        ? EXIT.TIMEOUT
        : EXIT.UPSTREAM;
    }
    const summaryPath = join(dirname(trace.baseDir), 'batches', `${batchId}.json`);
    mkdirSync(dirname(summaryPath), { recursive: true });
    const summary = {
      batchId,
      title: batch.title || shorten(batchPath, 60),
      status,
      failFast,
      scheduler: batchScheduler.stats(),
      tasks: results,
      summaryPath,
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    emit(summary, jsonMode, () => {
      console.log(`Batch: ${batchId} | ${status} | ${results.filter((r) => r.status === 'succeeded').length}/${results.length} tasks`);
      console.log(
        table(
          ['TASK', 'STATUS', 'AGENT', 'EXIT', 'MS', 'RUN'],
          results.map((r) => [
            String(r.index),
            r.status,
            r.agentId || '-',
            r.exitCode === undefined ? '-' : String(r.exitCode),
            String(r.durationMs),
            r.runId || '-',
          ])
        )
      );
      const s = batchScheduler.stats();
      console.log(
        `Peak concurrency: ${s.peakActiveCount}/${s.maxConcurrency} | peak memory: ${s.peakUsedMemMb}/${s.budgetMb}MB | queued: ${s.waiters}`
      );
      console.log(`Summary: ${summaryPath}`);
    });
  });

program
  .command('logs')
  .description('Show logs for a task or run id')
  .argument('<id>')
  .option('--stream <name>', 'stdout | stderr | timeline')
  .option('--follow', 'poll for new output')
  .option('--tui', 'open the interactive log viewer')
  .action(async (id, opts) => {
    const { runId } = resolveRunId(id);
    const stream = (opts.stream || 'stdout') as LogStream;
    if (opts.tui) {
      await startTui({ trace, registry, initialRunId: runId, stream });
      return;
    }
    const read = () => trace.readLog(runId, stream) ?? '';
    if (opts.follow) {
      let last = '';
      const print = () => {
        const current = read();
        if (current.length > last.length) {
          process.stdout.write(current.slice(last.length));
          last = current;
        }
      };
      print();
      const timer = setInterval(print, 500);
      process.on('SIGINT', () => {
        clearInterval(timer);
        process.exit(0);
      });
      return;
    }
    const content = read();
    if (!content) {
      console.error(`no ${stream} log for ${runId}`);
      process.exitCode = EXIT.ERROR;
      return;
    }
    process.stdout.write(content);
  });

program
  .command('tui')
  .description('Interactive TUI log viewer for recent runs (static snapshot when not a TTY)')
  .argument('[id]', 'task or run id to focus')
  .option('--stream <name>', 'stdout | stderr | timeline', 'stdout')
  .option('--width <n>', 'override terminal width', Number)
  .option('--height <n>', 'override terminal height', Number)
  .option('--poll <ms>', 'refresh interval in ms', Number)
  .action(async (id, opts) => {
    let initialRunId: string | undefined;
    if (id) {
      try {
        initialRunId = resolveRunId(id).runId;
      } catch (err) {
        console.error(`error: ${(err as Error).message}`);
        process.exitCode = EXIT.USAGE;
        return;
      }
    }
    const stream = opts.stream as LogStream;
    if (!['stdout', 'stderr', 'timeline'].includes(stream)) {
      console.error(`error: invalid stream "${stream}" (expected stdout | stderr | timeline)`);
      process.exitCode = EXIT.USAGE;
      return;
    }
    await startTui({
      trace,
      registry,
      initialRunId,
      stream,
      ...(opts.width !== undefined ? { width: opts.width } : {}),
      ...(opts.height !== undefined ? { height: opts.height } : {}),
      ...(opts.poll !== undefined ? { pollMs: opts.poll } : {}),
    });
  });

program
  .command('history')
  .description('Show recent runs')
  .option('--limit <n>', 'max rows', Number, 20)
  .action((opts) => {
    const runs = registry.listRuns(opts.limit);
    emit(
      runs,
      jsonMode,
      () =>
        console.log(
          table(
            ['RUN', 'TASK', 'AGENT', 'EXIT', 'DURATION_MS', 'STARTED_AT'],
            runs.map((r) => [r.id, r.taskId, r.agentId, String(r.exitCode ?? '-'), String(r.durationMs ?? '-'), r.startedAt])
          )
        )
    );
  });

program
  .command('artifacts')
  .description('List artifacts of a task or run')
  .argument('<id>')
  .action((id) => {
    const { runId } = resolveRunId(id);
    const artifacts = trace.listArtifacts(runId);
    emit(artifacts, jsonMode, () => console.log(artifacts.length ? artifacts.join('\n') : '(none)'));
  });

const schedulerCmd = program.command('scheduler').description('Inspect scheduler pressure, alerts and run stress tests');

function showSchedulerStatus(): void {
  const stats = scheduler.stats();
  const alerts = readAlertHistory();
  emit(
    { scheduler: stats, recentAlerts: alerts.slice(-10).reverse(), alertLog: alertLogPath() },
    jsonMode,
    () => {
      console.log(
        `Pressure: ${stats.pressure} | score ${(stats.pressureScore * 100).toFixed(0)}% | concurrency ${(stats.concurrencyRatio * 100).toFixed(0)}% (${stats.activeCount}/${stats.maxConcurrency}) | budget ${(stats.budgetRatio * 100).toFixed(0)}% (${stats.usedMemMb}/${stats.budgetMb}MB)`
      );
      console.log(
        `Limits: budget ${stats.budgetMb}MB | free ${stats.freeMemMb}MB | min-free ${stats.minFreeMemMb}MB | wait-timeout ${stats.waitTimeoutMs}ms`
      );
      console.log(
        `Queue: ${stats.waiters} waiting | peak ${stats.peakWaiters} | acquired ${stats.totalAcquired} | rejections ${stats.rejections} | timeouts ${stats.timeouts} | avg wait ${stats.avgWaitMs}ms`
      );
      console.log(
        `Peaks: concurrency ${stats.peakActiveCount}/${stats.maxConcurrency} | memory ${stats.peakUsedMemMb}/${stats.budgetMb}MB | alerts ${stats.alerts.total} (${stats.alerts.warning} warn / ${stats.alerts.critical} critical)`
      );
      if (stats.pressureReasons.length) console.log(`Reasons: ${stats.pressureReasons.join('; ')}`);
      console.log(`Alert log: ${alertLogPath()}`);
    }
  );
}

schedulerCmd.action(showSchedulerStatus);
schedulerCmd
  .command('status')
  .description('Show scheduler pressure metrics and thresholds')
  .action(showSchedulerStatus);

schedulerCmd
  .command('alerts')
  .description('List persisted scheduler alerts')
  .option('--limit <n>', 'max rows', Number, 20)
  .option('--clear', 'clear persisted alert history')
  .action((opts) => {
    const file = alertLogPath();
    if (opts.clear) {
      if (existsSync(file)) rmSync(file);
      emit({ cleared: true }, jsonMode, () => console.log('Alert history cleared'));
      return;
    }
    const all = readAlertHistory();
    const items = all.slice(-Math.max(0, opts.limit)).reverse();
    emit({ total: all.length, shown: items.length, alerts: items }, jsonMode, () => {
      if (!items.length) {
        console.log('(no alerts)');
        return;
      }
      console.log(
        table(
          ['TIME', 'LEVEL', 'CODE', 'MESSAGE'],
          items.map((a) => [a.at, a.level, a.code, shorten(a.message, 80)])
        )
      );
    });
  });

schedulerCmd
  .command('stress')
  .description('Run a deterministic synthetic stress test against the scheduler')
  .option('--tasks <n>', 'number of synthetic tasks', Number)
  .option('--concurrency <n>', 'global concurrency limit', Number)
  .option('--budget <mb>', 'memory budget in MB', Number)
  .option('--wait-timeout <ms>', 'slot wait timeout in ms', Number)
  .option('--hold-ms <ms>', 'synthetic task hold time in ms', Number)
  .option('--min-free <mb>', 'minimum free memory reserve in MB', Number)
  .option('--warn-ratio <r>', 'pressure warning ratio (0..1)', Number)
  .option('--critical-ratio <r>', 'pressure critical ratio (0..1)', Number)
  .option('--seed <n>', 'deterministic PRNG seed', Number)
  .action(async (opts) => {
    // Commander resolves shared root option names at the root level, so merge both scopes.
    const rootOpts = program.opts();
    const warnRatio = opts.warnRatio ?? rootOpts.warnRatio;
    const criticalRatio = opts.criticalRatio ?? rootOpts.criticalRatio;
    if (warnRatio !== undefined && criticalRatio !== undefined && criticalRatio <= warnRatio) {
      console.error('error: --critical-ratio must be greater than --warn-ratio');
      process.exitCode = EXIT.USAGE;
      return;
    }
    const report = await runStressTest({
      alertSink: appendAlertRecord,
      ...(opts.tasks !== undefined ? { tasks: opts.tasks } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.budget !== undefined ? { budgetMb: opts.budget } : {}),
      ...(opts.waitTimeout !== undefined ? { waitTimeoutMs: opts.waitTimeout } : {}),
      ...(opts.holdMs !== undefined ? { holdMs: opts.holdMs } : {}),
      ...(opts.minFree !== undefined ? { minFreeMemMb: opts.minFree } : {}),
      ...(warnRatio !== undefined ? { warnRatio } : {}),
      ...(criticalRatio !== undefined ? { criticalRatio } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    });
    emit(report, jsonMode, () => {
      console.log(
        `Stress: ${report.passed ? 'PASS' : 'FAIL'} | ${report.succeeded}/${report.totalTasks} succeeded | ${report.timedOut} timed out | ${report.failed} failed | ${report.durationMs}ms`
      );
      console.log(
        `Peak: concurrency ${report.peakConcurrency}/${report.options.concurrency} | memory ${report.peakUsedMemMb}/${report.options.budgetMb}MB | queue ${report.peakWaiters} | avg wait ${report.avgWaitMs}ms (max ${report.maxWaitMs}ms)`
      );
      console.log(
        `Pressure: ${report.finalPressure} | samples ${JSON.stringify(report.pressureSamples)} | rejections ${report.rejections}`
      );
      console.log(
        `Alerts: ${report.alerts.total} (${report.alerts.warning} warn / ${report.alerts.critical} critical) | codes ${report.alertCodes.join(', ') || '-'}`
      );
    });
  });

const plansCmd = program.command('plans').description('Inspect dispatched plan summaries');
plansCmd.action(() => {
  const plans = trace.listPlanSummaries();
  emit(plans, jsonMode, () =>
    console.log(
      plans.length
        ? table(
            ['PLAN', 'TITLE', 'PHASES', 'CREATED_AT'],
            plans.map((p) => [p.id, shorten(p.title, 50), String(p.phases), p.createdAt])
          )
        : '(none)'
    )
  );
});
plansCmd
  .command('show <id>')
  .description('Show a plan summary with phase-level replay details')
  .action((id) => {
    const data = trace.getPlanSummary(id);
    if (!data) {
      console.error(`plan not found: ${id}`);
      process.exitCode = EXIT.ERROR;
      return;
    }
    emit(data, jsonMode, () => {
      console.log(`Plan: ${id} | ${data.title} | ${data.status}`);
      for (const p of (data.phases as Array<Record<string, unknown>>) || []) {
        console.log(
          `  [${p.index}] ${p.title} -> ${p.agentId || '-'} exit ${p.exitCode ?? '-'} (${p.runId || '-'}) artifacts: ${((p.artifacts as string[]) || []).join(', ') || '-'}${p.error ? ` error: ${p.error}` : ''}`
        );
      }
    });
  });

const lshCmd = program.command('lsh').description('LSH integration (read-only)');
lshCmd
  .command('import <path>')
  .description('Import an LSH probe snapshot')
  .option('--dry-run', 'inspect without importing')
  .action((path, opts) => {
    if (!existsSync(resolve(path))) {
      console.error(`snapshot not found: ${path}`);
      process.exitCode = EXIT.USAGE;
      return;
    }
    const health = discoverLsh(resolve(path));
    if (opts.dryRun) {
      emit(Object.fromEntries(health), jsonMode, () => console.log(table(['PORT', 'HEALTH'], [...health.entries()])));
      return;
    }
    registry.importLshSnapshot(resolve(path), JSON.parse(readFileSync(resolve(path), 'utf8')));
    emit({ imported: resolve(path), entries: health.size }, jsonMode, () =>
      console.log(`Imported ${health.size} service states from ${path}`)
    );
  });

program
  .command('ui')
  .description('Start local loopback web console (also embeddable as an agenthub WebView tab)')
  .option('--port <n>', 'loopback HTTP port', Number, 4173)
  .option('--host <host>', 'loopback host (127.0.0.1 / ::1 / localhost)', '127.0.0.1')
  .option('--static-dir <dir>', 'override UI static assets directory')
  .option('--open', 'open the console in default browser')
  .option('--register-agenthub', 'register this console as a user platform in agenthub')
  .action(async (opts) => {
    const handle = await startUiServer({
      registry,
      scheduler,
      trace,
      gateway,
      port: opts.port,
      host: opts.host,
      ...(opts.staticDir ? { staticDir: resolve(opts.staticDir) } : {}),
      alertSink: appendAlertRecord,
    });
    let agenthubConfig: string | undefined;
    if (opts.registerAgenthub) {
      agenthubConfig = registerAgenthubPlatform(handle.url);
    }
    emit({ url: handle.url, port: handle.port, agenthubConfig }, jsonMode, () => {
      console.log(`agentctl UI listening on ${handle.url}`);
      if (agenthubConfig) console.log(`agenthub platform registered: ${agenthubConfig}`);
      console.log('Press Ctrl+C to stop');
    });
    if (opts.open) {
      try {
        const { spawn } = await import('node:child_process');
        spawn('open', [handle.url], { stdio: 'ignore' }).unref();
      } catch {
        // ignore open failure
      }
    }
    // Keep the CLI process (and SQLite registry) alive until the server is stopped.
    await new Promise<void>((done) => {
      const shutdown = () => {
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
        handle.close().then(done, done);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  });

const modelsCmd = program.command('models').description('Inspect local-first model catalog and providers');

modelsCmd
  .description('List local and cloud models with deterministic local-first ranking')
  .option('--refresh', 'force re-probe of all providers')
  .option('--policy <policy>', 'local-first | local-only | auto | cloud-only', 'local-first')
  .option('--route <prompt>', 'preview model decision for a prompt (dry-run)')
  .action(async (opts) => {
    const catalog = await gateway.getModelCatalog(!!opts.refresh);
    const decision = calibrateModelDecision(
      decideModel(catalog.models, {
        policy: opts.policy as never,
        maxMemoryMb: scheduler.budgetMb,
      }),
      gateway.getCalibrationReport()
    );
    emit(
      { ...catalog, decision, routePreview: opts.route ? { prompt: opts.route, selected: decision.selected?.id ?? null } : undefined },
      jsonMode,
      () => {
        console.log(
          table(
            ['ID', 'LOCAL', 'HEALTH', 'LOADED', 'SIZE', 'CAPABILITIES'],
            catalog.models.map((m) => [
              m.id,
              m.local ? 'yes' : 'cloud',
              m.health,
              m.loaded ? 'loaded' : '-',
              m.sizeMb ? `${m.sizeMb}MB` : '-',
              m.capabilities.join(','),
            ])
          )
        );
        console.log(
          `Policy: ${decision.policy} | selected: ${decision.selected?.id ?? 'none'} | ${decision.reason}`
        );
        for (const err of catalog.errors) console.log(`Provider ${err.providerId}: ${err.message}`);
      }
    );
  });

modelsCmd
  .command('providers')
  .description('List configured model providers (API keys are never printed)')
  .action(() => {
    emit(loadModelProviders().map(sanitizeProviderForApi), jsonMode, () => {
      console.log(
        table(
          ['ID', 'KIND', 'LOCAL', 'ENABLED', 'BASE URL', 'KEY'],
          loadModelProviders().map((p) => [
            p.id,
            p.kind,
            p.local ? 'yes' : 'cloud',
            p.enabled ? 'yes' : 'no',
            shorten(p.baseUrl, 60),
            p.apiKey ? 'set' : '-',
          ])
        )
      );
    });
  });

const providerCmd = modelsCmd.command('provider').description('Manage model providers');

providerCmd
  .command('add')
  .description('Add or update a model provider (credentials stored locally with 0600 permissions)')
  .requiredOption('--id <id>', 'provider id')
  .requiredOption('--base-url <url>', 'provider base URL (https for remote)')
  .option('--kind <kind>', 'ollama | llamacpp | openai-compatible', 'openai-compatible')
  .option('--display-name <name>', 'display name')
  .option('--api-key <key>', 'API key (stored locally, never exposed by APIs)')
  .option('--model <name>', 'known model id (repeatable)', (v: string, acc: string[]) => [...acc, v], [])
  .option('--local', 'mark provider as local')
  .option('--priority <n>', 'ranking priority (lower wins)', Number, 50)
  .option('--disable', 'disable provider')
  .action((opts) => {
    const config: ModelProviderConfig = {
      id: opts.id,
      kind: opts.kind,
      displayName: opts.displayName || opts.id,
      baseUrl: opts.baseUrl,
      local: !!opts.local,
      enabled: !opts.disable,
      priority: opts.priority,
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.model?.length ? { models: opts.model } : {}),
    };
    const providers = upsertModelProvider(config);
    emit(providers.map(sanitizeProviderForApi), jsonMode, () => {
      console.log(`Saved provider ${config.id} (${config.baseUrl})`);
    });
  });

providerCmd
  .command('remove <id>')
  .description('Remove a model provider')
  .action((id) => {
    const providers = removeModelProvider(id);
    emit(providers.map(sanitizeProviderForApi), jsonMode, () => console.log(`Removed provider ${id}`));
  });

program
  .command('chat')
  .description('Unified local-first task entry: pick model + agent, dispatch, record session')
  .argument('<prompt>', 'task or question')
  .option('--session <id>', 'continue an existing session')
  .option('--mode <mode>', 'auto | model | agent', 'auto')
  .option('--model <id>', 'explicit model id (e.g. ollama:qwen3:4b)')
  .option('--agent <id>', 'explicit agent id')
  .option('--policy <policy>', 'local-first | local-only | auto | cloud-only', 'local-first')
  .option('--side-effects <level>', 'none | read_only | writes_files | external', 'none')
  .option('--json', 'emit full JSON result')
  .option('--yes', 'confirm side effects without approval queue')
  .option('--approval <id>', 'execute a previously approved request')
  .action(async (prompt, opts) => {
    const result = await gateway.submit({
      prompt,
      ...(opts.session ? { sessionId: opts.session } : {}),
      mode: opts.mode,
      ...(opts.model ? { modelId: opts.model } : {}),
      ...(opts.agent ? { agentId: opts.agent } : {}),
      policy: opts.policy,
      sideEffects: opts.sideEffects,
      ...(opts.approval ? { approvalId: opts.approval } : {}),
      ...(opts.yes ? { skipApproval: true } : {}),
      approvalSource: 'cli',
    });
    const verbose = jsonMode || opts.json;
    emit(
      {
        sessionId: result.session.id,
        executionMode: result.executionMode,
        modelId: result.message.modelId ?? null,
        agentId: result.message.agentId ?? null,
        runId: result.message.runId ?? null,
        fallbackUsed: result.fallbackUsed,
        awaitingApproval: !!result.awaitingApproval,
        approvalId: result.approval?.id ?? null,
        content: result.message.content,
        error: result.message.error ?? null,
      },
      verbose,
      () => {
        console.log(
          `[${result.awaitingApproval ? 'awaiting-approval' : result.executionMode}] model=${result.message.modelId ?? '-'} agent=${result.message.agentId ?? '-'} session=${result.session.id}`
        );
        if (result.approval) {
          console.log(`approval=${result.approval.id} risk=${result.approval.risk} expiresAt=${result.approval.expiresAt}`);
        }
        console.log(result.message.content);
        if (result.message.error) process.exitCode = EXIT.ERROR;
      }
    );
  });

const approvalCmd = program.command('approval').description('Human-in-the-loop approval queue for side-effecting requests');

approvalCmd
  .command('list')
  .description('List approval requests (default: all, use --pending for pending only)')
  .option('--pending', 'show pending requests only')
  .action((opts) => {
    gateway.approvals.expireStale();
    const list = gateway.approvals.list(opts.pending ? 'pending' : undefined);
    emit(list, jsonMode, () => {
      if (!list.length) return console.log('no approval requests');
      console.log(
        table(
          ['ID', 'STATUS', 'RISK', 'SIDE_EFFECTS', 'CREATED', 'PROMPT'],
          list.map((a) => [
            a.id,
            a.status,
            a.risk,
            a.sideEffects,
            a.createdAt.slice(0, 19),
            shorten(a.promptPreview, 48),
          ])
        )
      );
    });
  });

approvalCmd
  .command('show <id>')
  .description('Show one approval request')
  .action((id) => {
    const record = gateway.approvals.get(id);
    if (!record) throw new Error(`approval not found: ${id}`);
    emit(record, jsonMode, () => {
      console.log(
        table(
          ['FIELD', 'VALUE'],
          [
            ['id', record.id],
            ['status', record.status],
            ['risk', record.risk],
            ['sideEffects', record.sideEffects],
            ['executionMode', record.executionMode],
            ['modelId', record.modelId ?? '-'],
            ['agentId', record.agentId ?? '-'],
            ['expiresAt', record.expiresAt],
            ['decidedBy', record.decidedBy ?? '-'],
            ['prompt', record.promptPreview],
            ['reason', record.reason],
          ]
        )
      );
    });
  });

for (const action of ['approve', 'reject'] as const) {
  approvalCmd
    .command(action)
    .description(`${action} a pending approval request`)
    .argument('<id>', 'approval id')
    .option('--note <text>', 'operator note')
    .option('--by <name>', 'operator identity', 'local-operator')
    .action((id, opts) => {
      const record = gateway.approvals.decide(id, action === 'approve' ? 'approved' : 'rejected', {
        decidedBy: opts.by,
        note: opts.note,
      });
      emit(record, jsonMode, () => console.log(`${action}: ${record.id} (${record.status})`));
    });
}

const calibrateCmd = program.command('calibrate').description('Inspect and tune historical decision weight calibration');

calibrateCmd
  .command('report')
  .description('Build reliability / throughput report from runs and inference samples')
  .option('--refresh', 'recompute from disk')
  .action((opts) => {
    const report = gateway.getCalibrationReport(!!opts.refresh);
    emit(report, jsonMode, () => {
      console.log(
        `config: enabled=${report.config.enabled} strength=${report.config.strength} minSamples=${report.config.minSamples}`
      );
      console.log(
        `runs=${report.summary.totalRuns} samples=${report.summary.totalSamples} calibratedAgents=${report.summary.calibratedAgents} calibratedModels=${report.summary.calibratedModels}`
      );
      if (report.agents.length) {
        console.log(
          '\nAgents:\n' +
            table(
              ['AGENT', 'RUNS', 'SUCCESS', 'RELIABILITY', 'AVG_MS', 'P90_MS', 'TREND', 'DELTA'],
              report.agents.map((a) => [
                a.agentId,
                String(a.runs),
                String(a.successes),
                String(a.reliability),
                String(a.avgDurationMs),
                String(a.p90DurationMs),
                a.trend,
                `${a.suggestedDelta > 0 ? '+' : ''}${a.suggestedDelta}`,
              ])
            )
        );
      }
      if (report.models.length) {
        console.log(
          '\nModels:\n' +
            table(
              ['MODEL', 'SAMPLES', 'AVG_TPS', 'ERROR_RATE', 'AVG_MS', 'DELTA'],
              report.models.map((m) => [
                m.modelId,
                String(m.samples),
                String(m.avgTps),
                String(m.errorRate),
                String(m.avgDurationMs),
                `${m.suggestedDelta > 0 ? '+' : ''}${m.suggestedDelta}`,
              ])
            )
        );
      }
    });
  });

calibrateCmd
  .command('set')
  .description('Enable/disable calibration and tune strength (0..1)')
  .option('--enable', 'enable historical calibration')
  .option('--disable', 'disable historical calibration')
  .option('--strength <n>', 'calibration strength 0..1', parseFloat)
  .option('--min-samples <n>', 'minimum observations before applying', parseInt)
  .action((opts) => {
    const config = saveCalibrationConfig(
      {
        ...(opts.enable ? { enabled: true } : {}),
        ...(opts.disable ? { enabled: false } : {}),
        ...(Number.isFinite(opts.strength) ? { strength: opts.strength } : {}),
        ...(Number.isFinite(opts.minSamples) ? { minSamples: opts.minSamples } : {}),
      },
      DATA_DIR
    );
    emit({ config, report: gateway.getCalibrationReport(true) }, jsonMode, () =>
      console.log(
        `calibration: enabled=${config.enabled} strength=${config.strength} minSamples=${config.minSamples}`
      )
    );
  });

program.parseAsync(process.argv).then(() => {
  registry?.close();
}).catch((err) => {
  console.error(`fatal: ${(err as Error).stack || (err as Error).message}`);
  process.exitCode = EXIT.ERROR;
  registry?.close();
});
