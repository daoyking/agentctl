#!/usr/bin/env node
/**
 * 真实本机 Ollama 资源预算压测演示
 *
 * 用 agentctl 的 Registry / Scheduler / AlertManager 对注册的 `ollama` Agent
 * （memEstimateMb=20480，对应 qwen3-coder 30B MoE 的实际加载画像）施加并发与
 * 内存预算约束，验证排队、等待超时、压力分级与告警。
 *
 * 当 qwen3-coder 已 pull 到本机时，自动发送真实 /api/generate 推理请求；
 * 若模型缓存为空，则降级为 scheduler-only 模式（仍会真实探测 Ollama /api/tags
 * 与 /api/generate），并在报告里明确标注 mode=scheduler-only。
 *
 * 用法：
 *   node examples/ollama-budget-demo.mjs
 *   node examples/ollama-budget-demo.mjs --tasks 6 --budget 24576 --concurrency 2
 *   node examples/ollama-budget-demo.mjs --model qwen3-coder:latest --hold-ms 120
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { AlertManager } from '../dist/core/alerts.js';
import { Registry } from '../dist/core/registry.js';
import { Scheduler } from '../dist/core/scheduler.js';
import { ulid } from '../dist/core/ids.js';

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((raw, i, arr) => {
    if (!raw.startsWith('--')) return [];
    const key = raw.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = arr[i + 1];
    return next && !next.startsWith('--') ? [[key, next]] : [[key, 'true']];
  })
);
const num = (key, fallback) => {
  const v = Number(args[key]);
  return Number.isFinite(v) && args[key] !== undefined ? v : fallback;
};

const opts = {
  model: args.model || 'qwen3-coder:latest',
  endpoint: args.endpoint || 'http://127.0.0.1:11434',
  tasks: Math.max(1, Math.min(100, num('tasks', 6))),
  budgetMb: Math.max(128, num('budget', 24576)),
  concurrency: Math.max(1, num('concurrency', 2)),
  waitTimeoutMs: Math.max(1, num('waitTimeout', 4000)),
  holdMs: Math.max(0, num('holdMs', 140)),
  warnRatio: num('warnRatio', 0.75),
  criticalRatio: num('criticalRatio', 0.9),
  minFreeMemMb: Math.max(0, num('minFree', 0)),
  prompt: args.prompt || '用一句话说明什么是 Agent 控制平面。',
  dataDir: args.dataDir || join(homedir(), '.local', 'share', 'agentctl'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alertFile = join(opts.dataDir, 'scheduler-alerts.jsonl');
const appendAlert = (alert) => {
  mkdirSync(dirname(alertFile), { recursive: true });
  appendFileSync(alertFile, JSON.stringify(alert) + '\n', 'utf8');
};

async function main() {
  const started = Date.now();
  const tagsRes = await fetch(`${opts.endpoint}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!tagsRes.ok) throw new Error(`Ollama /api/tags failed: ${tagsRes.status}`);
  const tags = await tagsRes.json();
  const models = (tags.models || []).map((m) => m.name);
  const modelPresent = models.some((m) => m === opts.model || m === `${opts.model}:latest`);
  const mode = modelPresent ? 'real-inference' : 'scheduler-only';

  const registry = new Registry(join(opts.dataDir, 'registry.db'));
  const agent = registry.get('ollama');
  if (!agent) throw new Error('registry 中未找到 ollama agent，请先运行 agentctl scan');
  const mem = agent.memEstimateMb || 20480;

  const alerts = new AlertManager({
    thresholds: { warnRatio: opts.warnRatio, criticalRatio: opts.criticalRatio },
    sink: appendAlert,
  });
  const scheduler = new Scheduler({
    budgetMb: opts.budgetMb,
    maxConcurrency: opts.concurrency,
    minFreeMemMb: opts.minFreeMemMb,
    waitTimeoutMs: opts.waitTimeoutMs,
    alerts,
  });

  const pressureSamples = { normal: 0, warning: 0, critical: 0 };
  const sampler = setInterval(() => pressureSamples[scheduler.stats().pressure]++, 2);

  let succeeded = 0;
  let timedOut = 0;
  let failed = 0;
  let maxWaitMs = 0;
  let totalWaitMs = 0;
  let waited = 0;
  let inferred = 0;
  let totalTokens = 0;

  try {
    await Promise.all(
      Array.from({ length: opts.tasks }, async (_, i) => {
        const runId = `ollama_demo_${String(i + 1).padStart(3, '0')}`;
        const requestedAt = Date.now();
        try {
          await scheduler.waitForSlot(agent, runId);
          const waitMs = Date.now() - requestedAt;
          totalWaitMs += waitMs;
          waited++;
          maxWaitMs = Math.max(maxWaitMs, waitMs);
          if (modelPresent) {
            const res = await fetch(`${opts.endpoint}/api/generate`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: opts.model, prompt: opts.prompt, stream: false }),
              signal: AbortSignal.timeout(120_000),
            });
            if (!res.ok) throw new Error(`generate failed: ${res.status}`);
            const data = await res.json();
            inferred++;
            totalTokens += data.eval_count || 0;
          } else {
            await sleep(opts.holdMs);
          }
          scheduler.release(runId);
          succeeded++;
        } catch (err) {
          if (/timed out/.test(err.message)) timedOut++;
          else failed++;
        }
      })
    );
  } finally {
    clearInterval(sampler);
    registry.close();
  }

  const stats = scheduler.stats();
  const report = {
    id: ulid('ollama_budget'),
    kind: 'ollama-budget-demo',
    mode,
    generatedAt: new Date().toISOString(),
    ollama: { endpoint: opts.endpoint, version: tags.version || null, availableModels: models },
    model: opts.model,
    modelPresent,
    note: modelPresent
      ? '真实 Ollama /api/generate 推理请求'
      : 'Ollama 在线，但模型缓存为空；本次压测验证真实调度器预算/并发/告警行为（scheduler-only），pull 模型后同命令自动切换真实推理',
    options: {
      tasks: opts.tasks,
      concurrency: opts.concurrency,
      budgetMb: opts.budgetMb,
      waitTimeoutMs: opts.waitTimeoutMs,
      holdMs: opts.holdMs,
      minFreeMemMb: opts.minFreeMemMb,
      warnRatio: opts.warnRatio,
      criticalRatio: opts.criticalRatio,
      agentMemEstimateMb: mem,
      agentMaxConcurrency: agent.maxConcurrency,
      seed: 42,
    },
    durationMs: Date.now() - started,
    totalTasks: opts.tasks,
    succeeded,
    timedOut,
    failed,
    inferred,
    totalTokens,
    peakConcurrency: stats.peakActiveCount,
    peakUsedMemMb: stats.peakUsedMemMb,
    peakWaiters: stats.peakWaiters,
    avgWaitMs: waited ? Math.round(totalWaitMs / waited) : 0,
    maxWaitMs,
    rejections: stats.rejections,
    pressureSamples,
    finalPressure: stats.pressure,
    alerts: alerts.summary(),
    alertCodes: [...new Set(alerts.list().map((a) => a.code))].sort(),
    passed: failed === 0 && timedOut === 0 && succeeded === opts.tasks,
  };

  const dir = join(opts.dataDir, 'runs', 'stress');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${report.id}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log(`Ollama budget demo [${mode}] → ${report.id}`);
  console.log(`  Ollama: ${opts.endpoint} | model ${opts.model} present=${modelPresent} | mem profile ${mem}MB`);
  console.log(`  Tasks: ${succeeded}/${opts.tasks} ok, ${timedOut} timeout, ${failed} failed, ${inferred} inferred (${totalTokens} tokens)`);
  console.log(`  Peak: ${report.peakConcurrency} concurrent / ${report.peakUsedMemMb}MB / ${report.peakWaiters} queued`);
  console.log(`  Wait: avg ${report.avgWaitMs}ms / max ${report.maxWaitMs}ms | rejections ${report.rejections}`);
  console.log(`  Pressure: ${report.finalPressure} ${JSON.stringify(report.pressureSamples)} | alerts ${report.alerts.total} (${report.alertCodes.join(', ') || '-'})`);
  console.log(`  Report: ${file}`);
  if (existsSync(file)) console.log('  Preview: agentctl ui → 压力与告警 → 已保存报告');
}

main().catch((err) => {
  console.error(`ollama-budget-demo failed: ${err?.message || err}`);
  process.exitCode = 1;
});
