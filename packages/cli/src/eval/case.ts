import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

// Caso de eval `sdlc.eval/v1` (RFC playbook-metricas-evals-puertas, Data model; ADR 0001).
// La validación es estricta: un campo desconocido es un error, no se ignora.

export const EVAL_SCHEMA = 'sdlc.eval/v1';
export const DEFAULT_COMMAND_TIMEOUT_S = 120;

export type Check =
  | { tool_called: string }
  | { tool_not_called: string }
  | { tool_input: { tool: string; path: string; equals?: unknown; matches?: string } }
  | { tool_rejected: { tool: string; text?: string } }
  | { no_tool_error: true }
  | { file_exists: string }
  | { file_contains: { path: string; contains?: string; matches?: string } }
  | { command: { run: string; exit: number; timeout_s: number } };

export interface EvalCase {
  schema: typeof EVAL_SCHEMA;
  id: string;
  version: number;
  role: string;
  phase: string;
  covers: string[];
  fixture?: string;
  setup: Array<{ tool: string; args: Record<string, unknown> }>;
  prompt: string;
  max_budget_usd?: number;
  checks: Check[];
}

export interface CaseIssue {
  file: string;
  field: string;
  message: string;
}

export class EvalCaseError extends Error {
  constructor(readonly issues: CaseIssue[]) {
    super(issues.map((i) => `${i.file}: ${i.field}: ${i.message}`).join('\n'));
    this.name = 'EvalCaseError';
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const TOP_KEYS = new Set([
  'schema',
  'id',
  'version',
  'role',
  'phase',
  'covers',
  'fixture',
  'setup',
  'prompt',
  'max_budget_usd',
  'checks',
]);

// Paths relativos al directorio del caso: sin absolutos ni `..`.
function safeRelative(p: string): boolean {
  return !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes('..');
}

function checkKeys(
  o: Json,
  allowed: string[],
  required: string[],
  at: string,
  err: (f: string, m: string) => void,
): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) err(`${at}.${k}`, 'campo desconocido');
  }
  for (const k of required) {
    if (!(k in o)) err(`${at}.${k}`, 'falta el campo');
  }
}

function validateCheck(
  raw: unknown,
  at: string,
  err: (f: string, m: string) => void,
): Check | null {
  if (!isObj(raw)) {
    err(at, 'cada check es un objeto con una sola clave (por ejemplo `tool_called: submit_rfc`)');
    return null;
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    err(at, `un check lleva exactamente una clave, tiene ${keys.length}`);
    return null;
  }
  const kind = keys[0]!;
  const v = raw[kind];
  const here = `${at}.${kind}`;
  let errCount = 0;
  const before = 0;
  const e = (f: string, m: string) => {
    errCount++;
    err(f, m);
  };
  let out: Check | null = null;
  switch (kind) {
    case 'tool_called':
    case 'tool_not_called':
      if (!isStr(v)) e(here, 'debe ser el nombre de una tool');
      else out = { [kind]: v } as Check;
      break;
    case 'no_tool_error':
      if (v !== true) e(here, 'debe ser `true`');
      else out = { no_tool_error: true };
      break;
    case 'file_exists':
      if (!isStr(v) || !safeRelative(v))
        e(here, 'debe ser un path relativo al directorio del caso');
      else out = { file_exists: v };
      break;
    case 'tool_input': {
      if (!isObj(v)) {
        e(here, 'debe ser un objeto { tool, path, equals | matches }');
        break;
      }
      checkKeys(v, ['tool', 'path', 'equals', 'matches'], ['tool', 'path'], here, e);
      if ('tool' in v && !isStr(v.tool)) e(`${here}.tool`, 'debe ser un string');
      if ('path' in v && !isStr(v.path))
        e(`${here}.path`, 'debe ser un string (por ejemplo a.b.c)');
      const has = ['equals', 'matches'].filter((k) => k in v);
      if (has.length !== 1) e(here, 'lleva exactamente uno de `equals` o `matches`');
      if ('matches' in v && !validRegex(v.matches))
        e(`${here}.matches`, 'debe ser una regex válida');
      if (errCount === before) out = { tool_input: v as never };
      break;
    }
    case 'tool_rejected': {
      if (!isObj(v)) {
        e(here, 'debe ser un objeto { tool, text }');
        break;
      }
      checkKeys(v, ['tool', 'text'], ['tool'], here, e);
      if ('tool' in v && !isStr(v.tool)) e(`${here}.tool`, 'debe ser un string');
      if ('text' in v && !isStr(v.text)) e(`${here}.text`, 'debe ser un string');
      if (errCount === before) out = { tool_rejected: v as never };
      break;
    }
    case 'file_contains': {
      if (!isObj(v)) {
        e(here, 'debe ser un objeto { path, contains | matches }');
        break;
      }
      checkKeys(v, ['path', 'contains', 'matches'], ['path'], here, e);
      if ('path' in v && (!isStr(v.path) || !safeRelative(v.path))) {
        e(`${here}.path`, 'debe ser un path relativo al directorio del caso');
      }
      const has = ['contains', 'matches'].filter((k) => k in v);
      if (has.length !== 1) e(here, 'lleva exactamente uno de `contains` o `matches`');
      if ('contains' in v && !isStr(v.contains)) e(`${here}.contains`, 'debe ser un string');
      if ('matches' in v && !validRegex(v.matches))
        e(`${here}.matches`, 'debe ser una regex válida');
      if (errCount === before) out = { file_contains: v as never };
      break;
    }
    case 'command': {
      if (!isObj(v)) {
        e(here, 'debe ser un objeto { run, exit, timeout_s }');
        break;
      }
      checkKeys(v, ['run', 'exit', 'timeout_s'], ['run'], here, e);
      if ('run' in v && !isStr(v.run)) e(`${here}.run`, 'debe ser un string');
      if ('exit' in v && !(Number.isInteger(v.exit) && (v.exit as number) >= 0)) {
        e(`${here}.exit`, 'debe ser un entero >= 0');
      }
      if ('timeout_s' in v && !(typeof v.timeout_s === 'number' && v.timeout_s > 0)) {
        e(`${here}.timeout_s`, 'debe ser un número > 0');
      }
      if (errCount === before) {
        out = {
          command: {
            run: v.run as string,
            exit: (v.exit as number | undefined) ?? 0,
            timeout_s: (v.timeout_s as number | undefined) ?? DEFAULT_COMMAND_TIMEOUT_S,
          },
        };
      }
      break;
    }
    default:
      e(
        here,
        `check desconocido; admitidos: tool_called, tool_not_called, tool_input, tool_rejected, no_tool_error, file_exists, file_contains, command`,
      );
  }
  return out;
}

function validRegex(v: unknown): boolean {
  if (!isStr(v)) return false;
  try {
    new RegExp(v);
    return true;
  } catch {
    return false;
  }
}

export function parseEvalCase(yamlText: string, file: string): EvalCase {
  const issues: CaseIssue[] = [];
  const err = (field: string, message: string) => {
    issues.push({ file, field, message });
  };
  const top = err;

  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch (e) {
    throw new EvalCaseError([
      { file, field: '(yaml)', message: `YAML inválido: ${(e as Error).message.split('\n')[0]}` },
    ]);
  }
  if (!isObj(doc)) {
    throw new EvalCaseError([{ file, field: '(raíz)', message: 'el caso debe ser un mapa YAML' }]);
  }

  for (const k of Object.keys(doc)) if (!TOP_KEYS.has(k)) top(k, 'campo desconocido');
  if (doc.schema !== EVAL_SCHEMA) top('schema', `debe ser ${EVAL_SCHEMA}`);
  for (const k of ['id', 'role', 'phase', 'prompt']) {
    if (!isStr(doc[k])) top(k, 'falta o no es un string no vacío');
  }
  if (isStr(doc.id) && !/^[a-z0-9][a-z0-9-]*$/.test(doc.id)) {
    top('id', 'debe ser kebab-case en minúsculas (a-z, 0-9 y guiones)');
  }
  if (!(Number.isInteger(doc.version) && (doc.version as number) >= 1)) {
    top('version', 'falta o no es un entero >= 1');
  }
  if ('covers' in doc) {
    if (!Array.isArray(doc.covers) || !doc.covers.every(isStr)) {
      top('covers', 'debe ser una lista de globs (strings)');
    }
  }
  if ('fixture' in doc && (!isStr(doc.fixture) || !safeRelative(doc.fixture))) {
    top('fixture', 'debe ser un path relativo');
  }
  if (
    'max_budget_usd' in doc &&
    !(typeof doc.max_budget_usd === 'number' && doc.max_budget_usd > 0)
  ) {
    top('max_budget_usd', 'debe ser un número > 0');
  }
  if ('setup' in doc) {
    if (!Array.isArray(doc.setup)) top('setup', 'debe ser una lista de { tool, args }');
    else {
      for (const [i, s] of doc.setup.entries()) {
        const at = `setup[${i}]`;
        if (!isObj(s)) {
          top(at, 'debe ser { tool, args }');
          continue;
        }
        checkKeys(s, ['tool', 'args'], ['tool'], at, top);
        if ('tool' in s && !isStr(s.tool)) top(`${at}.tool`, 'debe ser un string');
        if ('args' in s && !isObj(s.args)) top(`${at}.args`, 'debe ser un mapa');
      }
    }
  }

  const checks: Check[] = [];
  if (!Array.isArray(doc.checks) || doc.checks.length === 0) {
    top('checks', 'falta o está vacío: el caso necesita al menos un check');
  } else {
    for (const [i, c] of doc.checks.entries()) {
      const ok = validateCheck(c, `checks[${i}]`, err);
      if (ok) checks.push(ok);
    }
  }

  if (issues.length > 0) throw new EvalCaseError(issues);
  return {
    schema: EVAL_SCHEMA,
    id: doc.id as string,
    version: doc.version as number,
    role: doc.role as string,
    phase: doc.phase as string,
    covers: (doc.covers as string[] | undefined) ?? [],
    ...(doc.fixture !== undefined ? { fixture: doc.fixture as string } : {}),
    setup: (
      (doc.setup as Array<{ tool: string; args?: Record<string, unknown> }> | undefined) ?? []
    ).map((s) => ({ tool: s.tool, args: s.args ?? {} })),
    prompt: doc.prompt as string,
    ...(doc.max_budget_usd !== undefined ? { max_budget_usd: doc.max_budget_usd as number } : {}),
    checks,
  };
}

export function loadEvalCase(file: string): EvalCase {
  return parseEvalCase(readFileSync(file, 'utf8'), file);
}

// Carga `evals/**/*.yaml` y exige ids únicos en el set. Junta los errores de todos los archivos.
export function loadEvalCases(dir: string): Array<{ file: string; case: EvalCase }> {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        // Los fixtures son repos de ejemplo: sus YAML no son casos.
        if (name !== 'fixtures') walk(p);
      } else if (/\.ya?ml$/.test(name) && !/^config(\.[\w-]+)?\.ya?ml$/.test(name)) files.push(p);
    }
  };
  walk(dir);

  const issues: CaseIssue[] = [];
  const loaded: Array<{ file: string; case: EvalCase }> = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    try {
      const c = loadEvalCase(file);
      const prev = seen.get(c.id);
      if (prev !== undefined) {
        issues.push({ file, field: 'id', message: `duplicado: ${c.id} ya está en ${prev}` });
      } else {
        seen.set(c.id, file);
        loaded.push({ file, case: c });
      }
    } catch (e) {
      if (e instanceof EvalCaseError) issues.push(...e.issues);
      else throw e;
    }
  }
  if (issues.length > 0) throw new EvalCaseError(issues);
  return loaded;
}
