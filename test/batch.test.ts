import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const cli = join(root, 'dist', 'cli', 'index.js');
const agentFixture = join(here, 'fixtures', 'concurrency-agent.mjs');

function runCli(dataDir: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, '--data-dir', dataDir, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const clean = result.stdout.replace(/\(node:\d+\) ExperimentalWarning:[^\n]*\n/g, '');
  return { ...result, stdout: clean, json: () => JSON.parse(clean) };
}

function seedAgent(dataDir: string, memMb: number): void {
  const res = runCli(dataDir, [
    'agent', 'add', 'worker',
    '--adapter', 'stdio',
    '--endpoint', process.execPath,
    '--args', JSON.stringify([agentFixture, '-p', '{{input}}']),
    '--capability', 'code.read',
    '--cost', 'local',
    '--mem', String(memMb),
    '--concurrency', '10',
    '--priority', '1',
  ]);
  assert.equal(res.status, 0, res.stderr);
}

function peakConcurrency(logDir: string): number {
  const lines = readFileSync(join(logDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let current = 0;
  let peak = 0;
  for (const e of lines) {
    current += e.event === 'start' ? 1 : -1;
    peak = Math.max(peak, current);
  }
  return peak;
}

function taskLine(id: string, ms: number, logDir: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ id, ms, logDir, ...extra });
}

describe('batch concurrent scheduling', () => {
  it('enforces global concurrency limit while running tasks in parallel', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-batch-'));
    const dataDir = join(tmp, 'data');
    const logDir = join(tmp, 'events');
    mkdirSync(logDir, { recursive: true });
    try {
      seedAgent(dataDir, 100);
      const batchPath = join(tmp, 'batch.yaml');
      writeFileSync(
        batchPath,
        [
          'version: 1',
          'title: concurrency cap',
          'concurrency: 2',
          'memBudgetMb: 5000',
          'tasks:',
          ...[1, 2, 3, 4].map((i) => `  - title: t${i}\n    agent: worker\n    task: ${JSON.stringify(taskLine(`t${i}`, 200, logDir))}`),
          '',
        ].join('\n'),
        'utf8'
      );
      const res = runCli(dataDir, ['batch', batchPath, '--json']);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const out = res.json();
      assert.equal(out.status, 'succeeded');
      assert.equal(out.tasks.length, 4);
      assert.equal(out.scheduler.peakActiveCount, 2);
      assert.equal(peakConcurrency(logDir), 2);
      assert.ok(existsSync(out.summaryPath));
      assert.equal(JSON.parse(readFileSync(out.summaryPath, 'utf8')).batchId, out.batchId);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('queues tasks under tight memory budget', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-batch-'));
    const dataDir = join(tmp, 'data');
    const logDir = join(tmp, 'events');
    mkdirSync(logDir, { recursive: true });
    try {
      seedAgent(dataDir, 2500);
      const batchPath = join(tmp, 'batch.yaml');
      writeFileSync(
        batchPath,
        [
          'version: 1',
          'title: memory cap',
          'concurrency: 4',
          'memBudgetMb: 3000',
          'tasks:',
          ...[1, 2, 3].map((i) => `  - title: m${i}\n    agent: worker\n    task: ${JSON.stringify(taskLine(`m${i}`, 150, logDir))}`),
          '',
        ].join('\n'),
        'utf8'
      );
      const res = runCli(dataDir, ['batch', batchPath, '--json']);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const out = res.json();
      assert.equal(out.status, 'succeeded');
      assert.equal(out.tasks.length, 3);
      assert.equal(out.scheduler.peakActiveCount, 1);
      assert.equal(peakConcurrency(logDir), 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks tasks with side effects without --yes', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-batch-'));
    const dataDir = join(tmp, 'data');
    const logDir = join(tmp, 'events');
    mkdirSync(logDir, { recursive: true });
    try {
      seedAgent(dataDir, 100);
      const batchPath = join(tmp, 'batch.yaml');
      writeFileSync(
        batchPath,
        [
          'version: 1',
          'title: guard',
          'concurrency: 2',
          'tasks:',
          `  - title: guarded\n    agent: worker\n    sideEffects: writes_files\n    task: ${JSON.stringify(taskLine('g1', 50, logDir))}`,
          '',
        ].join('\n'),
        'utf8'
      );
      const res = runCli(dataDir, ['batch', batchPath, '--json']);
      assert.equal(res.status, 4);
      assert.match(res.stdout, /--yes/);
      const history = runCli(dataDir, ['history', '--json']);
      assert.equal(history.json().length, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports dry-run and fail-fast cancellation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-batch-'));
    const dataDir = join(tmp, 'data');
    const logDir = join(tmp, 'events');
    mkdirSync(logDir, { recursive: true });
    try {
      seedAgent(dataDir, 100);
      const batchPath = join(tmp, 'batch.yaml');
      writeFileSync(
        batchPath,
        [
          'version: 1',
          'title: fail fast',
          'concurrency: 4',
          'memBudgetMb: 5000',
          'failFast: true',
          'tasks:',
          `  - title: bad\n    agent: worker\n    task: ${JSON.stringify(taskLine('bad', 50, logDir, { fail: true }))}`,
          ...[1, 2, 3].map((i) => `  - title: slow${i}\n    agent: worker\n    task: ${JSON.stringify(taskLine(`slow${i}`, 800, logDir))}`),
          '',
        ].join('\n'),
        'utf8'
      );
      const dry = runCli(dataDir, ['batch', batchPath, '--dry-run', '--json']);
      assert.equal(dry.status, 0, dry.stderr + dry.stdout);
      assert.equal(dry.json().dryRun, true);
      assert.equal(dry.json().tasks.length, 4);

      const res = runCli(dataDir, ['batch', batchPath, '--json']);
      assert.notEqual(res.status, 0);
      const out = res.json();
      assert.equal(out.status, 'failed');
      assert.ok(out.tasks.some((t: { status: string }) => t.status === 'failed'));
      assert.ok(out.tasks.some((t: { status: string }) => t.status === 'skipped'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
