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
  return spec;
}

function shortenTitle(input: string): string {
  const clean = input.replace(/\s+/g, ' ').trim();
  return clean.length <= 80 ? clean : clean.slice(0, 79) + '…';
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
