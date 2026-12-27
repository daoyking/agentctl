import type { Registry } from '../core/registry.js';
import type { Trace } from '../core/trace.js';
import { renderTui } from './render.js';
import {
  createTuiState,
  reduceTui,
  setLines,
  setRuns,
  type LogStream,
  type TuiKey,
  type TuiState,
} from './state.js';

export class KeyDecoder {
  private buffer = '';

  get pendingEscape(): boolean {
    return this.buffer === '\x1b';
  }

  flushEscape(): TuiKey | null {
    if (!this.pendingEscape) return null;
    this.buffer = '';
    return { kind: 'escape' };
  }

  push(data: string): TuiKey[] {
    this.buffer += data;
    const keys: TuiKey[] = [];
    while (this.buffer) {
      const key = this.consumeOne();
      if (!key) break;
      keys.push(key);
    }
    return keys;
  }

  private consumeOne(): TuiKey | null {
    const buf = this.buffer;
    if (buf === '\x1b') return null; // wait to distinguish Esc from a split CSI sequence
    if (buf.startsWith('\x1b[')) {
      const match = /^\x1b\[([0-9;~A-Za-z]+)/.exec(buf);
      if (!match) {
        if (buf.length > 8) {
          this.buffer = buf.slice(1);
          return { kind: 'char', value: buf[0] };
        }
        return null;
      }
      const seq = match[1];
      this.buffer = buf.slice(match[0].length);
      switch (seq) {
        case 'A': return { kind: 'up' };
        case 'B': return { kind: 'down' };
        case 'C': return { kind: 'nextRun' };
        case 'D': return { kind: 'prevRun' };
        case 'Z': return { kind: 'prevStream' };
        case 'H':
        case '1~': return { kind: 'home' };
        case 'F':
        case '4~': return { kind: 'end' };
        case '5~': return { kind: 'pageUp' };
        case '6~': return { kind: 'pageDown' };
        default: return { kind: 'refresh' };
      }
    }
    const ch = buf[0];
    this.buffer = buf.slice(1);
    switch (ch) {
      case '\x03': return { kind: 'ctrlC' };
      case '\t': return { kind: 'nextStream' };
      case '\r':
      case '\n': return { kind: 'enter' };
      case '\x7f':
      case '\x08': return { kind: 'backspace' };
      case '\x1b': return { kind: 'escape' };
      default: {
        const cp = ch.codePointAt(0) || 0;
        if (cp < 0x20) return { kind: 'refresh' };
        return { kind: 'char', value: ch };
      }
    }
  }
}

export function splitLogLines(content: string): string[] {
  if (!content) return [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export interface TuiAppOptions {
  trace: Trace;
  registry: Registry;
  initialRunId?: string;
  stream?: LogStream;
  width?: number;
  height?: number;
  pollMs?: number;
  interactive?: boolean;
  color?: boolean;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

export function loadTuiLines(trace: Trace, runId: string, stream: LogStream): string[] {
  return splitLogLines(trace.readLog(runId, stream) || '');
}

export async function startTui(options: TuiAppOptions): Promise<TuiState> {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const interactive = options.interactive ?? (!!stdin.isTTY && !!stdout.isTTY);
  const color = options.color ?? (interactive && !process.env.NO_COLOR);
  const runs = options.registry.listRuns(50);

  let state = createTuiState({
    runs,
    activeRunId: options.initialRunId,
    stream: options.stream,
    width: options.width || stdout.columns || 100,
    height: options.height || stdout.rows || 24,
  });
  const currentRunId = () => state.runs[state.selected]?.id;
  const readLines = () => (currentRunId() ? loadTuiLines(options.trace, currentRunId()!, state.stream) : []);
  state = setLines(state, readLines());

  const draw = () => {
    const frame = renderTui(state, { color });
    if (interactive) stdout.write('\x1b[?25l\x1b[H' + frame + '\x1b[J');
    else stdout.write(frame + '\n');
  };

  if (!interactive) {
    draw();
    return state;
  }

  const decoder = new KeyDecoder();
  let escapeTimer: NodeJS.Timeout | null = null;
  const handleKeys = (keys: TuiKey[]) => {
    for (const key of keys) {
      const beforeRun = currentRunId();
      const beforeStream = state.stream;
      state = reduceTui(state, key);
      if (state.quit) return;
      if (key.kind === 'refresh') {
        state = setRuns(state, options.registry.listRuns(50), options.initialRunId);
        state = { ...state, message: 'Refreshed' };
      }
      if (currentRunId() !== beforeRun || state.stream !== beforeStream || key.kind === 'refresh') {
        state = setLines(state, readLines());
      }
      draw();
    }
  };
  const onData = (chunk: Buffer | string) => {
    handleKeys(decoder.push(chunk.toString('utf8')));
    if (decoder.pendingEscape) {
      if (escapeTimer) clearTimeout(escapeTimer);
      escapeTimer = setTimeout(() => {
        escapeTimer = null;
        const key = decoder.flushEscape();
        if (key) handleKeys([key]);
      }, 80);
    } else if (escapeTimer) {
      clearTimeout(escapeTimer);
      escapeTimer = null;
    }
  };

  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', onData);
  draw();

  const timer = setInterval(() => {
    if (state.quit) return;
    const latest = options.registry.listRuns(50);
    state = setRuns(state, latest);
    state = setLines(state, readLines());
    draw();
  }, options.pollMs || 500);

  try {
    await new Promise<void>((resolvePromise) => {
      const check = setInterval(() => {
        if (state.quit) {
          clearInterval(check);
          resolvePromise();
        }
      }, 50);
    });
  } finally {
    clearInterval(timer);
    if (escapeTimer) clearTimeout(escapeTimer);
    stdin.off('data', onData);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write('\x1b[?25h\x1b[0m\n');
  }
  return state;
}
