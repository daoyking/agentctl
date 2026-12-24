import type { AgentAdapter, AgentRecord, ProbeResult } from '../core/types.js';

export function assertLoopback(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`invalid HTTP endpoint: ${endpoint}`);
  }
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error(`remote endpoint refused (loopback only): ${endpoint}`);
  }
}

export function parseArgs(agent: AgentRecord): string[] {
  try {
    const parsed = JSON.parse(agent.argsJson);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function filterEnv(allowlist: string[], source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of allowlist) {
    const value = source[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export abstract class BaseAdapter implements AgentAdapter {
  abstract readonly kind: AgentRecord['adapter'];
  abstract probe(agent: AgentRecord, timeoutMs?: number): Promise<ProbeResult>;
  abstract run(ctx: import('../core/types.js').AdapterContext): Promise<import('../core/types.js').RunResult>;
  abstract cancel(runId: string): Promise<void>;
}
