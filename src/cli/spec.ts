import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { CAPABILITY_VOCAB, SIDE_EFFECTS } from '../core/config.js';
import type { SideEffects, TaskSpec } from '../core/types.js';

export interface TaskOverrides {
  cwd?: string;
  prefer?: string[];
  exclude?: string[];
  capability?: string[];
  budget?: number;
  timeout?: number;
  agent?: string;
  yes?: boolean;
  args?: string[];
  artifacts?: string[];
}

export function loadTaskSpec(input: string, overrides: TaskOverrides = {}): TaskSpec {
  let spec: TaskSpec;
  const trimmed = input.trim();
  if (/\.ya?ml$/i.test(trimmed) && existsSync(resolve(trimmed))) {
    spec = YAML.parse(readFileSync(resolve(trimmed), 'utf8')) as TaskSpec;
  } else if (trimmed.startsWith('{')) {
    spec = JSON.parse(trimmed) as TaskSpec;
  } else {
    spec = {
      version: 1,
      title: shortenTitle(trimmed),
      input: { prompt: trimmed },
      sideEffects: 'none',
    };
  }

  validateSpec(spec);

  if (!spec.input.prompt && spec.input.file) {
    const file = resolve(spec.constraints?.cwd || process.cwd(), spec.input.file);
    if (!existsSync(file)) throw new Error(`input.file not found: ${file}`);
    spec.input.prompt = readFileSync(file, 'utf8');
  }

  spec.constraints = {
    ...spec.constraints,
    ...(overrides.cwd ? { cwd: resolve(overrides.cwd) } : {}),
    ...(overrides.prefer?.length ? { prefer: overrides.prefer } : {}),
    ...(overrides.exclude?.length ? { exclude: overrides.exclude } : {}),
    ...(overrides.capability?.length
      ? { requiredCapabilities: overrides.capability }
      : {}),
    ...(overrides.budget !== undefined ? { maxBudgetMb: overrides.budget } : {}),
    ...(overrides.timeout !== undefined ? { timeoutMs: overrides.timeout } : {}),
  };
  if (overrides.artifacts) {
    spec.artifacts = { ...(spec.artifacts || {}), collect: overrides.artifacts };
  }
  return spec;
}

function shortenTitle(input: string): string {
  const clean = input.replace(/\s+/g, ' ').trim();
  return clean.length <= 80 ? clean : clean.slice(0, 79) + '…';
}

export interface PlanPhase {
  title?: string;
  task: string;
  agent?: string;
  sideEffects?: SideEffects;
  passOutput?: boolean;
  cwd?: string;
  capability?: string[];
  prefer?: string[];
  exclude?: string[];
  budget?: number;
  timeout?: number;
  artifacts?: string[] | { collect?: string[] };
}

export interface PlanSpec {
  version: number;
  title: string;
  phases: PlanPhase[];
}

export function loadPlanSpec(path: string): PlanSpec {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`plan not found: ${path}`);
  const plan = YAML.parse(readFileSync(full, 'utf8')) as PlanSpec;
  if (!plan || plan.version !== 1 || !Array.isArray(plan.phases) || plan.phases.length === 0) {
    throw new Error('invalid plan: requires version 1 and non-empty phases');
  }
  if (!plan.title || typeof plan.title !== 'string') {
    plan.title = shortenTitle(path);
  }
  for (const [index, phase] of plan.phases.entries()) {
    if (!phase || typeof phase.task !== 'string' || !phase.task.trim()) {
      throw new Error(`plan phase ${index + 1} requires a task string`);
    }
    if (phase.sideEffects && !(SIDE_EFFECTS as readonly string[]).includes(phase.sideEffects)) {
      throw new Error(`plan phase ${index + 1} has invalid sideEffects: ${phase.sideEffects}`);
    }
    for (const cap of phase.capability || []) {
      if (!(CAPABILITY_VOCAB as readonly string[]).includes(cap)) {
        throw new Error(`plan phase ${index + 1} has unknown capability: ${cap}`);
      }
    }
    const collect = Array.isArray(phase.artifacts) ? phase.artifacts : phase.artifacts?.collect;
    if (collect !== undefined && (!Array.isArray(collect) || collect.some((p) => typeof p !== 'string'))) {
      throw new Error(`plan phase ${index + 1} has invalid artifacts.collect`);
    }
  }
  return plan;
}

export function buildPhaseSpec(phase: PlanPhase, prevOutput: string): TaskSpec {
  const taskInput = phase.task.trim();
  const isTaskFile = /\.ya?ml$/i.test(taskInput) && existsSync(resolve(taskInput));
  const base: TaskSpec = isTaskFile
    ? loadTaskSpec(taskInput)
    : loadTaskSpec(
        JSON.stringify({
          version: 1,
          title: phase.title || shortenTitle(taskInput),
          input: { prompt: taskInput },
          sideEffects: phase.sideEffects || 'none',
        })
      );
  if (phase.cwd) {
    base.constraints = { ...base.constraints, cwd: resolve(phase.cwd) };
  }
  if (phase.passOutput && prevOutput) {
    base.input.prompt = `Previous phase output:\n${prevOutput.slice(0, 4000)}\n\nTask:\n${base.input.prompt || ''}`;
  }
  return loadTaskSpec(JSON.stringify(base), {
    cwd: phase.cwd,
    capability: phase.capability,
    prefer: phase.prefer,
    exclude: phase.exclude,
    budget: phase.budget,
    timeout: phase.timeout,
    artifacts: Array.isArray(phase.artifacts) ? phase.artifacts : phase.artifacts?.collect,
  });
}

export interface BatchTask {
  title?: string;
  task: string;
  agent?: string;
  sideEffects?: SideEffects;
  cwd?: string;
  capability?: string[];
  prefer?: string[];
  exclude?: string[];
  budget?: number;
  timeout?: number;
  artifacts?: string[] | { collect?: string[] };
}

export interface BatchSpec {
  version: number;
  title?: string;
  concurrency?: number;
  memBudgetMb?: number;
  minFreeMemMb?: number;
  waitTimeoutMs?: number;
  failFast?: boolean;
  tasks: BatchTask[];
}

export function loadBatchSpec(path: string): BatchSpec {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`batch not found: ${path}`);
  const batch = YAML.parse(readFileSync(full, 'utf8')) as BatchSpec;
  if (!batch || batch.version !== 1 || !Array.isArray(batch.tasks) || batch.tasks.length === 0) {
    throw new Error('invalid batch: requires version 1 and non-empty tasks');
  }
  if (batch.concurrency !== undefined && (!Number.isInteger(batch.concurrency) || batch.concurrency < 1)) {
    throw new Error('batch.concurrency must be a positive integer');
  }
  for (const key of ['memBudgetMb', 'minFreeMemMb', 'waitTimeoutMs'] as const) {
    const val = batch[key];
    if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
      throw new Error(`batch.${key} must be a non-negative number`);
    }
  }
  for (const [index, item] of batch.tasks.entries()) {
    if (!item || typeof item.task !== 'string' || !item.task.trim()) {
      throw new Error(`batch task ${index + 1} requires a task string`);
    }
    if (item.sideEffects && !(SIDE_EFFECTS as readonly string[]).includes(item.sideEffects)) {
      throw new Error(`batch task ${index + 1} has invalid sideEffects: ${item.sideEffects}`);
    }
    for (const cap of item.capability || []) {
      if (!(CAPABILITY_VOCAB as readonly string[]).includes(cap)) {
        throw new Error(`batch task ${index + 1} has unknown capability: ${cap}`);
      }
    }
    const collect = Array.isArray(item.artifacts) ? item.artifacts : item.artifacts?.collect;
    if (collect !== undefined && (!Array.isArray(collect) || collect.some((p) => typeof p !== 'string'))) {
      throw new Error(`batch task ${index + 1} has invalid artifacts.collect`);
    }
  }
  return batch;
}

export function buildBatchTaskSpec(item: BatchTask): TaskSpec {
  const taskInput = item.task.trim();
  const isTaskFile = /\.ya?ml$/i.test(taskInput) && existsSync(resolve(taskInput));
  const base: TaskSpec = isTaskFile
    ? loadTaskSpec(taskInput)
    : loadTaskSpec(
        JSON.stringify({
          version: 1,
          title: item.title || shortenTitle(taskInput),
          input: { prompt: taskInput },
          sideEffects: item.sideEffects || 'none',
        })
      );
  return loadTaskSpec(JSON.stringify(base), {
    cwd: item.cwd,
    capability: item.capability,
    prefer: item.prefer,
    exclude: item.exclude,
    budget: item.budget,
    timeout: item.timeout,
    artifacts: Array.isArray(item.artifacts) ? item.artifacts : item.artifacts?.collect,
  });
}

export function validateSpec(spec: TaskSpec): void {
  if (!spec || typeof spec !== 'object') throw new Error('invalid task spec');
  if (spec.version !== 1) throw new Error(`unsupported task spec version: ${spec.version}`);
  if (!spec.title || typeof spec.title !== 'string') throw new Error('task spec requires title');
  if (!spec.input || (!spec.input.prompt && !spec.input.file)) {
    throw new Error('task spec requires input.prompt or input.file');
  }
  if (!SIDE_EFFECTS.includes(spec.sideEffects as (typeof SIDE_EFFECTS)[number])) {
    throw new Error(`invalid sideEffects: ${spec.sideEffects}`);
  }
  const depth = spec.constraints?.maxDepth;
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 0 || depth > 2)) {
    throw new Error('constraints.maxDepth must be an integer in 0..2');
  }
  for (const cap of spec.constraints?.requiredCapabilities || []) {
    if (!(CAPABILITY_VOCAB as readonly string[]).includes(cap)) {
      throw new Error(`unknown capability: ${cap}`);
    }
  }
}
