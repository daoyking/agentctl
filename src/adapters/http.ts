import type { AdapterContext, AgentRecord, ProbeResult, RunResult } from '../core/types.js';
import { nowIso } from '../core/ids.js';
import { assertLoopback, BaseAdapter, parseArgs } from './base.js';

const active = new Map<string, AbortController>();

async function detectOllamaModel(endpoint: string, signal?: AbortSignal): Promise<string> {
  try {
    const res = await fetch(`${endpoint.replace(/\/$/, '')}/api/tags`, { signal });
    if (!res.ok) return 'local';
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    return data.models?.[0]?.name || 'local';
  } catch {
    return 'local';
  }
}

export class HttpAdapter extends BaseAdapter {
  readonly kind = 'http' as const;

  async probe(agent: AgentRecord, timeoutMs = 3000): Promise<ProbeResult> {
    const started = Date.now();
    assertLoopback(agent.endpoint);
    const probePath = parseArgs(agent)[0] || '/health';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${agent.endpoint.replace(/\/$/, '')}${probePath}`, {
        method: 'GET',
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      return {
        status: res.status >= 500 ? 'degraded' : 'online',
        latencyMs,
        detail: { httpStatus: res.status, probePath },
      };
    } catch (err) {
      return {
        status: 'offline',
        latencyMs: Date.now() - started,
        detail: { reason: (err as Error).message },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async run(ctx: AdapterContext): Promise<RunResult> {
    const startedAt = nowIso();
    assertLoopback(ctx.agent.endpoint);
    const args = parseArgs(ctx.agent);
    const path = args[1] || '/v1/chat/completions';
    const base = ctx.agent.endpoint.replace(/\/$/, '');
    const model = args[2] || (ctx.agent.endpoint.includes(':11434') ? await detectOllamaModel(base) : 'local');
    const body = JSON.stringify({
      model,
      messages: [{ role: 'user', content: ctx.input }],
      stream: false,
    });

    const controller = new AbortController();
    active.set(ctx.runId, controller);
    const timeout = setTimeout(() => controller.abort(), ctx.timeoutMs);
    ctx.signal.addEventListener('abort', () => controller.abort());

    let lastError: string | undefined;
    let responseText = '';
    let exitCode = 1;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: controller.signal,
        });
        const text = await res.text();
        ctx.onLog({ stream: 'stdout', text, at: nowIso() });
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${text.slice(0, 500)}`;
          exitCode = res.status;
          if (res.status < 500) break;
          continue;
        }
        try {
          const data = JSON.parse(text) as {
            choices?: Array<{ message?: { content?: string } }>;
            response?: string;
          };
          responseText = data.choices?.[0]?.message?.content || data.response || text;
        } catch {
          responseText = text;
        }
        exitCode = 0;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = (err as Error).message;
        exitCode = 1;
        ctx.onLog({ stream: 'stderr', text: lastError + '\n', at: nowIso() });
      }
    }

    clearTimeout(timeout);
    active.delete(ctx.runId);
    return {
      exitCode,
      stdout: responseText,
      stderr: lastError || '',
      artifacts: [],
      startedAt,
      endedAt: nowIso(),
      error: lastError,
    };
  }

  async cancel(runId: string): Promise<void> {
    active.get(runId)?.abort();
  }
}
