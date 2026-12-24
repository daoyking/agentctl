import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { MAX_OUTPUT_BYTES, RUNS_DIR } from './config.js';
import { nowIso } from './ids.js';
import type { LogChunk } from './types.js';

export class Trace {
  readonly baseDir: string;

  constructor(baseDir = RUNS_DIR) {
    this.baseDir = baseDir;
  }

  runDir(runId: string): string {
    return join(this.baseDir, runId);
  }

  prepare(runId: string, meta: Record<string, unknown> = {}): string {
    const dir = this.runDir(runId);
    mkdirSync(join(dir, 'artifacts'), { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ runId, createdAt: nowIso(), ...meta }, null, 2), 'utf8');
    writeFileSync(join(dir, 'stdout.log'), '', 'utf8');
    writeFileSync(join(dir, 'stderr.log'), '', 'utf8');
    writeFileSync(join(dir, 'timeline.jsonl'), '', 'utf8');
    return dir;
  }

  writeMeta(runId: string, patch: Record<string, unknown>): void {
    const file = join(this.runDir(runId), 'meta.json');
    let current: Record<string, unknown> = {};
    if (existsSync(file)) {
      try {
        current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch {
        current = {};
      }
    }
    writeFileSync(file, JSON.stringify({ ...current, ...patch, updatedAt: nowIso() }, null, 2), 'utf8');
  }

  appendLog(runId: string, chunk: LogChunk): void {
    if (!chunk.text) return;
    const dir = this.runDir(runId);
    const file = join(dir, chunk.stream === 'stderr' ? 'stderr.log' : 'stdout.log');
    let content = chunk.text;
    try {
      const size = existsSync(file) ? statSync(file).size : 0;
      if (size + Buffer.byteLength(content) > MAX_OUTPUT_BYTES) {
        content = content.slice(0, Math.max(0, MAX_OUTPUT_BYTES - size));
        if (content.length > 0) {
          appendFileSync(file, content, 'utf8');
          appendFileSync(
            join(dir, 'timeline.jsonl'),
            JSON.stringify({ at: chunk.at, event: 'output.truncated', stream: chunk.stream }) + '\n',
            'utf8'
          );
        }
        return;
      }
    } catch {
      return;
    }
    appendFileSync(file, content, 'utf8');
    appendFileSync(
      join(dir, 'timeline.jsonl'),
      JSON.stringify({ at: chunk.at, event: 'log', stream: chunk.stream, bytes: Buffer.byteLength(content) }) + '\n',
      'utf8'
    );
  }

  event(runId: string, event: string, detail: Record<string, unknown> = {}): void {
    const file = join(this.runDir(runId), 'timeline.jsonl');
    appendFileSync(file, JSON.stringify({ at: nowIso(), event, ...detail }) + '\n', 'utf8');
  }

  readLog(runId: string, stream: 'stdout' | 'stderr' | 'timeline'): string | null {
    const file = join(this.runDir(runId), `${stream}.${stream === 'timeline' ? 'jsonl' : 'log'}`);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  }

  writePlanSummary(planId: string, data: Record<string, unknown>): string {
    const dir = join(this.baseDir, 'plans');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${planId}.json`);
    writeFileSync(file, JSON.stringify({ planId, createdAt: nowIso(), ...data }, null, 2), 'utf8');
    return file;
  }

  getPlanSummary(planId: string): Record<string, unknown> | null {
    const file = join(this.baseDir, 'plans', `${planId}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null;
  }

  listPlanSummaries(): Array<{ id: string; createdAt: string; title: string; phases: number }> {
    const dir = join(this.baseDir, 'plans');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        try {
          const data = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
          return {
            id: String(data.planId || name.replace(/\.json$/, '')),
            createdAt: String(data.createdAt || ''),
            title: String(data.title || ''),
            phases: Array.isArray(data.phases) ? data.phases.length : 0,
          };
        } catch {
          return null;
        }
      })
      .filter((x): x is { id: string; createdAt: string; title: string; phases: number } => x !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listArtifacts(runId: string): string[] {
    const dir = join(this.runDir(runId), 'artifacts');
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    const walk = (current: string, depth: number) => {
      if (depth > 8) return;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else out.push(relative(dir, full).split(sep).join('/'));
      }
    };
    walk(dir, 0);
    return out.sort();
  }

  collectArtifacts(runId: string, cwd: string, patterns: string[]): string[] {
    if (!patterns.length || !existsSync(cwd)) return [];
    const targetDir = join(this.runDir(runId), 'artifacts');
    mkdirSync(targetDir, { recursive: true });
    const regexes = patterns.map((p) => {
      const escaped = p
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '.')
        .replace(/\u0000/g, '.*');
      return new RegExp(`^${escaped}$`);
    });
    const collected: string[] = [];
    const root = resolve(cwd);
    const walk = (current: string, depth: number) => {
      if (depth > 6 || collected.length > 500) return;
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        const rel = relative(root, full).split(sep).join('/');
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (regexes.some((re) => re.test(rel) || re.test(basename(rel)))) {
          const dest = join(targetDir, rel);
          mkdirSync(dirname(dest), { recursive: true });
          try {
            copyFileSync(full, dest);
            collected.push(rel);
          } catch {
            // ignore unreadable files
          }
        }
      }
    };
    walk(root, 0);
    return collected;
  }
}
