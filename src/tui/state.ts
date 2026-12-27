import type { RunRecord } from '../core/types.js';

export type LogStream = 'stdout' | 'stderr' | 'timeline';
export const LOG_STREAMS: readonly LogStream[] = ['stdout', 'stderr', 'timeline'];

export type TuiKey =
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'pageUp' }
  | { kind: 'pageDown' }
  | { kind: 'home' }
  | { kind: 'end' }
  | { kind: 'prevRun' }
  | { kind: 'nextRun' }
  | { kind: 'prevStream' }
  | { kind: 'nextStream' }
  | { kind: 'enter' }
  | { kind: 'escape' }
  | { kind: 'backspace' }
  | { kind: 'char'; value: string }
  | { kind: 'ctrlC' }
  | { kind: 'refresh' };

export interface TuiState {
  runs: RunRecord[];
  selected: number;
  stream: LogStream;
  lines: string[];
  scroll: number;
  follow: boolean;
  searchOpen: boolean;
  query: string;
  matches: number[];
  matchCursor: number;
  message: string;
  quit: boolean;
  width: number;
  height: number;
}

export function createTuiState(options: {
  runs?: RunRecord[];
  activeRunId?: string;
  stream?: LogStream;
  width?: number;
  height?: number;
} = {}): TuiState {
  const runs = options.runs || [];
  const selected = options.activeRunId
    ? Math.max(0, runs.findIndex((r) => r.id === options.activeRunId))
    : 0;
  return {
    runs,
    selected,
    stream: options.stream || 'stdout',
    lines: [],
    scroll: 0,
    follow: true,
    searchOpen: false,
    query: '',
    matches: [],
    matchCursor: -1,
    message: '',
    quit: false,
    width: options.width || 100,
    height: options.height || 24,
  };
}

export function visibleLogHeight(state: TuiState): number {
  return Math.max(1, state.height - 4);
}

export function clampScroll(state: TuiState): TuiState {
  const maxScroll = Math.max(0, state.lines.length - visibleLogHeight(state));
  const scroll = state.follow ? maxScroll : Math.min(Math.max(0, state.scroll), maxScroll);
  return scroll === state.scroll ? state : { ...state, scroll };
}

export function findMatches(lines: string[], query: string): number[] {
  if (!query) return [];
  const needle = query.toLowerCase();
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needle)) out.push(i);
  }
  return out;
}

export function setLines(state: TuiState, lines: string[]): TuiState {
  const matches = findMatches(lines, state.query);
  const matchCursor = matches.length ? Math.min(Math.max(0, state.matchCursor), matches.length - 1) : -1;
  return clampScroll({ ...state, lines, matches, matchCursor });
}

export function setRuns(state: TuiState, runs: RunRecord[], activeRunId?: string): TuiState {
  const currentId = state.runs[state.selected]?.id;
  let selected = currentId ? runs.findIndex((r) => r.id === currentId) : -1;
  if (activeRunId) {
    const idx = runs.findIndex((r) => r.id === activeRunId);
    if (idx >= 0) selected = idx;
  }
  if (selected < 0) selected = 0;
  return { ...state, runs, selected };
}

export function selectRun(state: TuiState, index: number): TuiState {
  if (!state.runs.length) return state;
  const selected = Math.min(Math.max(0, index), state.runs.length - 1);
  if (selected === state.selected) return state;
  return {
    ...state,
    selected,
    scroll: 0,
    matchCursor: -1,
    follow: true,
    message: `Selected ${state.runs[selected].id}`,
  };
}

export function setStream(state: TuiState, stream: LogStream): TuiState {
  if (stream === state.stream) return state;
  return { ...state, stream, scroll: 0, matchCursor: -1, message: `Stream: ${stream}` };
}

function jumpToMatch(state: TuiState, direction: 1 | -1): TuiState {
  if (!state.matches.length) return { ...state, message: `No matches for "${state.query}"` };
  const next =
    state.matchCursor < 0
      ? direction === 1
        ? state.matches.find((m) => m >= state.scroll) ?? state.matches[0]
        : state.matches[state.matches.length - 1]
      : state.matches[(state.matchCursor + direction + state.matches.length) % state.matches.length];
  const cursor = state.matches.indexOf(next);
  const page = visibleLogHeight(state);
  const scroll = Math.min(
    Math.max(0, state.lines.length - page),
    Math.max(0, next - Math.floor(page / 2))
  );
  return clampScroll({
    ...state,
    scroll,
    follow: false,
    matchCursor: cursor,
    message: `Match ${cursor + 1}/${state.matches.length} at line ${next + 1}`,
  });
}

export function reduceTui(state: TuiState, key: TuiKey): TuiState {
  if (state.quit) return state;
  const page = visibleLogHeight(state);

  if (state.searchOpen) {
    if (key.kind === 'escape') return { ...state, searchOpen: false, message: 'Search cancelled' };
    if (key.kind === 'enter') {
      const matches = findMatches(state.lines, state.query);
      const next = { ...state, searchOpen: false, matches, matchCursor: -1 };
      return matches.length ? jumpToMatch(next, 1) : { ...next, message: `No matches for "${state.query}"` };
    }
    if (key.kind === 'backspace') {
      const query = state.query.slice(0, -1);
      return { ...state, query, matches: findMatches(state.lines, query), matchCursor: -1 };
    }
    if (key.kind === 'char') {
      const query = state.query + key.value;
      return { ...state, query, matches: findMatches(state.lines, query), matchCursor: -1 };
    }
    return state;
  }

  switch (key.kind) {
    case 'ctrlC':
    case 'char':
      if (key.kind === 'ctrlC' || key.value === 'q') return { ...state, quit: true };
      if (key.value === '/') return { ...state, searchOpen: true, query: '', matches: [], matchCursor: -1 };
      if (key.value === 'n') return jumpToMatch(state, 1);
      if (key.value === 'N') return jumpToMatch(state, -1);
      if (key.value === 'f') return clampScroll({ ...state, follow: !state.follow, message: state.follow ? 'Follow OFF' : 'Follow ON' });
      if (key.value === 'r') return { ...state, message: 'Refreshing...' };
      if (key.value === '1') return setStream(state, 'stdout');
      if (key.value === '2') return setStream(state, 'stderr');
      if (key.value === '3') return setStream(state, 'timeline');
      if (key.value === 'j') return clampScroll({ ...state, scroll: state.scroll + 1, follow: false });
      if (key.value === 'k') return clampScroll({ ...state, scroll: state.scroll - 1, follow: false });
      if (key.value === 'J') return clampScroll({ ...state, scroll: state.scroll + page, follow: false });
      if (key.value === 'K') return clampScroll({ ...state, scroll: state.scroll - page, follow: false });
      if (key.value === 'g') return { ...state, scroll: 0, follow: false, message: 'Top' };
      if (key.value === 'G') return clampScroll({ ...state, scroll: state.lines.length, follow: true, message: 'Bottom' });
      if (key.value === '[') return selectRun(state, state.selected - 1);
      if (key.value === ']') return selectRun(state, state.selected + 1);
      return state;
    case 'up':
      return clampScroll({ ...state, scroll: state.scroll - 1, follow: false });
    case 'down':
      return clampScroll({ ...state, scroll: state.scroll + 1, follow: false });
    case 'pageUp':
      return clampScroll({ ...state, scroll: state.scroll - page, follow: false });
    case 'pageDown':
      return clampScroll({ ...state, scroll: state.scroll + page, follow: false });
    case 'home':
      return { ...state, scroll: 0, follow: false, message: 'Top' };
    case 'end':
      return clampScroll({ ...state, scroll: state.lines.length, follow: true, message: 'Bottom' });
    case 'prevRun':
      return selectRun(state, state.selected - 1);
    case 'nextRun':
      return selectRun(state, state.selected + 1);
    case 'prevStream': {
      const idx = LOG_STREAMS.indexOf(state.stream);
      return setStream(state, LOG_STREAMS[(idx - 1 + LOG_STREAMS.length) % LOG_STREAMS.length]);
    }
    case 'nextStream': {
      const idx = LOG_STREAMS.indexOf(state.stream);
      return setStream(state, LOG_STREAMS[(idx + 1) % LOG_STREAMS.length]);
    }
    case 'refresh':
      return { ...state, message: 'Refreshing...' };
    default:
      return state;
  }
}
