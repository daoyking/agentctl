import type { AdapterContext, AdapterKind, AgentAdapter, AgentRecord, ProbeResult, RunResult } from '../core/types.js';
import { HttpAdapter } from './http.js';
import { StdioAdapter } from './stdio.js';

class UnsupportedMcpAdapter implements AgentAdapter {
  readonly kind = 'mcp' as const;

  async probe(_agent: AgentRecord): Promise<ProbeResult> {
    return { status: 'unknown', latencyMs: 0, detail: { note: 'MCP adapter scheduled for P1' } };
  }

  async run(_ctx: AdapterContext): Promise<RunResult> {
    throw new Error('MCP Adapter 尚未实现（P1）；可通过 agentctl agent edit 将其改为 stdio 或等待 P1');
  }

  async cancel(_runId: string): Promise<void> {}
}

const stdio = new StdioAdapter();
const http = new HttpAdapter();
const mcp = new UnsupportedMcpAdapter();

export function getAdapter(kind: AdapterKind): AgentAdapter {
  switch (kind) {
    case 'stdio':
      return stdio;
    case 'http':
      return http;
    case 'mcp':
      return mcp;
  }
}
