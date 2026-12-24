import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const cli = join(root, 'dist', 'cli', 'index.js');
const mockAgent = join(here, 'fixtures', 'mock-agent.mjs');
const mcpFixture = join(here, 'fixtures', 'mock-mcp-server.mjs');

function runCli(dataDir: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, '--data-dir', dataDir, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const clean = result.stdout.replace(/\(node:\d+\) ExperimentalWarning:[^\n]*\n/g, '');
  return { ...result, stdout: clean, json: () => JSON.parse(clean) };
}

function seedAgents(dataDir: string): void {
  const mcp = runCli(dataDir, [
    'agent', 'add', 'mcp-mock',
    '--adapter', 'mcp',
    '--endpoint', process.execPath,
    '--args', JSON.stringify([mcpFixture]),
    '--capability', 'mcp.tools',
    '--cost', 'local',
    '--priority', '1',
  ]);
  assert.equal(mcp.status, 0, mcp.stderr);
  const stdio = runCli(dataDir, [
    'agent', 'add', 'mock',
    '--adapter', 'stdio',
    '--endpoint', process.execPath,
    '--args', JSON.stringify([mockAgent, '-p', '{{input}}']),
    '--capability', 'code.read',
    '--capability', 'doc.write',
    '--cost', 'local',
    '--priority', '2',
  ]);
  assert.equal(stdio.status, 0, stdio.stderr);
}

describe('dispatch end-to-end', () => {
  it('runs a two-phase MCP -> stdio plan with output passing and replay', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-dispatch-'));
    const dataDir = join(tmp, 'data');
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });
    try {
      seedAgents(dataDir);
      const planPath = join(tmp, 'plan.yaml');
      writeFileSync(
        planPath,
        [
          'version: 1',
          'title: two-phase demo',
          'phases:',
          '  - title: fetch via mcp',
          '    task: "phase-one payload"',
          '    agent: mcp-mock',
          '    capability: [mcp.tools]',
          '  - title: archive via stdio',
          '    task: "archive previous result"',
          '    agent: mock',
          '    capability: [code.read, doc.write]',
          '    passOutput: true',
          `    cwd: '${workDir}'`,
          '    timeout: 30000',
          '    artifacts:',
          '      collect: ["mock-output.txt"]',
          '',
        ].join('\n'),
        'utf8'
      );

      const dry = runCli(dataDir, ['dispatch', planPath, '--dry-run', '--json']);
      assert.equal(dry.status, 0, dry.stderr);
      const dryData = dry.json();
      assert.equal(dryData.dryRun, true);
      assert.equal(dryData.phases.length, 2);
      assert.equal(dryData.phases[1].passOutput, true);

      const dispatched = runCli(dataDir, ['dispatch', planPath, '--json']);
      assert.equal(dispatched.status, 0, dispatched.stderr);
      const result = dispatched.json();
      assert.equal(result.status, 'succeeded');
      assert.equal(result.completed, 2);
      assert.equal(result.total, 2);
      assert.equal(result.phases[0].agentId, 'mcp-mock');
      assert.equal(result.phases[0].exitCode, 0);
      assert.equal(result.phases[1].agentId, 'mock');
      assert.equal(result.phases[1].exitCode, 0);
      assert.deepEqual(result.phases[1].artifacts, ['mock-output.txt']);

      const archived = join(dataDir, 'runs', result.phases[1].runId, 'artifacts', 'mock-output.txt');
      const archivedText = readFileSync(archived, 'utf8');
      assert.match(archivedText, /echo: phase-one payload/);
      assert.match(archivedText, /archive previous result/);

      const plans = runCli(dataDir, ['plans', '--json']);
      assert.equal(plans.status, 0, plans.stderr);
      assert.equal(plans.json()[0].id, result.planId);

      const show = runCli(dataDir, ['plans', 'show', result.planId, '--json']);
      assert.equal(show.status, 0, show.stderr);
      assert.equal(show.json().status, 'succeeded');
      assert.equal(show.json().phases.length, 2);

      const logs = runCli(dataDir, ['logs', result.phases[1].runId]);
      assert.equal(logs.status, 0, logs.stderr);
      assert.match(logs.stdout, /Previous phase output/);

      const history = runCli(dataDir, ['history', '--json']);
      assert.equal(history.json().length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('short-circuits on failing phase and records a failed plan summary', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-dispatch-fail-'));
    const dataDir = join(tmp, 'data');
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });
    try {
      seedAgents(dataDir);
      const planPath = join(tmp, 'plan.yaml');
      writeFileSync(
        planPath,
        [
          'version: 1',
          'title: guarded plan',
          'phases:',
          '  - title: needs confirmation',
          '    task: "write files"',
          '    agent: mock',
          '    sideEffects: writes_files',
          `    cwd: '${workDir}'`,
          '  - title: never reached',
          '    task: "second phase"',
          '    agent: mock',
          '',
        ].join('\n'),
        'utf8'
      );
      const dispatched = runCli(dataDir, ['dispatch', planPath, '--json']);
      assert.equal(dispatched.status, 4);
      const result = dispatched.json();
      assert.equal(result.status, 'failed');
      assert.equal(result.completed, 0);
      assert.equal(result.phases.length, 1);
      assert.match(result.phases[0].error, /--yes/);

      const show = runCli(dataDir, ['plans', 'show', result.planId, '--json']);
      assert.equal(show.status, 0, show.stderr);
      assert.equal(show.json().status, 'failed');

      const history = runCli(dataDir, ['history', '--json']);
      assert.equal(history.json().length, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps agent edit args single-encoded', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-edit-args-'));
    const dataDir = join(tmp, 'data');
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });
    try {
      seedAgents(dataDir);
      const edited = runCli(dataDir, [
        'agent', 'edit', 'mock',
        '--args', JSON.stringify([mockAgent, '-p', '{{input}}', '--mode', 'fast']),
      ]);
      assert.equal(edited.status, 0, edited.stderr);
      const show = runCli(dataDir, ['agent', 'show', 'mock', '--json']);
      assert.equal(show.status, 0, show.stderr);
      const args = JSON.parse(show.json().argsJson);
      assert.ok(Array.isArray(args), 'argsJson must be a JSON array, not a double-encoded string');
      assert.equal(args.length, 5);
      assert.equal(args[3], '--mode');

      const run = runCli(dataDir, [
        'run',
        JSON.stringify({ version: 1, title: 'after edit', input: { prompt: 'still works' }, sideEffects: 'none' }),
        '--agent', 'mock',
        '--cwd', workDir,
        '--json',
      ]);
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.json().stdout, /still works/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
