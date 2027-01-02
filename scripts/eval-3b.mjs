#!/usr/bin/env node
/**
 * Reproducible 3B local prompt evaluation via agentctl Gateway.
 *
 * Every prompt is dispatched through the real `agentctl chat` CLI so that
 * routing decisions, session persistence, metrics.jsonl and fallback flags
 * come from the same production code path as the workbench UI.
 *
 * Usage:
 *   node scripts/eval-3b.mjs
 *   node scripts/eval-3b.mjs --model llamacpp:jindy-local-q4 --policy local-only
 *   node scripts/eval-3b.mjs --data-dir /tmp/agentctl-eval --output-dir eval-reports
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    model: 'llamacpp:jindy-local-q4',
    policy: 'local-only',
    mode: 'model',
    dataset: join(ROOT, 'scripts/eval-3b-prompts.json'),
    outputDir: join(ROOT, 'eval-reports'),
    dataDir: null,
    cli: join(ROOT, 'dist/cli/index.js'),
    tag: '',
    propsUrl: 'http://127.0.0.1:8080/props',
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    if (!(name in opts)) throw new Error(`unknown option: ${key}`);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`missing value for ${key}`);
    opts[name] = argv[++i];
  }
  return opts;
}

function checkCase(text, checks) {
  const results = checks.map((c) => {
    let passed = false;
    let detail = '';
    try {
      switch (c.kind) {
        case 'contains':
          passed = text.toLowerCase().includes(String(c.value).toLowerCase());
          break;
        case 'not-contains':
          passed = !text.toLowerCase().includes(String(c.value).toLowerCase());
          break;
        case 'starts-with':
          passed = text.trimStart().startsWith(String(c.value));
          break;
        case 'regex':
          passed = new RegExp(c.value, 'i').test(text);
          break;
        case 'not-regex':
          passed = !new RegExp(c.value, 'i').test(text);
          break;
        case 'max-chars':
          passed = text.trim().length <= Number(c.value);
          detail = `${text.trim().length}/${c.value} 字`;
          break;
        case 'min-chars':
          passed = text.trim().length >= Number(c.value);
          detail = `${text.trim().length}/${c.value} 字`;
          break;
        case 'json-valid': {
          const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          const parsed = JSON.parse(cleaned);
          passed = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
          detail = passed ? 'parse ok' : 'not an object';
          break;
        }
        case 'json-field': {
          const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          const parsed = JSON.parse(cleaned);
          const [field, type] = String(c.value).split(':');
          const val = parsed?.[field];
          if (type === 'string') passed = typeof val === 'string';
          else if (type === 'boolean') passed = typeof val === 'boolean';
          else if (type === 'number') passed = typeof val === 'number';
          else if (type === 'array>=2') passed = Array.isArray(val) && val.length >= 2;
          else passed = val !== undefined;
          detail = `${field}: ${Array.isArray(val) ? `array(${val.length})` : typeof val}`;
          break;
        }
        default:
          throw new Error(`unknown check kind: ${c.kind}`);
      }
    } catch (err) {
      passed = false;
      detail = err instanceof Error ? err.message.slice(0, 80) : 'error';
    }
    return { label: c.label, kind: c.kind, weight: c.weight ?? 1, passed, detail };
  });
  const totalWeight = results.reduce((a, r) => a + r.weight, 0);
  const earned = results.filter((r) => r.passed).reduce((a, r) => a + r.weight, 0);
  return {
    score: totalWeight ? Math.round((earned / totalWeight) * 1000) / 10 : 0,
    passedChecks: results.filter((r) => r.passed).length,
    totalChecks: results.length,
    checks: results,
  };
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function fetchProps(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const data = await res.json();
    const params = data.default_generation_settings?.params ?? {};
    return {
      modelPath: data.model_path ?? null,
      modelAlias: data.model_alias ?? null,
      totalSlots: data.total_slots ?? null,
      chatFormat: params.chat_format ?? null,
      temperature: params.temperature ?? null,
      topP: params.top_p ?? null,
      seed: params.seed ?? null,
      buildInfo: data.build_info ?? null,
    };
  } catch {
    return null;
  }
}

function readSessionMessage(dataDir, sessionId, runId) {
  const file = join(dataDir, 'sessions', `${sessionId}.json`);
  if (!existsSync(file)) return null;
  const session = JSON.parse(readFileSync(file, 'utf8'));
  const msgs = (session.messages ?? []).filter((m) => m.role === 'assistant');
  return msgs.find((m) => m.runId === runId) ?? msgs.at(-1) ?? null;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderHtml(report) {
  const { summary, dataset, environment, cases } = report;
  const dimRows = summary.dimensions
    .map(
      (d) => `
      <tr>
        <td><span class="dim">${esc(d.label)}</span><span class="mono muted">${esc(d.id)}</span></td>
        <td class="num">${d.count}</td>
        <td><div class="bar-wrap"><div class="bar" style="width:${d.avgScore}%"></div><span>${d.avgScore}</span></div></td>
        <td class="num mono">${d.avgTps}</td>
        <td class="num mono">${d.avgDurationMs} ms</td>
        <td class="num">${d.fallbackCount}</td>
      </tr>`
    )
    .join('');

  const caseRows = cases
    .map(
      (c, i) => `
      <tr class="case-row" data-idx="${i}">
        <td class="mono muted">${String(i + 1).padStart(2, '0')}</td>
        <td><div class="case-title">${esc(c.dimensionLabel)} · ${esc(c.id)}</div><div class="prompt-preview">${esc(c.prompt)}</div></td>
        <td class="num"><span class="score ${c.score >= 80 ? 'good' : c.score >= 60 ? 'mid' : 'low'}">${c.score}</span></td>
        <td class="num mono">${c.quality.passedChecks}/${c.quality.totalChecks}</td>
        <td class="num mono">${c.durationMs} ms</td>
        <td class="num mono">${c.completionTokens}</td>
        <td class="num mono">${c.tokensPerSecond}</td>
        <td class="num">${c.fallbackUsed ? '<span class="tag warn">是</span>' : '<span class="tag ok">否</span>'}</td>
      </tr>
      <tr class="detail-row" data-detail="${i}" hidden>
        <td colspan="8">
          <div class="detail-grid">
            <div>
              <div class="detail-h">模型输出 <span class="mono muted">${esc(c.modelId ?? '-')}</span></div>
              <pre class="output">${esc(c.content || '(空输出)')}</pre>
            </div>
            <div>
              <div class="detail-h">确定性 Checker</div>
              <ul class="checks">
                ${c.quality.checks
                  .map(
                    (ck) =>
                      `<li class="${ck.passed ? 'pass' : 'fail'}"><span>${ck.passed ? '✓' : '✗'}</span> ${esc(ck.label)} <em class="mono">${esc(ck.detail)}${ck.weight > 1 ? ` ×${ck.weight}` : ''}</em></li>`
                  )
                  .join('')}
              </ul>
              <div class="detail-h" style="margin-top:14px">运行指标</div>
              <div class="mono muted small">
                session=${esc(c.sessionId)} · run=${esc(c.runId)} · wall=${c.wallMs} ms ·
                retries=${c.retries} · tokensEstimated=${c.tokensEstimated} · error=${esc(c.error ?? 'none')}
              </div>
            </div>
          </div>
        </td>
      </tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>agentctl · 3B 本地提示词评测报告</title>
<style>
:root{--bg:#060b16;--bg2:#0a1222;--panel:#0d1729;--panel2:#111e36;--border:#1d2d4a;--text:#e5eefc;--text2:#9db0cf;--muted:#647b9e;--cyan:#38bdf8;--indigo:#818cf8;--teal:#2dd4bf;--warn:#f59e0b;--crit:#f43f5e;--ok:#10b981;--mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1100px 620px at 82% -10%,rgba(56,189,248,.12),transparent 62%),radial-gradient(900px 520px at 0% 100%,rgba(129,140,248,.08),transparent 60%),var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Inter","Segoe UI",sans-serif;-apple-system-font:system-ui}
.wrap{max-width:1320px;margin:0 auto;padding:34px 28px 60px}.mono{font-family:var(--mono);font-size:12px}.muted{color:var(--muted)}.small{font-size:12px}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;border-bottom:1px solid var(--border);padding-bottom:20px;margin-bottom:26px}
.eyebrow{font-family:var(--mono);font-size:11px;letter-spacing:.16em;color:var(--cyan);text-transform:uppercase}
h1{margin:6px 0 6px;font-size:28px;letter-spacing:-.02em}h1 span{background:linear-gradient(90deg,var(--cyan),var(--indigo));-webkit-background-clip:text;background-clip:text;color:transparent}
.sub{color:var(--text2);font-size:13px}.stamp{text-align:right;font-family:var(--mono);font-size:12px;color:var(--muted);line-height:1.8}
.kpis{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin-bottom:28px}
.kpi{background:linear-gradient(160deg,var(--panel2),var(--panel));border:1px solid var(--border);border-radius:12px;padding:16px 18px;box-shadow:0 10px 28px rgba(0,0,0,.28)}
.kpi .k{font-size:11px;color:var(--muted);letter-spacing:.06em}.kpi .v{font-size:28px;font-weight:650;margin-top:6px;font-family:var(--mono);letter-spacing:-.03em}
.kpi .v.cyan{color:var(--cyan)}.kpi .v.teal{color:var(--teal)}.kpi .v.indigo{color:var(--indigo)}.kpi .v.ok{color:var(--ok)}
.kpi .d{font-size:11px;color:var(--text2);margin-top:4px}
section{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:20px 22px;margin-bottom:22px;box-shadow:0 10px 28px rgba(0,0,0,.22)}
h2{margin:0 0 14px;font-size:15px;font-weight:600;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:3px;height:15px;border-radius:2px;background:linear-gradient(var(--cyan),var(--indigo))}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:10px 10px;text-align:left;border-bottom:1px solid var(--border-soft,#16233a)}
th{font-size:11px;color:var(--muted);font-weight:600;letter-spacing:.04em;text-transform:uppercase}td.num{text-align:right;font-variant-numeric:tabular-nums}
.bar-wrap{display:flex;align-items:center;gap:8px}.bar{height:7px;border-radius:4px;background:linear-gradient(90deg,var(--cyan),var(--indigo));min-width:2px}.bar-wrap span{font-family:var(--mono);font-size:12px;color:var(--text2)}
.dim{display:inline-block;margin-right:8px}.score{display:inline-block;min-width:44px;padding:2px 7px;border-radius:6px;font-family:var(--mono);font-size:12px;text-align:center}
.score.good{background:rgba(16,185,129,.14);color:#34d399}.score.mid{background:rgba(245,158,11,.14);color:#fbbf24}.score.low{background:rgba(244,63,94,.14);color:#fb7185}
.tag{padding:1px 6px;border-radius:5px;font-size:11px}.tag.ok{background:rgba(16,185,129,.14);color:#34d399}.tag.warn{background:rgba(244,63,94,.14);color:#fb7185}
.case-row{cursor:pointer;transition:background .15s}.case-row:hover{background:rgba(56,189,248,.05)}
.case-title{font-weight:550;font-size:12.5px}.prompt-preview{color:var(--muted);font-size:11.5px;max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.detail-row td{background:#0a1324;padding:16px 12px}.detail-grid{display:grid;grid-template-columns:1.15fr 1fr;gap:22px}
.detail-h{font-size:12px;color:var(--cyan);font-family:var(--mono);margin-bottom:8px;letter-spacing:.04em}
.output{margin:0;background:#070d1a;border:1px solid var(--border);border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-word;font:12px/1.6 var(--mono);color:var(--text2);max-height:260px;overflow:auto}
.checks{list-style:none;padding:0;margin:0;font-size:12.5px}.checks li{padding:4px 0;color:var(--text2)}.checks li span{font-family:var(--mono);margin-right:6px}.checks li.pass span{color:var(--ok)}.checks li.fail span{color:var(--crit)}
.checks em{color:var(--muted);font-style:normal;margin-left:6px}
.meta-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px 24px;font-size:12.5px}
.meta-grid div{display:flex;gap:10px;border-bottom:1px dashed var(--border);padding:5px 0}.meta-grid b{color:var(--muted);font-weight:500;min-width:120px}.meta-grid span{color:var(--text2);word-break:break-all}
code{font-family:var(--mono);background:#070d1a;border:1px solid var(--border);padding:2px 6px;border-radius:5px;color:var(--cyan);font-size:11.5px}
footer{margin-top:24px;color:var(--muted);font-size:11.5px;display:flex;justify-content:space-between}
@media(max-width:900px){.kpis{grid-template-columns:repeat(2,1fr)}.detail-grid,.meta-grid{grid-template-columns:1fr}header{flex-direction:column;align-items:flex-start}.stamp{text-align:left}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">agentctl / local-first evaluation / ${esc(environment.nodeVersion)}</div>
      <h1><span>3B 本地提示词评测报告</span></h1>
      <div class="sub">${esc(dataset.name)} · 经 agentctl Gateway 真实派发 · 确定性 Checker 评分 · 零云端依赖</div>
    </div>
    <div class="stamp">${esc(report.generatedAt)}<br />${esc(environment.host)} · ${esc(environment.platform)}<br />${esc(environment.model)} / ${esc(environment.policy)} / ${esc(environment.mode)}</div>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="k">综合质量分</div><div class="v cyan">${summary.avgScore}</div><div class="d">满分 100 · ${summary.cases} 个用例</div></div>
    <div class="kpi"><div class="k">Checker 通过率</div><div class="v ok">${summary.checkPassRate}%</div><div class="d">${summary.passedChecks}/${summary.totalChecks} 项断言</div></div>
    <div class="kpi"><div class="k">平均生成吞吐</div><div class="v teal">${summary.avgTps}<small style="font-size:13px"> tok/s</small></div><div class="d">峰值 ${summary.maxTps} · ${summary.tokensEstimated ? '估算 token' : '真实 token'}</div></div>
    <div class="kpi"><div class="k">平均推理延迟</div><div class="v indigo">${summary.avgDurationMs}<small style="font-size:13px"> ms</small></div><div class="d">P95 ${summary.p95DurationMs} ms</div></div>
    <div class="kpi"><div class="k">云降级 / 错误 / 重试</div><div class="v ok">${summary.fallbackCount} / ${summary.errorCount} / ${summary.retryCount}</div><div class="d">local-only 策略 · 0 外发</div></div>
  </div>

  <section>
    <h2>维度表现</h2>
    <table>
      <thead><tr><th>维度</th><th style="text-align:right">用例</th><th>质量分</th><th style="text-align:right">tok/s</th><th style="text-align:right">平均延迟</th><th style="text-align:right">降级</th></tr></thead>
      <tbody>${dimRows}</tbody>
    </table>
  </section>

  <section>
    <h2>逐用例明细 <span class="mono muted" style="font-weight:400;margin-left:6px">点击任意行展开模型输出与断言</span></h2>
    <table>
      <thead><tr><th>#</th><th>用例 / 提示词</th><th style="text-align:right">质量分</th><th style="text-align:right">断言</th><th style="text-align:right">延迟</th><th style="text-align:right">Token</th><th style="text-align:right">tok/s</th><th style="text-align:right">降级</th></tr></thead>
      <tbody>${caseRows}</tbody>
    </table>
  </section>

  <section>
    <h2>环境与复现</h2>
    <div class="meta-grid">
      <div><b>模型 ID</b><span class="mono">${esc(environment.model)}</span></div>
      <div><b>路由策略 / 执行模式</b><span class="mono">${esc(environment.policy)} / ${esc(environment.mode)}</span></div>
      <div><b>模型文件</b><span class="mono">${esc(environment.props?.modelPath ?? 'n/a')}</span></div>
      <div><b>采样参数</b><span class="mono">temp=${esc(environment.props?.temperature ?? 'default')} · top_p=${esc(environment.props?.topP ?? 'default')} · seed=${esc(environment.props?.seed ?? 'default')}</span></div>
      <div><b>评测集版本</b><span class="mono">${esc(dataset.version)} (${esc(dataset.cases.length)} cases)</span></div>
      <div><b>执行链路</b><span class="mono">${esc(environment.cli)} → Gateway → metrics.jsonl</span></div>
      <div><b>Node / 平台</b><span class="mono">${esc(environment.nodeVersion)} · ${esc(environment.platform)} · ${esc(environment.host)}</span></div>
      <div><b>总 Token / 墙钟</b><span class="mono">${summary.totalTokens} tokens · ${summary.totalWallMs} ms</span></div>
    </div>
    <p class="small muted" style="margin:16px 0 0">复现命令：<code>node scripts/eval-3b.mjs --model ${esc(environment.model)} --policy ${esc(environment.policy)} --mode ${esc(environment.mode)}</code>（需本机 llama.cpp 服务挂载 ${esc(environment.props?.modelAlias ?? 'jindy-local-q4')}；固定 <code>--mode model</code> 以隔离 Agent 分发路径，专测 3B 模型本身）</p>
  </section>

  <footer>
    <span>agentctl · Local-First Agent Control Plane</span>
    <span class="mono">eval-3b v${esc(dataset.version)}</span>
  </footer>
</div>
<script>
document.querySelectorAll('tr.case-row').forEach(function(row){
  row.addEventListener('click',function(){
    var d=document.querySelector('tr.detail-row[data-detail="'+row.dataset.idx+'"]');
    if(d) d.hidden=!d.hidden;
  });
});
</script>
</body>
</html>`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataset = JSON.parse(readFileSync(opts.dataset, 'utf8'));
  const dataDir = opts.dataDir ? resolve(opts.dataDir) : join(homedir(), '.local/share/agentctl');
  const outputDir = resolve(opts.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const dimById = new Map(dataset.dimensions.map((d) => [d.id, d.label]));
  const props = await fetchProps(opts.propsUrl);
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();
  const cases = [];

  const MAX_ATTEMPTS = 3;
  for (let i = 0; i < dataset.cases.length; i++) {
    const item = dataset.cases[i];
    const t0 = performance.now();
    let result = null;
    let error = null;
    let retries = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let stdout = '';
      let attemptError = null;
      try {
        const args = [opts.cli];
        if (opts.dataDir) args.unshift('--data-dir', dataDir);
        args.push('chat', item.prompt, '--mode', opts.mode, '--model', opts.model, '--policy', opts.policy, '--json');
        const { stdout: out } = await execFileAsync(process.execPath, args, {
          cwd: ROOT,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 180_000,
          env: { ...process.env, NODE_NO_WARNINGS: '1' },
        });
        stdout = out.trim();
      } catch (err) {
        attemptError = (err.stderr || err.message || String(err)).toString().trim().slice(0, 300);
      }
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.slice(stdout.indexOf('{')));
      } catch {
        attemptError = attemptError || `invalid JSON output: ${stdout.slice(0, 160)}`;
      }
      const transient = !!attemptError || !!parsed?.error || parsed?.content === 'fetch failed';
      if (!transient) {
        result = parsed;
        error = null;
        break;
      }
      error = parsed?.error || attemptError || 'transient inference failure';
      retries = attempt - 1;
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
    const wallMs = Math.round(performance.now() - t0);

    const content = result?.content ?? '';
    const quality = checkCase(content, item.checks);
    const telemetry = result?.sessionId ? readSessionMessage(dataDir, result.sessionId, result.runId) : null;
    const record = {
      id: item.id,
      dimension: item.dimension,
      dimensionLabel: dimById.get(item.dimension) ?? item.dimension,
      prompt: item.prompt,
      content,
      sessionId: result?.sessionId ?? null,
      runId: result?.runId ?? null,
      modelId: result?.modelId ?? null,
      fallbackUsed: result?.fallbackUsed ?? telemetry?.fallbackUsed ?? false,
      durationMs: telemetry?.durationMs ?? wallMs,
      wallMs,
      completionTokens: telemetry?.completionTokens ?? 0,
      tokensPerSecond: telemetry?.tokensPerSecond ?? 0,
      tokensEstimated: telemetry?.tokensEstimated ?? true,
      retries,
      error,
      quality,
      score: quality.score,
    };
    cases.push(record);
    process.stdout.write(
      `[${String(i + 1).padStart(2, '0')}/${dataset.cases.length}] ${record.dimensionLabel.padEnd(8)} ${String(record.score).padStart(5)} 分  ` +
        `${String(record.tokensPerSecond).padStart(5)} tok/s  ${String(record.durationMs).padStart(5)} ms  ${retries ? `retry=${retries}  ` : ''}${record.id}\n`
    );
  }

  const totalWallMs = Math.round(performance.now() - wallStart);
  const dimensions = dataset.dimensions.map((d) => {
    const list = cases.filter((c) => c.dimension === d.id);
    const avg = (fn) => (list.length ? round1(list.reduce((a, c) => a + fn(c), 0) / list.length) : 0);
    return {
      id: d.id,
      label: d.label,
      count: list.length,
      avgScore: avg((c) => c.score),
      avgTps: avg((c) => c.tokensPerSecond),
      avgDurationMs: Math.round(avg((c) => c.durationMs)),
      fallbackCount: list.filter((c) => c.fallbackUsed).length,
    };
  });

  const avg = (fn) => round1(cases.reduce((a, c) => a + fn(c), 0) / (cases.length || 1));
  const passedChecks = cases.reduce((a, c) => a + c.quality.passedChecks, 0);
  const totalChecks = cases.reduce((a, c) => a + c.quality.totalChecks, 0);
  const summary = {
    cases: cases.length,
    avgScore: avg((c) => c.score),
    passedChecks,
    totalChecks,
    checkPassRate: round1((passedChecks / (totalChecks || 1)) * 100),
    avgTps: avg((c) => c.tokensPerSecond),
    maxTps: round1(Math.max(...cases.map((c) => c.tokensPerSecond), 0)),
    avgDurationMs: Math.round(avg((c) => c.durationMs)),
    p95DurationMs: Math.round(percentile(cases.map((c) => c.durationMs), 95)),
    totalTokens: cases.reduce((a, c) => a + c.completionTokens, 0),
    totalWallMs,
    fallbackCount: cases.filter((c) => c.fallbackUsed).length,
    errorCount: cases.filter((c) => !!c.error).length,
    retryCount: cases.reduce((a, c) => a + c.retries, 0),
    tokensEstimated: cases.some((c) => c.tokensEstimated),
    dimensions,
  };

  const report = {
    generatedAt: startedAt,
    dataset,
    environment: {
      model: opts.model,
      policy: opts.policy,
      mode: opts.mode,
      cli: opts.cli,
      dataDir,
      nodeVersion: process.version,
      platform: process.platform,
      host: (await import('node:os')).hostname(),
      props,
    },
    summary,
    cases,
  };

  const jsonPath = join(outputDir, '3b-prompt-eval.json');
  const htmlPath = join(outputDir, '3b-prompt-eval.html');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(htmlPath, renderHtml(report), 'utf8');
  console.log(`\nDONE  avgScore=${summary.avgScore}  checkPass=${summary.checkPassRate}%  avgTps=${summary.avgTps}  avgLatency=${summary.avgDurationMs}ms  fallback=${summary.fallbackCount}  errors=${summary.errorCount}`);
  console.log(`JSON  ${jsonPath}`);
  console.log(`HTML  ${htmlPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
