import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { EvalCase } from './case.js';
import type { EvalConfig, EvalTarget, ModelLevel } from './config.js';
import { MODEL_LEVELS } from './config.js';
import {
  InfraError,
  type AgentAdapter,
  type AgentEvent,
  type RunLimits,
} from './events.js';
import { callTool, type MemoryServer } from './server.js';
import { verifyEvents, type CheckResult, type RunOutcome } from './verify.js';

// Runner de `sdlc eval` (ADR 0001): por destino y por caso copia el fixture a un directorio
// temporal, hace el setup contra el server en memoria, corre el agente con tope de tokens, de
// costo y de tiempo (los aplica el runner, no el agente) y evalúa los checks sobre AgentEvent[].

export interface CaseResult {
  id: string;
  version: number;
  target: string;
  agent: string;
  model: string;
  outcome: RunOutcome;
  attempts: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  // null: ni el agente informó costo ni hay `pricing` para el modelo.
  cost_usd: number | null;
  results: CheckResult[];
  detail?: string;
}

export interface TargetReport {
  target: string;
  agent: string;
  required: boolean;
  // Umbral efectivo de este destino: flag > el del destino > global.
  threshold: number;
  pass_rate: number;
  passed: number;
  total: number;
  infra_errors: number;
  cases: CaseResult[];
}

export interface EvalReport {
  threshold: number;
  targets: TargetReport[];
  exit_code: 0 | 1 | 2;
}

export type SelectedCase = { file: string; case: EvalCase };

/** `model_hint` de la fase del caso, leído del frontmatter del catálogo. Sin dato: `sonnet`. */
export function modelHint(evalCase: EvalCase, catalogDir: string | undefined): ModelLevel {
  if (catalogDir !== undefined) {
    const file = join(catalogDir, 'roles', evalCase.role, 'phases', `${evalCase.phase}.md`);
    if (existsSync(file)) {
      const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
      const m = /^model_hint:\s*(\w+)\s*$/m.exec(fm)?.[1];
      if (m && (MODEL_LEVELS as readonly string[]).includes(m)) return m as ModelLevel;
    }
  }
  return 'sonnet';
}

export function costOf(
  reported: number | undefined,
  usage: { input: number; output: number },
  price: { input: number; output: number } | undefined,
): number | null {
  if (reported !== undefined) return reported;
  if (price) return (usage.input * price.input + usage.output * price.output) / 1_000_000;
  return null;
}

export interface AgentRun {
  events: AgentEvent[];
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  limited?: string;
}

/**
 * Corre un adaptador aplicando los topes. Corta el proceso (abort) al pasarse de tiempo, de tokens o
 * de costo; el caso termina con `end: limit`. Un adaptador que lanza (stream irreconocible) propaga
 * el error: el llamador lo cuenta como infraestructura.
 */
export async function runAgent(
  adapter: AgentAdapter,
  input: { caseDir: string; prompt: string; model: string; effort?: string; limits: RunLimits },
  pricing: EvalConfig['pricing'],
  signal?: AbortSignal,
): Promise<AgentRun> {
  const ctl = new AbortController();
  // La señal de afuera (Ctrl-C, cancel del CI) corta al agente igual que un tope.
  const outer = () => ctl.abort();
  signal?.addEventListener('abort', outer, { once: true });
  if (signal?.aborted) ctl.abort();
  const events: AgentEvent[] = [];
  let inTok = 0;
  let outTok = 0;
  let reported: number | undefined;
  let limited: string | undefined;
  const price = pricing[input.model];

  const over = (): string | undefined => {
    if (inTok + outTok > input.limits.max_tokens) {
      return `max_tokens (${inTok + outTok} > ${input.limits.max_tokens})`;
    }
    const cost = costOf(reported, { input: inTok, output: outTok }, price);
    if (input.limits.max_budget_usd !== undefined && cost !== null && cost > input.limits.max_budget_usd) {
      return `max_budget_usd (${cost.toFixed(4)} > ${input.limits.max_budget_usd})`;
    }
    return undefined;
  };

  const timer = setTimeout(() => {
    limited ??= `timeout_s (${input.limits.timeout_s}s)`;
    ctl.abort();
  }, input.limits.timeout_s * 1000);

  try {
    const iterable = adapter.run({ ...input, signal: ctl.signal });
    for await (const ev of iterable) {
      if (ctl.signal.aborted) break;
      events.push(ev);
      if (ev.kind === 'usage') {
        inTok += ev.input_tokens;
        outTok += ev.output_tokens;
        if (ev.cost_usd !== undefined) reported = (reported ?? 0) + ev.cost_usd;
        const why = over();
        if (why) {
          limited = why;
          ctl.abort();
          break;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', outer);
    ctl.abort(); // por si el for salió antes de que el adaptador terminara
  }

  let out = events;
  if (limited !== undefined) {
    out = [...events.filter((e) => e.kind !== 'end'), { kind: 'end', reason: 'limit', detail: limited }];
  } else {
    // El agente que sólo informa el uso al final (Claude Code) se revisa acá.
    const why = over();
    if (why) {
      limited = why;
      out = [...events.filter((e) => e.kind !== 'end'), { kind: 'end', reason: 'limit', detail: why }];
    }
  }
  return {
    events: out,
    input_tokens: inTok,
    output_tokens: outTok,
    cost_usd: costOf(reported, { input: inTok, output: outTok }, price),
    ...(limited !== undefined ? { limited } : {}),
  };
}

const sub = (v: unknown, vars: Record<string, string>): unknown => {
  if (typeof v === 'string') return v.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
  if (Array.isArray(v)) return v.map((x) => sub(x, vars));
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x, vars)]));
  }
  return v;
};

export interface RunOptions {
  config: EvalConfig;
  cases: SelectedCase[];
  server: Pick<MemoryServer, 'url' | 'token'>;
  adapters: (target: EvalTarget) => AgentAdapter | undefined;
  targets: EvalTarget[];
  // Umbral global (o el del flag, si hay).
  threshold: number;
  // `--threshold`: manda sobre el umbral de cada destino.
  thresholdOverride?: number;
  limits: RunLimits;
  retries: number;
  budgetOverride?: number;
  // `--model`: pisa el modelo de todas las fases.
  modelOverride?: string;
  // `--effort`: nivel de esfuerzo que se le pasa a claude (opencode lo ignora).
  effort?: string;
  catalogDir?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (line: string) => void;
  // Cancela la corrida: mata al agente en curso y no arranca más casos.
  signal?: AbortSignal;
}

async function attemptCase(
  item: SelectedCase,
  target: EvalTarget,
  adapter: AgentAdapter,
  model: string,
  opts: RunOptions,
  tmpRoot: string,
  n: number,
): Promise<{ outcome: RunOutcome; results: CheckResult[]; detail?: string; run?: AgentRun }> {
  const caseDir = join(tmpRoot, `${target.id}-${item.case.id}-${n}`, 'case');
  mkdirSync(caseDir, { recursive: true });
  try {
    if (item.case.fixture !== undefined) {
      const src = resolve(dirname(item.file), item.case.fixture);
      if (!existsSync(src)) throw new InfraError(`no existe el fixture ${item.case.fixture}`);
      cpSync(src, caseDir, { recursive: true });
    }
    await adapter.prepare(caseDir, { url: opts.server.url, token: opts.server.token });
    // `{{run}}`: sufijo único por intento. El server en memoria se comparte entre casos, destinos y
    // reintentos, y el slug de un flow no se repite: el setup lo usa (`slug: "caso-{{run}}"`).
    const vars: Record<string, string> = { run: randomBytes(4).toString('hex') };
    for (const step of item.case.setup) {
      const body = (await callTool(
        opts.server,
        step.tool,
        sub(step.args, vars) as Record<string, unknown>,
        opts.fetchImpl,
      )) as {
        data?: {
          flow_id?: unknown;
          flow?: { flow_id?: unknown };
          story?: { story_id?: unknown };
          story_refs?: Array<{ external_id?: unknown }>;
        };
      };
      const fid = body.data?.flow_id ?? body.data?.flow?.flow_id;
      if (typeof fid === 'string') vars.flow_id = fid;
      // `{{story_id}}`: la historia que dejó el setup (create_stories devuelve sólo la clave
      // externa; el id es `<flow_id>::<clave>`). La primera historia creada gana.
      const sid = body.data?.story?.story_id;
      const ref = body.data?.story_refs?.[0]?.external_id;
      if (typeof sid === 'string') vars.story_id = sid;
      else if (typeof ref === 'string' && vars.flow_id !== undefined && vars.story_id === undefined) {
        vars.story_id = `${vars.flow_id}::${ref}`;
      }
    }
    // Tope por intento: el flag manda, después el del caso, después el de la config.
    const budget = opts.budgetOverride ?? item.case.max_budget_usd ?? opts.limits.max_budget_usd;
    const limits: RunLimits = {
      timeout_s: opts.limits.timeout_s,
      max_tokens: opts.limits.max_tokens,
      ...(budget !== undefined ? { max_budget_usd: budget } : {}),
    };
    const run = await runAgent(
      adapter,
      {
        caseDir,
        prompt: String(sub(item.case.prompt, vars)),
        model,
        ...(opts.effort !== undefined && target.agent === 'claude-code' ? { effort: opts.effort } : {}),
        limits,
      },
      opts.config.pricing,
      opts.signal,
    );
    const v = await verifyEvents(item.case, run.events, caseDir, opts.signal);
    return { outcome: v.outcome, results: v.results, ...(v.detail ? { detail: v.detail } : {}), run };
  } catch (e) {
    return { outcome: 'infra_error', results: [], detail: (e as Error).message };
  }
}

export async function runEval(opts: RunOptions): Promise<EvalReport> {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'sdlc-evalrun-'));
  const reports: TargetReport[] = [];
  try {
    for (const target of opts.targets) {
      const adapter = opts.adapters(target);
      const cases: CaseResult[] = [];
      for (const item of opts.cases) {
        if (opts.signal?.aborted) break;
        const hint = modelHint(item.case, opts.catalogDir);
        const model = opts.modelOverride ?? target.models[hint];
        const base = {
          id: item.case.id,
          version: item.case.version,
          target: target.id,
          agent: target.agent,
          model,
        };
        if (!adapter) {
          cases.push({
            ...base, outcome: 'infra_error', attempts: 0, duration_ms: 0, input_tokens: 0,
            output_tokens: 0, cost_usd: null, results: [],
            detail: `no hay adaptador para el agente ${target.agent}`,
          });
          continue;
        }
        let attempts = 0;
        let duration = 0;
        let inTok = 0;
        let outTok = 0;
        let cost: number | null = null;
        let last: Awaited<ReturnType<typeof attemptCase>> | undefined;
        // Un reintento sólo de los que fallan; un error de infraestructura no se reintenta.
        while (attempts < 1 + opts.retries) {
          attempts++;
          opts.onProgress?.(`${target.id}/${item.case.id} intento ${attempts}`);
          const t0 = Date.now();
          last = await attemptCase(item, target, adapter, model, opts, tmpRoot, attempts);
          duration += Date.now() - t0;
          if (last.run) {
            inTok += last.run.input_tokens;
            outTok += last.run.output_tokens;
            if (last.run.cost_usd !== null) cost = (cost ?? 0) + last.run.cost_usd;
          }
          if (last.outcome !== 'failed' || opts.signal?.aborted) break;
        }
        if (opts.signal?.aborted) break; // corrida cancelada: el caso a medias no cuenta
        cases.push({
          ...base,
          outcome: last!.outcome,
          attempts,
          duration_ms: duration,
          input_tokens: inTok,
          output_tokens: outTok,
          cost_usd: cost,
          results: last!.results,
          ...(last!.detail ? { detail: last!.detail } : {}),
        });
      }
      const passed = cases.filter((c) => c.outcome === 'passed').length;
      reports.push({
        target: target.id,
        agent: target.agent,
        required: target.required,
        threshold: opts.thresholdOverride ?? target.threshold ?? opts.threshold,
        pass_rate: cases.length === 0 ? 1 : passed / cases.length,
        passed,
        total: cases.length,
        infra_errors: cases.filter((c) => c.outcome === 'infra_error').length,
        cases,
      });
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  // Sólo los destinos `required` deciden el código de salida.
  const deciding = reports.filter((r) => r.required);
  let exit: 0 | 1 | 2 = 0;
  if (deciding.some((r) => r.infra_errors > 0)) exit = 2;
  else if (deciding.some((r) => r.pass_rate < r.threshold)) exit = 1;
  return { threshold: opts.threshold, targets: reports, exit_code: exit };
}
