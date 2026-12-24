import { spawn, type ChildProcess } from 'node:child_process';
import { MAX_OUTPUT_BYTES } from '../core/config.js';
import { nowIso } from '../core/ids.js';
import type { AdapterContext, AgentRecord, ProbeResult, RunResult } from '../core/types.js';
import { BaseAdapter, filterEnv, parseArgs } from './base.js';

const active = new Map<string, ChildProcess>();

function killProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  }
}

export class StdioAdapter extends BaseAdapter {
  readonly kind = 'stdio' as const;

  async probe(agent: AgentRecord, timeoutMs = 3000): Promise<ProbeResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn(agent.endpoint, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let timer: NodeJS.Timeout | undefined;
      const done = (status: ProbeResult['status'], detail?: Record<string, unknown>) => {
        if (timer) clearTimeout(timer);
        resolve({ status, latencyMs: Date.now() - started, detail });
      };
      timer = setTimeout(() => {
        killProcessGroup(child);
        done('degraded', { reason: 'probe timeout' });
      }, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 2048) stdout += chunk.toString('utf8');
      });
      child.on('error', (err) => done('offline', { reason: err.message }));
      child.on('close', (code) =>
        done(code === 0 ? 'online' : 'degraded', {
          version: stdout.trim().split('\n')[0]?.slice(0, 200) || undefined,
          exitCode: code,
        })
      );
    });
  }

  async run(ctx: AdapterContext): Promise<RunResult> {
    const startedAt = nowIso();
    const templateArgs = parseArgs(ctx.agent);
    const args = templateArgs.length
      ? templateArgs.map((a) => a.replace(/\{\{input\}\}/g, ctx.input))
      : [ctx.input];
    const env = { ...filterEnv(ctx.agent.envAllowlist, process.env), ...ctx.env };

    return new Promise<RunResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const child = spawn(ctx.agent.endpoint, args, {
        cwd: ctx.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      active.set(ctx.runId, child);

      const push = (stream: 'stdout' | 'stderr', text: string) => {
        const target = stream === 'stdout' ? 'stdout' : 'stderr';
        if (target === 'stdout') {
          if (Buffer.byteLength(stdout) < MAX_OUTPUT_BYTES) stdout += text;
        } else if (Buffer.byteLength(stderr) < MAX_OUTPUT_BYTES) {
          stderr += text;
        }
        ctx.onLog({ stream, text, at: nowIso() });
      };

      const finish = (exitCode: number, error?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        active.delete(ctx.runId);
        resolve({
          exitCode,
          stdout,
          stderr,
          artifacts: [],
          startedAt,
          endedAt: nowIso(),
          error,
        });
      };

      timer = setTimeout(() => {
        killProcessGroup(child);
        finish(124, `timeout after ${ctx.timeoutMs}ms`);
      }, ctx.timeoutMs);

      ctx.signal.addEventListener('abort', () => {
        killProcessGroup(child);
        finish(130, 'cancelled');
      });

      child.stdout.on('data', (chunk: Buffer) => push('stdout', chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => push('stderr', chunk.toString('utf8')));
      child.on('error', (err) => finish(127, err.message));
      child.on('close', (code) => finish(code ?? 1));
    });
  }

  async cancel(runId: string): Promise<void> {
    const child = active.get(runId);
    if (child) killProcessGroup(child);
  }
}
