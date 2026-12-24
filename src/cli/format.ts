export function emit(data: unknown, json: boolean, render: () => void): void {
  if (json) console.log(JSON.stringify(data, null, 2));
  else render();
}

export function pad(value: string, width: number): string {
  const str = value ?? '';
  return str.length >= width ? str.slice(0, width) : str + ' '.repeat(width - str.length);
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] || '').length)));
  const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i])).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

export function shorten(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1) + '…';
}
