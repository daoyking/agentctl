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

function runCli(dataDir: string, args: string[], cwd?: string) {
  const result = spawnSync(process.execPath, [cli, '--data-dir', dataDir, ...args], {
    cwd: cwd || root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const clean = result.stdout.replace(/\(node:\d+\) ExperimentalWarning:[^\n]*\n/g, '');
  return { ...result, stdout: clean, json: () => JSON.parse(clean) };
}

describe('CLI end-to-end', () => {
  it('scans, routes, dispatches and archives artifacts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-e2e-'));
    const dataDir = join(tmp, 'data');
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });
    try {
      const scan = runCli(dataDir, ['scan', '--json']);
      assert.equal(scan.status, 0, scan.stderr);
      const scanData = scan.json();
      assert.ok(scanData.diff.added.length >= 10);

      const status = runCli(dataDir, ['status', '--json']);
      assert.equal(status.status, 0, status.stderr);
      const statusData = status.json();
      assert.ok(statusData.total >= 20);
      assert.equal(statusData.agents.find((a: { id: string }) => a.id === 'ollama').health, 'online');
      // OmniRoute may be running on the host; assert discovery rather than a fixed health state.
      assert.ok(statusData.agents.some((a: { id: string }) => a.id === 'omniroute'));

      const add = runCli(dataDir, [
        'agent', 'add', 'mock',
        '--adapter', 'stdio',
        '--endpoint', process.execPath,
        '--args', JSON.stringify([mockAgent, '-p', '{{input}}']),
        '--capability', 'code.read',
        '--capability', 'doc.write',
        '--cost', 'local',
        '--priority', '10',
      ]);
      assert.equal(add.status, 0, add.stderr);

      const route = runCli(dataDir, [
        'route', '审阅设计文档',
        '--capability', 'code.read',
        '--capability', 'doc.write',
        '--json',
      ]);
      assert.equal(route.status, 0, route.stderr);
      const decision = route.json();
      assert.equal(decision.selectedAgentId, 'mock');
      assert.ok(decision.ranked[0].reasons.length > 0);

      const taskFile = join(tmp, 'task.yaml');
      writeFileSync(
        taskFile,
        [
          'version: 1',
          'title: mock dispatch',
          'input:',
          '  prompt: hello agentctl',
          'sideEffects: none',
          'artifacts:',
          '  collect: ["mock-output.txt"]',
          '',
        ].join('\n'),
        'utf8'
      );

      const run = runCli(dataDir, ['run', taskFile, '--agent', 'mock', '--cwd', workDir, '--json']);
      assert.equal(run.status, 0, run.stderr);
      const outcome = run.json();
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(outcome.artifacts, ['mock-output.txt']);
      assert.match(outcome.stdout, /hello agentctl/);
      const archived = join(dataDir, 'runs', outcome.runId, 'artifacts', 'mock-output.txt');
      assert.match(readFileSync(archived, 'utf8'), /echo: hello agentctl/);

      const logs = runCli(dataDir, ['logs', outcome.runId]);
      assert.equal(logs.status, 0, logs.stderr);
      assert.match(logs.stdout, /hello agentctl/);

      const history = runCli(dataDir, ['history', '--json']);
      assert.equal(history.status, 0, history.stderr);
      assert.equal(history.json().length, 1);

      const guarded = runCli(dataDir, [
        'run',
        JSON.stringify({
          version: 1,
          title: 'guarded',
          input: { prompt: 'hello' },
          sideEffects: 'writes_files',
        }),
        '--agent', 'mock',
        '--cwd', workDir,
        '--json',
      ]);
      assert.equal(guarded.status, 4);
      assert.match(guarded.stdout, /--yes/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers MCP tools, calls them and dispatches an MCP task', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-mcp-e2e-'));
    const dataDir = join(tmp, 'data');
    const mcpFixture = join(here, 'fixtures', 'mock-mcp-server.mjs');
    try {
      const add = runCli(dataDir, [
        'agent', 'add', 'mcp-mock',
        '--adapter', 'mcp',
        '--endpoint', process.execPath,
        '--args', JSON.stringify([mcpFixture]),
        '--capability', 'mcp.tools',
        '--priority', '1',
      ]);
      assert.equal(add.status, 0, add.stderr);

      const tools = runCli(dataDir, ['mcp', 'tools', 'mcp-mock', '--json']);
      assert.equal(tools.status, 0, tools.stderr);
      const toolList = tools.json();
      assert.deepEqual(toolList.map((t: { name: string }) => t.name), ['echo', 'fail']);

      const detail = runCli(dataDir, ['status', 'mcp-mock', '--json']);
      assert.equal(detail.status, 0, detail.stderr);
      const detailData = detail.json();
      assert.equal(detailData.agent.health, 'online');
      assert.equal(detailData.probes[0].detail.toolCount, 2);

      const call = runCli(dataDir, [
        'mcp', 'call', 'mcp-mock', 'echo',
        '--args', '{"text":"cli call"}',
        '--json',
      ]);
      assert.equal(call.status, 0, call.stderr);
      assert.equal(call.json().text, 'echo: cli call');

      const failed = runCli(dataDir, ['mcp', 'call', 'mcp-mock', 'fail', '--json']);
      assert.equal(failed.status, 7);
      assert.equal(failed.json().isError, true);

      const run = runCli(dataDir, [
        'run',
        JSON.stringify({
          version: 1,
          title: 'mcp dispatch',
          input: { prompt: 'via run' },
          sideEffects: 'none',
        }),
        '--agent', 'mcp-mock',
        '--json',
      ]);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.json().exitCode, 0);
      assert.match(run.json().stdout, /echo: via run/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
