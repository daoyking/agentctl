import { clampScroll, LOG_STREAMS, visibleLogHeight, type TuiState } from './state.js';

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  red: '\x1b[1;31m',
};

function charWidth(cp: number): number {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    cp >= 0x20000
  )
    ? 2
    : 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) || 0;
    width += charWidth(cp);
  }
  return width;
}

export function stripAnsi(text: string): string {
  return text
    .replace(ANSI_RE, '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function fit(text: string, width: number): string {
  const clean = stripAnsi(text);
  if (width <= 0) return '';
  let out = '';
  let used = 0;
  for (const ch of clean) {
    const w = charWidth(ch.codePointAt(0) || 0);
    if (used + w > width) break;
    out += ch;
    used += w;
  }
  if (used < displayWidth(clean)) {
    const ellipsis = width === 1 ? '…' : '…';
    if (width > 1) out = out.slice(0, Array.from(out).length - 1);
    out += ellipsis;
    used = displayWidth(out);
  }
  return out + ' '.repeat(Math.max(0, width - used));
}

export function highlight(text: string, query: string, color: boolean): string {
  if (!color || !query) return text;
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return text;
  return text.slice(0, at) + C.red + text.slice(at, at + query.length) + C.reset + text.slice(at + query.length);
}

function styled(text: string, codes: string, color: boolean): string {
  return color ? `${codes}${text}${C.reset}` : text;
}

function headerRow(state: TuiState, color: boolean): string {
  const run = state.runs[state.selected];
  const label = run
    ? `${run.id} · ${run.agentId} · exit ${run.exitCode ?? '-'} · ${run.durationMs ?? '-'}ms`
    : 'no runs recorded';
  return styled(fit(` agentctl TUI  ${label}`, state.width), C.bold + C.cyan, color);
}

function tabsRow(state: TuiState, color: boolean): string {
  const tabs = LOG_STREAMS.map((s, i) => {
    const label = `${i + 1} ${s}`;
    return s === state.stream ? styled(`[${label}]`, C.bold + C.yellow, color) : ` ${label} `;
  }).join(' ');
  const matchInfo = state.query
    ? ` match ${state.matchCursor >= 0 ? state.matchCursor + 1 : 0}/${state.matches.length}`
    : '';
  const right = `follow ${state.follow ? 'ON ' : 'OFF'}${matchInfo}`;
  const leftWidth = Math.max(0, state.width - displayWidth(right) - 3);
  return styled(fit(tabs, leftWidth), C.dim, color) + ' │ ' + styled(right, C.dim, color);
}

function statusRow(state: TuiState, color: boolean): string {
  const text = state.searchOpen
    ? `/${state.query}_  (Enter apply · Esc cancel)`
    : state.message ||
      `lines ${state.lines.length} · scroll ${state.scroll + 1}-${Math.min(state.lines.length, state.scroll + visibleLogHeight(state))} · runs ${state.runs.length}`;
  return styled(fit(` ${text}`, state.width), C.dim, color);
}

function hintsRow(state: TuiState, color: boolean): string {
  const hints =
    state.width >= 100
      ? ' ↑↓/jk scroll · PgUp/PgDn page · ←→/1-3 stream · [/] run · f follow · / search · r refresh · q quit'
      : ' ↑↓/jk scroll · ←→/1-3 stream · [/] run · f follow · / search · q quit';
  return styled(fit(hints, state.width), C.dim, color);
}

function compactId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 11)}…${id.slice(-4)}`;
}

export function renderTui(state: TuiState, options: { color?: boolean } = {}): string {
  const color = !!options.color;
  const width = Math.max(20, state.width);
  const height = Math.max(6, state.height);
  const normalized = clampScroll({ ...state, width, height });
  const bodyHeight = visibleLogHeight(normalized);
  const sidebarWidth = Math.min(30, Math.max(16, Math.floor(width * 0.28)));
  const gutter = 6;
  const logWidth = Math.max(0, width - sidebarWidth - 1 - gutter);
  const rows: string[] = [headerRow(normalized, color), tabsRow(normalized, color)];

  const sidebarTop = Math.min(
    Math.max(0, normalized.runs.length - bodyHeight),
    Math.max(0, normalized.selected - Math.floor(bodyHeight / 3))
  );
  for (let row = 0; row < bodyHeight; row++) {
    const idx = sidebarTop + row;
    const run = normalized.runs[idx];
    let left: string;
    if (run) {
      const marker = idx === normalized.selected ? '>' : ' ';
      const content = fit(`${marker} ${compactId(run.id)} ${run.agentId} ${run.exitCode ?? '-'}`, sidebarWidth);
      left = idx === normalized.selected ? styled(content, C.reverse, color) : styled(content, C.dim, color);
    } else {
      left = ' '.repeat(sidebarWidth);
    }
    const lineIdx = normalized.scroll + row;
    const line = normalized.lines[lineIdx];
    let right: string;
    if (line === undefined) {
      const placeholder = row === 0 && !normalized.lines.length ? styled(fit('(no log output)', logWidth), C.dim, color) : ' '.repeat(logWidth);
      right = ' '.repeat(gutter) + placeholder;
    } else {
      const isMatch = normalized.query.length > 0 && normalized.matches.includes(lineIdx);
      const gutterMark = isMatch ? '*' : ' ';
      const num = styled(`${gutterMark}${String(lineIdx + 1).padStart(4)} `, isMatch ? C.yellow : C.dim, color);
      const content = highlight(fit(line, logWidth), normalized.query, color);
      right = num + content;
    }
    rows.push(`${left}│${right}`);
  }

  rows.push(statusRow(normalized, color));
  rows.push(hintsRow(normalized, color));
  return rows.join('\n');
}
