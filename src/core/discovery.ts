import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { HOME, KNOWN_CLIS, KNOWN_PORTS, MCP_CONFIG_SOURCES } from './config.js';
import type { Registry } from './registry.js';
import type { Health, NewAgent, ScanDiff } from './types.js';

export interface DiscoveryOptions {
  probe?: boolean;
  prune?: boolean;
  lshPath?: string;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCommand(command: string): string | null {
  const candidates = [
    ...(process.env.PATH || '').split(':').filter(Boolean),
    join(HOME, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of candidates) {
    const full = join(dir, command);
    if (isExecutable(full)) return full;
  }
  return null;
}

async function probeCli(endpoint: string, arg: string, timeoutMs = 3000): Promise<{ status: Health; version?: string }> {
  return new Promise((resolve) => {
    const child = spawn(endpoint, [arg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let timer: NodeJS.Timeout | undefined;
    const done = (status: Health) => {
      if (timer) clearTimeout(timer);
      resolve({ status, version: stdout.trim().split('\n')[0]?.slice(0, 200) });
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      done('degraded');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString('utf8');
    });
    child.on('error', () => done('degraded'));
    child.on('close', (code) => done(code === 0 ? 'online' : 'degraded'));
  });
}

export async function discoverPath(probe: boolean): Promise<NewAgent[]> {
  const result: NewAgent[] = [];
  for (const seed of KNOWN_CLIS) {
    const endpoint = resolveCommand(seed.command);
    if (!endpoint) continue;
    let health: Health = 'online';
    let notes: string | null = null;
    if (probe && seed.probeArg) {
      const outcome = await probeCli(endpoint, seed.probeArg);
      health = outcome.status;
      notes = outcome.version || null;
    }
    result.push({
      id: seed.id,
      displayName: seed.displayName,
      adapter: 'stdio',
      source: 'path',
      sourceRef: endpoint,
      endpoint,
      args: seed.defaultArgs ? [...seed.defaultArgs] : [],
      capabilities: [...seed.capabilities],
      health,
      memEstimateMb: seed.memEstimateMb ?? 0,
      maxConcurrency: seed.maxConcurrency ?? 1,
      coldStartMs: seed.coldStartMs ?? 0,
      costTier: seed.costTier ?? 'unknown',
      priority: seed.priority ?? 100,
      notes,
    });
  }
  return result;
}

function slug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function parseTomlMcp(text: string): Array<{ name: string; config: Record<string, unknown> }> {
  const result: Array<{ name: string; config: Record<string, unknown> }> = [];
  let current: { name: string; config: Record<string, unknown> } | null = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const section = trimmed.match(/^\[mcp_servers\.([^\]]+)\]/);
    if (section) {
      current = { name: section[1].replace(/^"|"$/g, ''), config: {} };
      result.push(current);
      continue;
    }
    if (!current || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq).trim();
    const raw = trimmed.slice(eq + 1).trim();
    let value: unknown = raw;
    if (raw.startsWith('"') && raw.endsWith('"')) {
      value = raw.slice(1, -1);
    } else if (raw === 'true' || raw === 'false') {
      value = raw === 'true';
    } else if (/^-?\d+$/.test(raw)) {
      value = Number(raw);
    } else if (raw.startsWith('[') && raw.endsWith(']')) {
      value = raw
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
    }
    current.config[key] = value;
  }
  return result;
}

export function discoverConfig(): NewAgent[] {
  const result: NewAgent[] = [];
  for (const source of MCP_CONFIG_SOURCES) {
    if (!existsSync(source.path)) continue;
    let text: string;
    try {
      text = readFileSync(source.path, 'utf8');
    } catch {
      continue;
    }
    const fileTag = source.path.split('/').slice(-1)[0];
    const tag =
      fileTag === 'mcp.json'
        ? 'workbuddy'
        : fileTag === '.claude.json'
          ? 'claude'
          : fileTag === 'config.toml'
            ? 'codex'
            : fileTag === 'config.json'
              ? 'opencode'
              : slug(fileTag.replace(/\.(json|toml)$/, ''));
    let entries: Array<{ name: string; config: Record<string, unknown> }> = [];
    if (source.type === 'json') {
      try {
        const data = JSON.parse(text) as Record<string, unknown>;
        const servers = (data.mcpServers || data) as Record<string, unknown>;
        if (servers && typeof servers === 'object') {
          for (const [name, config] of Object.entries(servers)) {
            if (config && typeof config === 'object' && !Array.isArray(config)) {
              entries.push({ name, config: config as Record<string, unknown> });
            }
          }
        }
      } catch {
        continue;
      }
    } else {
      entries = parseTomlMcp(text);
    }

    for (const { name, config } of entries) {
      const command = typeof config.command === 'string' ? config.command : undefined;
      const url = typeof config.url === 'string' ? config.url : undefined;
      if (!command && !url) continue;
      const disabled = config.disabled === true;
      const args = Array.isArray(config.args) ? config.args.map(String) : [];
      const endpoint = command || url!;
      result.push({
        id: `mcp-${tag}-${slug(name)}`,
        displayName: `MCP: ${name}`,
        adapter: 'mcp',
        source: 'config',
        sourceRef: `${source.path}#${name}`,
        endpoint,
        args,
        envAllowlist:
          config.env && typeof config.env === 'object' && !Array.isArray(config.env)
            ? Object.keys(config.env)
            : [],
        capabilities: ['mcp.tools'],
        health: disabled ? 'disabled' : 'unknown',
        enabled: !disabled,
        costTier: 'local',
        priority: 130,
        notes: disabled ? 'disabled in config' : null,
      });
    }
  }
  return result;
}

export async function tcpProbe(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function discoverPorts(): Promise<NewAgent[]> {
  const result: NewAgent[] = [];
  for (const seed of KNOWN_PORTS) {
    const online = await tcpProbe(seed.port);
    result.push({
      id: seed.id,
      displayName: seed.displayName,
      adapter: 'http',
      source: 'port',
      sourceRef: `http://127.0.0.1:${seed.port}`,
      endpoint: `http://127.0.0.1:${seed.port}`,
      args: [seed.probePath],
      capabilities: [...seed.capabilities],
      health: online ? 'online' : 'offline',
      memEstimateMb: seed.memEstimateMb,
      maxConcurrency: seed.maxConcurrency,
      coldStartMs: seed.coldStartMs,
      costTier: seed.costTier,
      priority: seed.priority ?? 100,
    });
  }
  return result;
}

export function discoverLsh(lshPath?: string): Map<string, Health> {
  const healthByPort = new Map<string, Health>();
  if (!lshPath || !existsSync(lshPath)) return healthByPort;
  try {
    const data = JSON.parse(readFileSync(lshPath, 'utf8')) as {
      services?: Array<{ port?: number; status?: string }>;
    };
    for (const svc of data.services || []) {
      if (!svc.port) continue;
      const status = (svc.status || '').toLowerCase();
      if (status === 'healthy' || status === 'online') healthByPort.set(String(svc.port), 'online');
      else if (status === 'offline' || status === 'down') healthByPort.set(String(svc.port), 'offline');
      else if (status === 'degraded') healthByPort.set(String(svc.port), 'degraded');
    }
  } catch {
    return healthByPort;
  }
  return healthByPort;
}

export async function runDiscovery(
  registry: Registry,
  options: DiscoveryOptions = {}
): Promise<{ diff: ScanDiff; pruned: string[]; lshImported: boolean }> {
  const [pathCandidates, portCandidates] = await Promise.all([
    discoverPath(!!options.probe),
    discoverPorts(),
  ]);
  const candidates: NewAgent[] = [...pathCandidates, ...discoverConfig(), ...portCandidates];
  const lshHealth = discoverLsh(options.lshPath);
  let lshImported = false;
  if (options.lshPath && existsSync(options.lshPath) && lshHealth.size > 0) {
    try {
      registry.importLshSnapshot(options.lshPath, JSON.parse(readFileSync(options.lshPath, 'utf8')));
      lshImported = true;
    } catch {
      lshImported = false;
    }
    for (const item of candidates) {
      const port = item.sourceRef?.match(/:(\d+)$/)?.[1];
      if (port && lshHealth.has(port)) item.health = lshHealth.get(port)!;
    }
  }

  const diff: ScanDiff = { added: [], changed: [], unchanged: [], disabled: [] };
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.source === 'path') {
      const existing = registry.get(candidate.id);
      if (existing && existing.argsJson !== '[]') {
        try {
          const custom = JSON.parse(existing.argsJson);
          if (Array.isArray(custom) && custom.length) candidate.args = custom.map(String);
        } catch {
          // keep discovered defaults
        }
      }
    }
    const outcome = registry.upsert(candidate);
    seen.add(outcome.agent.id);
    if (outcome.action === 'added') diff.added.push(outcome.agent.id);
    else if (outcome.action === 'changed') diff.changed.push(outcome.agent.id);
    else diff.unchanged.push(outcome.agent.id);
    if (outcome.agent.health === 'disabled') diff.disabled.push(outcome.agent.id);
  }

  const pruned = options.prune ? registry.markOfflineIfStale(seen) : [];
  return { diff, pruned, lshImported };
}
