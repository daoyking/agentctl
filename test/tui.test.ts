import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Registry } from '../src/core/registry.js';
import { Trace } from '../src/core/trace.js';
import type { RunRecord } from '../src/core/types.js';
import { KeyDecoder, startTui, splitLogLines } from '../src/tui/app.js';
import { displayWidth, fit, renderTui, stripAnsi } from '../src/tui/render.js';
import {
  createTuiState,
  reduceTui,
  setLines,
  setRuns,
  type TuiKey,
  type TuiState,
} from '../src/tui/state.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const cli = join(root, 'dist', 'cli', 'index.js');

function runRecord(id: string, agentId = 'mock-agent'): RunRecord {
  return {
    id,
    taskId: 'task-1',
    agentId,
    attempt: 1,
    startedAt: '2026-12-27T10:00:00.000Z',
    endedAt: '2026-12-27T10:00:01.000Z',
    exitCode: 0,
    durationMs: 120,
    memPeakMb: null,
    logPath: null,
    artifactsDir: null,
    error: null,
  };
}

function press(state: TuiState, ...keys: TuiKey[]): TuiState {
  return keys.reduce(reduceTui, state);
}

describe('TUI state & renderer', () => {
  it('renders a fixed-size frame with header, tabs, runs, logs and hints', () => {
    let state = createTuiState({
      runs: [runRecord('run_aaa', 'agent-a'), runRecord('run_bbb', 'agent-b')],
      width: 80,
      height: 12,
    });
    state = setLines(state, ['first line', 'second line', '中文日志']);
    const frame = renderTui(state);
    const rows = frame.split('\n');

    assert.equal(rows.length, 12);
    for (const row of rows) assert.equal(displayWidth(row), 80);
    assert.match(rows[0], /agentctl TUI.*run_aaa.*agent-a/);
    assert.match(rows[1], /\[1 stdout\].*follow ON/);
    assert.match(rows[2], /> run_aaa.*first line/);
    assert.match(rows[3], /run_bbb.*second line/);
    assert.match(rows[4], /中文日志/);
    assert.match(rows[10], /lines 3/);
    assert.match(rows[11], /q quit/);
  });

  it('renders ANSI colors only when enabled and strips ANSI from log lines', () => {
    let state = createTuiState({ runs: [runRecord('run_aaa')], width: 70, height: 10 });
    state = setLines(state, ['\x1b[31mred text\x1b[0m ok']);
    const plain = renderTui(state, { color: false });
    const colored = renderTui(state, { color: true });
    assert.equal(plain.includes('\x1b['), false);
    assert.match(plain, /red text ok/);
    assert.ok(colored.includes('\x1b['));
    for (const row of colored.split('\n')) assert.equal(displayWidth(stripAnsi(row)), 70);
    assert.equal(displayWidth(fit('中文标题', 8)), 8);
  });

  it('navigates scroll, follow, streams and runs with clamped bounds', () => {
    let state = createTuiState({
      runs: [runRecord('run_1'), runRecord('run_2')],
      width: 60,
      height: 8,
    });
    state = setLines(state, Array.from({ length: 20 }, (_, i) => `line ${i + 1}`));
    assert.equal(state.scroll, 16); // follow starts at bottom (visible height 4)

    state = press(state, { kind: 'home' });
    assert.equal(state.scroll, 0);
    assert.equal(state.follow, false);
    state = press(state, { kind: 'down' }, { kind: 'char', value: 'j' });
    assert.equal(state.scroll, 2);
    state = press(state, { kind: 'pageDown' });
    assert.equal(state.scroll, 6);
    state = press(state, { kind: 'char', value: 'G' });
    assert.equal(state.follow, true);
    assert.equal(state.scroll, 16);

    state = press(state, { kind: 'char', value: '2' });
    assert.equal(state.stream, 'stderr');
    state = press(state, { kind: 'nextStream' });
    assert.equal(state.stream, 'timeline');
    state = press(state, { kind: 'prevStream' });
    assert.equal(state.stream, 'stderr');
    state = press(state, { kind: 'char', value: ']' });
    assert.equal(state.selected, 1);
    assert.equal(state.follow, true);
  });

  it('searches log lines and cycles through matches', () => {
    let state = createTuiState({ width: 80, height: 10 });
    state = setLines(state, ['alpha', 'needle one', 'beta', 'NEEDLE two', 'gamma']);
    state = press(
      state,
      { kind: 'char', value: '/' },
      ...Array.from('needle').map((value) => ({ kind: 'char' as const, value })),
      { kind: 'enter' }
    );
    assert.equal(state.searchOpen, false);
    assert.deepEqual(state.matches, [1, 3]);
    assert.equal(state.matchCursor, 0);
    assert.match(state.message, /Match 1\/2 at line 2/);
    assert.match(renderTui(state, { color: true }), /\x1b\[1;31mneedle\x1b\[0m/);

    state = press(state, { kind: 'char', value: 'n' });
    assert.equal(state.matchCursor, 1);
    assert.match(state.message, /Match 2\/2 at line 4/);
    state = press(state, { kind: 'char', value: 'N' });
    assert.equal(state.matchCursor, 0);

    state = press(state, { kind: 'char', value: '/' }, { kind: 'char', value: 'z' }, { kind: 'backspace' }, { kind: 'escape' });
    assert.equal(state.query, '');
    state = press(state, { kind: 'char', value: '/' }, { kind: 'char', value: 'z' }, { kind: 'escape' });
    assert.equal(state.query, 'z');
  });

  it('keeps selection by run id on refresh and quits on q or Ctrl+C', () => {
    let state = createTuiState({ runs: [runRecord('run_1'), runRecord('run_2')], activeRunId: 'run_2' });
    assert.equal(state.selected, 1);
    state = setRuns(state, [runRecord('run_1'), runRecord('run_2')]);
    assert.equal(state.selected, 1);
    assert.equal(press(state, { kind: 'char', value: 'q' }).quit, true);
    assert.equal(press(state, { kind: 'ctrlC' }).quit, true);
  });

  it('decodes escape sequences and split UTF-8 chunks', () => {
    const decoder = new KeyDecoder();
    assert.deepEqual(decoder.push('\x1b[A\x1b[B\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[D\x1b[C\x1b[Z\t'), [
      { kind: 'up' },
      { kind: 'down' },
      { kind: 'pageUp' },
      { kind: 'pageDown' },
      { kind: 'home' },
      { kind: 'end' },
      { kind: 'prevRun' },
      { kind: 'nextRun' },
      { kind: 'prevStream' },
      { kind: 'nextStream' },
    ]);
    assert.deepEqual(decoder.push('\x1b'), []);
    assert.deepEqual(decoder.push('[A'), [{ kind: 'up' }]);
    assert.deepEqual(decoder.push('中文\r\x7f\x03'), [
      { kind: 'char', value: '中' },
      { kind: 'char', value: '文' },
      { kind: 'enter' },
      { kind: 'backspace' },
      { kind: 'ctrlC' },
    ]);
    assert.deepEqual(splitLogLines('a\r\nb\n'), ['a', 'b']);
  });
});

class FakeStdin extends EventEmitter {
  isTTY = true;
  rawMode = false;
  setRawMode(value: boolean): this {
    this.rawMode = value;
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  send(data: string): void {
    this.emit('data', Buffer.from(data));
  }
}

class FakeStdout extends EventEmitter {
  isTTY = true;
  columns = 90;
  rows = 16;
  chunks: string[] = [];
  write(text: string): boolean {
    this.chunks.push(text);
    return true;
  }
  get output(): string {
    return this.chunks.join('');
  }
}

describe('TUI app & CLI integration', () => {
  function seedData(dataDir: string): { runId: string; registry: Registry; trace: Trace } {
    const registry = new Registry(join(dataDir, 'registry.db'));
    const trace = new Trace(join(dataDir, 'runs'));
    registry.createTask(
      { version: 1, id: 'task-hello', title: 'hello', input: { prompt: 'hello' }, sideEffects: 'none' },
      null,
      'completed'
    );
    const run = registry.createRun('task-hello', 'mock-agent');
    trace.prepare(run.id, { taskTitle: 'hello' });
    trace.appendLog(run.id, { at: new Date().toISOString(), stream: 'stdout', text: 'hello TUI\n' });
    trace.appendLog(run.id, { at: new Date().toISOString(), stream: 'stderr', text: 'warn TUI\n' });
    trace.event(run.id, 'run.finished', { exitCode: 0 });
    registry.finishRun(run.id, { exitCode: 0, durationMs: 42 });
    return { runId: run.id, registry, trace };
  }

  it('renders a static snapshot on non-TTY and restores terminal in interactive mode', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-tui-'));
    try {
      const dataDir = join(tmp, 'data');
      const { runId, registry, trace } = seedData(dataDir);
      const stdout = new FakeStdout();
      const nonTty = new FakeStdin();
      nonTty.isTTY = false;
      stdout.isTTY = false;
      const state = await startTui({
        registry,
        trace,
        width: 80,
        height: 12,
        stdin: nonTty as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
      });
      assert.equal(state.selected, 0);
      assert.match(stdout.output, /hello TUI/);
      assert.equal(stdout.output.includes('\x1b['), false);

      const interactiveIn = new FakeStdin();
      const interactiveOut = new FakeStdout();
      const running = startTui({
        registry,
        trace,
        interactive: true,
        pollMs: 60_000,
        stdin: interactiveIn as unknown as NodeJS.ReadStream,
        stdout: interactiveOut as unknown as NodeJS.WriteStream,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(interactiveIn.rawMode, true);
      interactiveIn.send('2fq');
      const finalState = await running;
      assert.equal(finalState.quit, true);
      assert.equal(finalState.stream, 'stderr');
      assert.equal(finalState.follow, false);
      assert.match(interactiveOut.output, /\[2 stderr\]/);
      assert.match(interactiveOut.output, /Follow OFF/);
      assert.match(interactiveOut.output, /warn TUI/);
      assert.equal(interactiveIn.rawMode, false);
      assert.match(interactiveOut.output, /\x1b\[\?25h/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serves tui and logs --tui from the CLI', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agentctl-tui-cli-'));
    try {
      const dataDir = join(tmp, 'data');
      const { runId } = seedData(dataDir);
      const base = [cli, '--data-dir', dataDir];

      const tui = spawnSync(process.execPath, [...base, 'tui', runId, '--width', '80', '--height', '12'], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(tui.status, 0, tui.stderr);
      assert.match(tui.stdout, /agentctl TUI/);
      assert.match(tui.stdout, /hello TUI/);

      const logsTui = spawnSync(process.execPath, [...base, 'logs', runId, '--tui', '--stream', 'stderr'], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(logsTui.status, 0, logsTui.stderr);
      assert.match(logsTui.stdout, /\[2 stderr\]/);
      assert.match(logsTui.stdout, /warn TUI/);

      const badStream = spawnSync(process.execPath, [...base, 'tui', runId, '--stream', 'nope'], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(badStream.status, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
