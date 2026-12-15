import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { RunLimits } from './events.js';

// `evals/config.yaml` (`sdlc.eval-config/v1`, ADR 0001 decisión 3). Validación a mano y estricta:
// un campo desconocido es un error. Los nombres de modelo los pone cada cliente.

export const EVAL_CONFIG_SCHEMA = 'sdlc.eval-config/v1';
export const MODEL_LEVELS = ['opus', 'sonnet', 'haiku'] as const;
export type ModelLevel = (typeof MODEL_LEVELS)[number];

export const DEFAULT_THRESHOLD = 0.9;
export const DEFAULT_LIMITS: RunLimits = { timeout_s: 600, max_tokens: 400_000, max_budget_usd: 0.5 };

export interface EvalTarget {
  id: string;
  agent: string;
  models: Record<ModelLevel, string>;
  required: boolean;
  // Umbral propio de este destino (0..1). Sin él, rige el global. El flag --threshold manda sobre ambos.
  threshold?: number;
  // Variables de entorno extra que recibe el agente de este destino (además de las suyas).
  env: string[];
}

export interface EvalConfig {
  threshold: number;
  limits: RunLimits;
  targets: EvalTarget[];
  pricing: Record<string, { input: number; output: number }>;
}

export class EvalConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(issues.join('\n'));
    this.name = 'EvalConfigError';
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const posNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

export function parseEvalConfig(yamlText: string, file = 'evals/config.yaml'): EvalConfig {
  const issues: string[] = [];
  const err = (field: string, msg: string) => issues.push(`${file}: ${field}: ${msg}`);
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch (e) {
    throw new EvalConfigError([`${file}: YAML inválido: ${(e as Error).message.split('\n')[0]}`]);
  }
  if (!isObj(doc)) throw new EvalConfigError([`${file}: debe ser un mapa YAML`]);

  for (const k of Object.keys(doc)) {
    if (!['schema', 'threshold', 'limits', 'targets', 'pricing'].includes(k)) err(k, 'campo desconocido');
  }
  if (doc.schema !== EVAL_CONFIG_SCHEMA) err('schema', `debe ser ${EVAL_CONFIG_SCHEMA}`);

  let threshold = DEFAULT_THRESHOLD;
  if ('threshold' in doc) {
    if (typeof doc.threshold === 'number' && doc.threshold >= 0 && doc.threshold <= 1) {
      threshold = doc.threshold;
    } else err('threshold', 'debe ser un número entre 0 y 1');
  }

  const limits: RunLimits = { ...DEFAULT_LIMITS };
  if ('limits' in doc) {
    if (!isObj(doc.limits)) err('limits', 'debe ser { timeout_s, max_tokens, max_budget_usd }');
    else {
      for (const [k, v] of Object.entries(doc.limits)) {
        if (!['timeout_s', 'max_tokens', 'max_budget_usd'].includes(k)) err(`limits.${k}`, 'campo desconocido');
        else if (!posNum(v)) err(`limits.${k}`, 'debe ser un número > 0');
        else (limits as unknown as Json)[k] = v;
      }
    }
  }

  const targets: EvalTarget[] = [];
  if (!Array.isArray(doc.targets) || doc.targets.length === 0) {
    err('targets', 'falta o está vacío: hace falta al menos un destino');
  } else {
    const seen = new Set<string>();
    for (const [i, t] of doc.targets.entries()) {
      const at = `targets[${i}]`;
      if (!isObj(t)) {
        err(at, 'debe ser { id, agent, models, required }');
        continue;
      }
      for (const k of Object.keys(t)) {
        if (!['id', 'agent', 'models', 'required', 'threshold', 'env'].includes(k)) err(`${at}.${k}`, 'campo desconocido');
      }
      if (!isStr(t.id) || !/^[a-z0-9][a-z0-9-]*$/.test(t.id)) err(`${at}.id`, 'kebab-case en minúsculas');
      else if (seen.has(t.id)) err(`${at}.id`, `duplicado: ${t.id}`);
      else seen.add(t.id);
      if (!isStr(t.agent)) err(`${at}.agent`, 'falta o no es un string (claude-code, opencode)');
      if ('required' in t && typeof t.required !== 'boolean') err(`${at}.required`, 'debe ser true o false');
      if ('threshold' in t && !(typeof t.threshold === 'number' && t.threshold >= 0 && t.threshold <= 1)) {
        err(`${at}.threshold`, 'debe ser un número entre 0 y 1');
      }
      if ('env' in t && !(Array.isArray(t.env) && t.env.every((e) => isStr(e) && /^[A-Z_][A-Z0-9_]*$/.test(e)))) {
        err(`${at}.env`, 'debe ser una lista de nombres de variable (MAYUSCULAS)');
      }
      const models = {} as Record<ModelLevel, string>;
      if (!isObj(t.models)) err(`${at}.models`, 'debe ser { opus, sonnet, haiku }');
      else {
        for (const k of Object.keys(t.models)) {
          if (!(MODEL_LEVELS as readonly string[]).includes(k)) err(`${at}.models.${k}`, 'nivel desconocido (opus, sonnet, haiku)');
        }
        for (const lvl of MODEL_LEVELS) {
          const m = t.models[lvl];
          if (!isStr(m)) err(`${at}.models.${lvl}`, 'falta el modelo de este nivel');
          else models[lvl] = m;
        }
      }
      if (isStr(t.id) && isStr(t.agent)) {
        targets.push({
          id: t.id,
          agent: t.agent,
          models,
          required: t.required === true,
          ...(typeof t.threshold === 'number' && t.threshold >= 0 && t.threshold <= 1 ? { threshold: t.threshold } : {}),
          env: Array.isArray(t.env) ? (t.env as string[]) : [],
        });
      }
    }
  }

  const pricing: EvalConfig['pricing'] = {};
  if ('pricing' in doc) {
    if (!isObj(doc.pricing)) err('pricing', 'debe ser un mapa modelo -> { input, output }');
    else {
      for (const [model, p] of Object.entries(doc.pricing)) {
        const ok =
          isObj(p) &&
          Object.keys(p).every((k) => k === 'input' || k === 'output') &&
          typeof p.input === 'number' && p.input >= 0 &&
          typeof p.output === 'number' && p.output >= 0;
        if (!ok) err(`pricing.${model}`, 'debe ser { input, output } en USD por millón de tokens');
        else pricing[model] = { input: p.input as number, output: p.output as number };
      }
    }
  }

  if (issues.length > 0) throw new EvalConfigError(issues);
  return { threshold, limits, targets, pricing };
}

export function loadEvalConfig(file: string): EvalConfig {
  return parseEvalConfig(readFileSync(file, 'utf8'), file);
}
