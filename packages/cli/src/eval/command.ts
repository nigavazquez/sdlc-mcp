import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAdapter } from './adapters.js';
import { EvalCaseError, loadEvalCases } from './case.js';
import type { AgentAdapter } from './events.js';
import { EvalConfigError, loadEvalConfig, type EvalConfig } from './config.js';
import { EVAL_TRIGGERS, reportRuns, type EvalTrigger } from './report.js';
import { runEval, type EvalReport } from './runner.js';
import { changedFiles, gitToplevel, selectCases } from './select.js';
import { startMemoryServer } from './server.js';

// `sdlc eval [--dir evals] [--changed-since REF] [--case ID] [--target ID] [--model P/M] [--effort low|medium|high|xhigh|max]
//   [--threshold 0.9] [--max-budget-usd 0.5] [--timeout-s N] [--max-tokens N] [--retries 1]
//   [--server-cmd CMD] [--json] [--report [--trigger pr|schedule|manual] [--workspace W] [--server URL]]`
// Sale con 0 si pasa, 1 si la tasa de los destinos required baja del umbral, 2 si un caso no se
// pudo correr (error de infraestructura) o los argumentos son inválidos.

const VALUE_FLAGS = [
  '--dir', '--config', '--changed-since', '--case', '--target', '--model', '--threshold',
  '--max-budget-usd', '--timeout-s', '--max-tokens', '--retries', '--server-cmd', '--catalog-dir',
  '--trigger', '--workspace', '--server', '--effort',
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BOOL_FLAGS = ['--json', '--report'];

export interface EvalCommandDeps {
  cwd: string;
  args: string[];
  log: (line: string) => void;
  err: (line: string) => void;
  // Inyectables para los tests.
  adapters?: (agent: string, env: string[]) => AgentAdapter | undefined;
  startServer?: typeof startMemoryServer;
  reportRuns?: typeof reportRuns;
}

function parseFlags(
  args: string[],
): { values: Record<string, string>; json: boolean; report: boolean } | string {
  const values: Record<string, string> = {};
  let json = false;
  let report = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (BOOL_FLAGS.includes(a)) {
      if (a === '--json') json = true;
      else report = true;
    } else if (VALUE_FLAGS.includes(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) return `${a} espera un valor`;
      values[a] = v;
      i++;
    } else {
      return `argumento desconocido: ${a}`;
    }
  }
  return { values, json, report };
}

const num = (v: string | undefined, name: string): number | undefined | string => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : `${name} espera un número, no "${v}"`;
};

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

export function formatTable(report: EvalReport, effort?: string): string {
  const out: string[] = [];
  for (const t of report.targets) {
    out.push(
      `Destino ${t.target} (${t.agent}${t.required ? ', required' : ', informativo'}): ` +
        `${t.passed}/${t.total} = ${(t.pass_rate * 100).toFixed(0)}% (umbral ${(t.threshold * 100).toFixed(0)}%)`,
    );
    if (effort !== undefined) {
      const models = [...new Set(t.cases.map((c) => c.model))];
      const applies = t.agent === 'claude-code';
      out.push(
        `  modelo: ${models.length > 0 ? models.join(', ') : 'n/a'} · ` +
          (applies ? `effort: ${effort}` : `effort: no se aplica a ${t.agent}`),
      );
    }
    const rows = [['caso', 'veredicto', 'intentos', 'duración', 'tokens', 'costo']];
    for (const c of t.cases) {
      rows.push([
        c.id,
        c.outcome === 'infra_error' ? 'infra' : c.outcome === 'passed' ? 'pasó' : 'falló',
        String(c.attempts),
        `${(c.duration_ms / 1000).toFixed(1)}s`,
        `${c.input_tokens + c.output_tokens}`,
        c.cost_usd === null ? 'desconocido' : `$${c.cost_usd.toFixed(4)}`,
      ]);
    }
    const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
    for (const r of rows) out.push('  ' + r.map((cell, i) => pad(cell, w[i]!)).join('  ').trimEnd());
    for (const c of t.cases) {
      if (c.outcome === 'passed') continue;
      if (c.detail) out.push(`  ${c.id}: ${c.detail}`);
      for (const r of c.results.filter((x) => !x.passed)) out.push(`  ${c.id}: ${r.check} -> ${r.reason}`);
    }
    out.push('');
  }
  return out.join('\n').trimEnd();
}

export async function runEvalCommand(deps: EvalCommandDeps): Promise<number> {
  const fail = (msg: string): number => {
    deps.err(`sdlc eval: ${msg}`);
    return 2;
  };
  const parsed = parseFlags(deps.args);
  if (typeof parsed === 'string') return fail(parsed);
  const { values: f, json, report: wantReport } = parsed;
  const effort = f['--effort'];
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    return fail(`--effort espera low, medium, high, xhigh o max, no "${effort}"`);
  }
  const trigger = f['--trigger'] ?? 'manual';
  if (!(EVAL_TRIGGERS as readonly string[]).includes(trigger)) {
    return fail(`--trigger espera pr, schedule o manual, no "${trigger}"`);
  }
  if (!wantReport && (f['--trigger'] !== undefined || f['--workspace'] !== undefined || f['--server'] !== undefined)) {
    return fail('--trigger, --workspace y --server sólo valen junto con --report');
  }

  const dir = resolve(deps.cwd, f['--dir'] ?? 'evals');
  const configFile = resolve(deps.cwd, f['--config'] ?? join(dir, 'config.yaml'));
  if (!existsSync(dir)) return fail(`no existe el directorio de casos ${dir}`);
  if (!existsSync(configFile)) return fail(`falta la config de destinos ${configFile} (sdlc.eval-config/v1)`);

  let config: EvalConfig;
  let all: ReturnType<typeof loadEvalCases>;
  try {
    config = loadEvalConfig(configFile);
    all = loadEvalCases(dir);
  } catch (e) {
    if (e instanceof EvalCaseError || e instanceof EvalConfigError) return fail(`\n${e.message}`);
    throw e;
  }

  const threshold = num(f['--threshold'], '--threshold');
  const budget = num(f['--max-budget-usd'], '--max-budget-usd');
  const timeout = num(f['--timeout-s'], '--timeout-s');
  const maxTokens = num(f['--max-tokens'], '--max-tokens');
  const retries = num(f['--retries'], '--retries');
  for (const v of [threshold, budget, timeout, maxTokens, retries]) if (typeof v === 'string') return fail(v);
  const th = (threshold as number | undefined) ?? config.threshold;
  if (th > 1) return fail('--threshold va de 0 a 1');

  // Selección: --case, luego --changed-since.
  let selected = all;
  if (f['--case'] !== undefined) {
    const ids = f['--case'].split(',');
    const unknown = ids.filter((id) => !all.some((c) => c.case.id === id));
    if (unknown.length > 0) return fail(`caso desconocido: ${unknown.join(', ')}`);
    selected = selected.filter((c) => ids.includes(c.case.id));
  }
  if (f['--changed-since'] !== undefined) {
    try {
      selected = selectCases(selected, changedFiles(f['--changed-since'], deps.cwd), {
        root: gitToplevel(deps.cwd),
        configFile,
      });
    } catch (e) {
      return fail(`no se pudo leer el diff contra ${f['--changed-since']}: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  let targets = config.targets;
  if (f['--target'] !== undefined) {
    targets = targets.filter((t) => t.id === f['--target']);
    if (targets.length === 0) {
      return fail(`destino desconocido: ${f['--target']} (hay: ${config.targets.map((t) => t.id).join(', ')})`);
    }
  }

  const finish = (report: EvalReport): number => {
    if (json) deps.log(JSON.stringify(report, null, 2));
    else deps.log(formatTable(report, f['--effort']));
    return report.exit_code;
  };

  if (selected.length === 0) {
    deps.err('sdlc eval: ningún caso afectado, no hay nada que correr');
    return finish({
      threshold: th,
      targets: targets.map((t) => ({
        target: t.id, agent: t.agent, required: t.required, threshold: (threshold as number | undefined) ?? t.threshold ?? config.threshold, pass_rate: 1, passed: 0, total: 0,
        infra_errors: 0, cases: [],
      })),
      exit_code: 0,
    });
  }

  const serverCmd =
    f['--server-cmd'] ??
    (existsSync(join(deps.cwd, 'apps/server/dist/index.js')) ? 'node apps/server/dist/index.js' : undefined);
  if (serverCmd === undefined) return fail('falta --server-cmd (por ejemplo "node apps/server/dist/index.js")');

  const catalogDir = f['--catalog-dir'] ?? 'packages/catalog';

  if (!targets.some((t) => t.required)) {
    deps.err('sdlc eval: ningún destino es required: el código de salida será 0 pase lo que pase');
  }

  // Ctrl-C o el cancel del CI: abortar la corrida (mata al agente), parar el server y borrar los
  // temporales antes de salir con 128 + señal. Server y agente viven en grupos de procesos propios.
  const ctl = new AbortController();
  let signalExit: number | undefined;
  const onSignal = (code: number) => () => {
    signalExit ??= code;
    ctl.abort();
  };
  const onInt = onSignal(130);
  const onTerm = onSignal(143);
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const server = await (deps.startServer ?? startMemoryServer)({
      cmd: serverCmd,
      cwd: deps.cwd,
      signal: ctl.signal,
    }).catch((e: Error) => e);
    if (server instanceof Error) return signalExit ?? fail(server.message);
    try {
      const report = await runReport(server);
      if (wantReport && signalExit === undefined) {
        // Un reporte fallido no cambia el código de salida: el resultado de las evals es el del runner.
        const problem = await (deps.reportRuns ?? reportRuns)({
          cwd: deps.cwd,
          report,
          trigger: trigger as EvalTrigger,
          ...(f['--workspace'] !== undefined ? { workspace: f['--workspace'] } : {}),
          ...(f['--server'] !== undefined ? { server: f['--server'] } : {}),
          memory: server,
          log: (line) => deps.err(line),
        });
        if (problem) deps.err(`sdlc eval --report: no se reportó la corrida: ${problem}`);
      }
      return signalExit ?? finish(report);
    } finally {
      await server.stop();
    }
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }

  async function runReport(server: Awaited<ReturnType<typeof startMemoryServer>>): Promise<EvalReport> {
    return runEval({
      signal: ctl.signal,
      config,
      cases: selected,
      server,
      targets,
      threshold: th,
      ...(threshold !== undefined ? { thresholdOverride: th } : {}),
      limits: {
        timeout_s: (timeout as number | undefined) ?? config.limits.timeout_s,
        max_tokens: (maxTokens as number | undefined) ?? config.limits.max_tokens,
        ...(config.limits.max_budget_usd !== undefined
          ? { max_budget_usd: config.limits.max_budget_usd }
          : {}),
      },
      ...(budget !== undefined ? { budgetOverride: budget as number } : {}),
      retries: (retries as number | undefined) ?? 1,
      adapters: (t) => (deps.adapters ?? createAdapter)(t.agent, t.env),
      ...(f['--model'] !== undefined ? { modelOverride: f['--model'] } : {}),
      ...(effort !== undefined ? { effort } : {}),
      catalogDir: resolve(deps.cwd, catalogDir),
      onProgress: (line) => deps.err(`… ${line}`),
    });
  }
}
