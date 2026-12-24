#!/usr/bin/env node
// Example local report agent for agentctl dispatch demos.
// Consumes the previous phase output embedded in the prompt and writes a Markdown report.
import { mkdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const prompt = args.includes('-p') ? args[args.indexOf('-p') + 1] : args.join(' ');
const match = prompt.match(/Previous phase output:\n([\s\S]*?)\n\nTask:/);
const previous = match ? match[1].trim() : '';
let metrics = null;
try {
  metrics = JSON.parse(previous);
} catch {
  metrics = null;
}

const lines = [
  '# 本地 Agent 控制平面巡检报告',
  '',
  `生成时间：${new Date().toISOString()}`,
  '',
  '## 上一阶段产出（MCP 计算结果）',
  '',
  '```json',
  previous || '(none)',
  '```',
  '',
  '## 摘要',
  '',
];
if (metrics && typeof metrics.total === 'number') {
  lines.push(`- 注册 Agent 总数：**${metrics.total}**`);
  lines.push(`- 在线 Agent：**${metrics.online ?? '-'}**`);
  if (typeof metrics.ratio === 'number') lines.push(`- 可用率：**${(metrics.ratio * 100).toFixed(0)}%**`);
  if (Array.isArray(metrics.byHealth)) {
    lines.push('');
    lines.push('| 状态 | 数量 |');
    lines.push('| --- | ---: |');
    for (const row of metrics.byHealth) lines.push(`| ${row.health} | ${row.count} |`);
  }
} else {
  lines.push('- 未解析到结构化指标，已原样归档上一阶段输出。');
}
lines.push('', '---', '由 `agentctl dispatch` 两阶段编排生成。', '');

mkdirSync('out', { recursive: true });
writeFileSync('out/agentctl-dispatch-report.md', lines.join('\n'), 'utf8');
process.stdout.write(
  JSON.stringify({
    ok: true,
    report: 'out/agentctl-dispatch-report.md',
    metrics,
  }) + '\n'
);
