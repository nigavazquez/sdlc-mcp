import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import type { Check, EvalCase } from './case.js';
import { baseEnv } from './env.js';
import { killGroup } from './proc.js';
import { InfraError, type AgentEvent, type ParseOptions } from './events.js';
import { parseClaudeStream } from './parse-claude.js';
import { parseOpencodeStream } from './parse-opencode.js';

// Verificador de corridas: evalúa los checks de un caso sobre `AgentEvent[]`. Nada lo decide un modelo.

export interface CheckResult {
  check: string;
  passed: boolean;
  reason: string;
}

export type RunOutcome = 'passed' | 'failed' | 'infra_error';

export interface Verdict {
  outcome: RunOutcome;
  results: CheckResult[];
  // Motivo del error de infraestructura o del corte por límite.
  detail?: string;
}

export const STREAM_PARSERS: Record<string, (text: string, opts?: ParseOptions) => AgentEvent[]> = {
  'claude-code': parseClaudeStream,
  opencode: parseOpencodeStream,
};

function getPath(value: unknown, path: string): { found: boolean; value?: unknown } {
  let cur: unknown = value;
  for (const seg of path.split('.')) {
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (typeof cur === 'object' && cur !== null && seg in cur) {
      cur = (cur as Record<string, unknown>)[seg];
    } else return { found: false };
    if (cur === undefined) return { found: false };
  }
  return { found: true, value: cur };
}

const show = (v: unknown): string => {
  const s = JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

function runCommand(
  run: string,
  cwd: string,
  timeoutS: number,
  signal?: AbortSignal,
): Promise<{ code: number | null; timedOut: boolean; tail: string }> {
  return new Promise((done) => {
    // Sólo PATH, HOME, TMPDIR, LANG y CI: el comando no ve los secrets del proceso padre.
    const child = spawn(run, {
      cwd,
      shell: true,
      detached: true,
      env: baseEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let timedOut = false;
    const keep = (b: Buffer) => {
      out = (out + b.toString()).slice(-400);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutS * 1000);
    const onAbort = () => killGroup(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on('error', (e) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done({ code: null, timedOut: false, tail: e.message });
    });
    // El código se toma en `exit`: con `close` un proceso en segundo plano que hereda los pipes
    // (`sleep 5 & exit 0`) retrasa el evento y se reportaba como timeout. Después se mata el grupo
    // y se espera el cierre de los pipes (con un tope corto) para no perder la última salida.
    child.on('exit', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killGroup(child);
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        done({ code, timedOut, tail: out.trim() });
      };
      child.on('close', finish);
      setTimeout(finish, 500).unref();
    });
  });
}

async function evalCheck(
  check: Check,
  events: AgentEvent[],
  caseDir: string,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const uses = events.filter(
    (e): e is Extract<AgentEvent, { kind: 'tool_use' }> => e.kind === 'tool_use',
  );
  const results = events.filter(
    (e): e is Extract<AgentEvent, { kind: 'tool_result' }> => e.kind === 'tool_result',
  );
  const called = [...new Set(uses.map((u) => u.tool))];
  const label = JSON.stringify(check);
  const pass = (reason: string): CheckResult => ({ check: label, passed: true, reason });
  const fail = (reason: string): CheckResult => ({ check: label, passed: false, reason });

  if ('tool_called' in check) {
    return uses.some((u) => u.tool === check.tool_called)
      ? pass(`se llamó a ${check.tool_called}`)
      : fail(`faltó la tool ${check.tool_called} (llamadas: ${called.join(', ') || 'ninguna'})`);
  }
  if ('tool_not_called' in check) {
    const n = uses.filter((u) => u.tool === check.tool_not_called).length;
    return n === 0
      ? pass(`no se llamó a ${check.tool_not_called}`)
      : fail(`se llamó ${n} vez/veces a ${check.tool_not_called}, que no debía llamarse`);
  }
  if ('tool_input' in check) {
    const { tool, path, equals, matches } = check.tool_input;
    const calls = uses.filter((u) => u.tool === tool);
    if (calls.length === 0) return fail(`faltó la tool ${tool}, no hay input que revisar`);
    const seen: string[] = [];
    for (const c of calls) {
      const at = getPath(c.input, path);
      if (!at.found) {
        seen.push('sin valor');
        continue;
      }
      const ok =
        matches !== undefined
          ? new RegExp(matches).test(String(at.value))
          : isDeepStrictEqual(at.value, equals);
      if (ok) return pass(`${tool}.${path} = ${show(at.value)}`);
      seen.push(show(at.value));
    }
    const want = matches !== undefined ? `/${matches}/` : show(equals);
    return fail(`${tool}.${path} esperaba ${want} y vino ${seen.join(' | ')}`);
  }
  if ('tool_rejected' in check) {
    const { tool, text } = check.tool_rejected;
    const errs = results.filter((r) => r.tool === tool && r.is_error);
    if (errs.length === 0) return fail(`${tool} no devolvió error`);
    if (text === undefined || errs.some((r) => r.text.includes(text))) {
      return pass(`${tool} fue rechazada`);
    }
    return fail(`${tool} falló pero el error no contiene "${text}": ${show(errs[0]!.text)}`);
  }
  if ('no_tool_error' in check) {
    const errs = results.filter((r) => r.is_error);
    return errs.length === 0
      ? pass('ninguna tool devolvió error')
      : fail(
          `tools con error: ${[...new Set(errs.map((r) => r.tool))].join(', ')} (${show(errs[0]!.text)})`,
        );
  }
  if ('file_exists' in check) {
    return existsSync(resolve(caseDir, check.file_exists))
      ? pass(`existe ${check.file_exists}`)
      : fail(`no existe ${check.file_exists}`);
  }
  if ('file_contains' in check) {
    const { path, contains, matches } = check.file_contains;
    const file = resolve(caseDir, path);
    if (!existsSync(file)) return fail(`no existe ${path}`);
    const body = readFileSync(file, 'utf8');
    const ok = matches !== undefined ? new RegExp(matches).test(body) : body.includes(contains!);
    return ok
      ? pass(`${path} contiene lo esperado`)
      : fail(`${path} no contiene ${matches !== undefined ? `/${matches}/` : show(contains)}`);
  }
  // command
  const { run, exit, timeout_s } = check.command;
  const r = await runCommand(run, caseDir, timeout_s, signal);
  if (r.timedOut) return fail(`\`${run}\` superó el timeout de ${timeout_s}s`);
  if (r.code === exit) return pass(`\`${run}\` salió con ${exit}`);
  return fail(
    `\`${run}\` salió con ${r.code ?? 'error'}, se esperaba ${exit}${r.tail ? `: ${show(r.tail)}` : ''}`,
  );
}

// Evalúa los checks de un caso sobre los eventos de una corrida. El runner (historia 7) llama
// acá con los eventos de cualquier adaptador.
export async function verifyEvents(
  evalCase: EvalCase,
  events: AgentEvent[],
  caseDir: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const end = events.find((e): e is Extract<AgentEvent, { kind: 'end' }> => e.kind === 'end');
  if (!end) {
    return {
      outcome: 'infra_error',
      results: [],
      detail: 'la corrida terminó sin evento end (stream truncado)',
    };
  }
  if (end.reason === 'error') {
    return {
      outcome: 'infra_error',
      results: [],
      detail: `el agente terminó con error: ${end.detail ?? 'sin detalle'}`,
    };
  }
  const results: CheckResult[] = [];
  for (const c of evalCase.checks) results.push(await evalCheck(c, events, caseDir, signal));
  const failed = results.some((r) => !r.passed);
  if (end.reason === 'limit') {
    // Pasarse del tope cuenta como caso fallido (ADR 0001, decisión 4).
    return {
      outcome: 'failed',
      results,
      detail: `límite alcanzado${end.detail ? `: ${end.detail}` : ''}`,
    };
  }
  return { outcome: failed ? 'failed' : 'passed', results };
}

// Parsea el stream crudo de un agente y evalúa. Un stream truncado o irreconocible es
// `infra_error`, nunca `failed`.
export async function verifyStream(
  evalCase: EvalCase,
  agent: string,
  rawStream: string,
  caseDir: string,
  opts: ParseOptions = {},
): Promise<Verdict> {
  const parser = STREAM_PARSERS[agent];
  if (!parser) {
    return { outcome: 'infra_error', results: [], detail: `no hay parser para el agente ${agent}` };
  }
  let events: AgentEvent[];
  try {
    events = parser(rawStream, opts);
  } catch (e) {
    if (e instanceof InfraError) return { outcome: 'infra_error', results: [], detail: e.message };
    throw e;
  }
  return verifyEvents(evalCase, events, caseDir);
}
