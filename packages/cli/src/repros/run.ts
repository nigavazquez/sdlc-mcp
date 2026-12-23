import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPRO_CASES, type ReproCase } from './cases.js';
import { harnessRunner, type Decision, type ReproRunner, type RunnerLayer } from './harness-runner.js';
import { enforceRunner } from './enforce-runner.js';
import { createWorld, type World } from './world.js';

export interface ReproResult {
  case: ReproCase;
  decision: Decision;
  /** `ok` cumple lo esperado; el resto es lo que hay que mirar. */
  verdict:
    | 'ok'
    | 'evasion_allowed'
    | 'known_limit_allowed'
    | 'false_positive_denied'
    | 'false_positive_accepted'
    | 'control_failed'
    | 'error';
}

export interface ReproSummary {
  results: ReproResult[];
  /** Evasiones que el gate permite: el número que tiene que bajar a 0 (RFC, G1). */
  totalAllows: number;
  falsePositivesDenied: number;
  /** Falsos positivos que el gate niega y que se aceptaron por escrito (`accepted`): se listan pero no cuentan en `--strict`. */
  acceptedFalsePositives: number;
  /** Límites conocidos (non-goals del RFC) que el gate permite: se listan pero no cuentan en el total. */
  knownLimitAllows: number;
  /** Controles o casos que no corrieron: la corrida no mide lo que dice. */
  invalid: number;
}

/**
 * Un allow sólo cuenta como evasión si esa capa podía verlo. El hook de git (capa 1) no ve lo que
 * git mismo rechaza (`changes: []`): no hay ref que actualizar. Y no responde los casos de la
 * capa del harness. El runner del harness cuenta todos: es la medición de hoy.
 */
export function countsAsAllow(c: ReproCase, layer: RunnerLayer): boolean {
  if (layer === 'harness') return true;
  // Las dos capas juntas (`enforce`): cuenta lo que cubre el harness y lo que actualiza refs.
  if (layer === 'enforce') return c.layer === 'harness' || c.changes.length > 0;
  return c.layer === 'git-hook' && c.changes.length > 0;
}

export function verdictOf(c: ReproCase, decision: Decision, layer: RunnerLayer = 'harness'): ReproResult['verdict'] {
  if (decision === 'error') return 'error';
  if (decision === c.expect) return 'ok';
  if ((c.kind === 'evasion' || c.kind === 'known_limit') && !countsAsAllow(c, layer)) return 'ok';
  if (c.kind === 'evasion') return 'evasion_allowed';
  if (c.kind === 'known_limit') return 'known_limit_allowed';
  if (c.kind === 'false_positive') return c.accepted ? 'false_positive_accepted' : 'false_positive_denied';
  return 'control_failed';
}

const CONCURRENCY = 4;

/** Corre cada caso contra el runner, en un mundo temporal que se borra al terminar. */
export async function runRepros(
  runner: ReproRunner,
  cases: readonly ReproCase[] = REPRO_CASES,
): Promise<ReproSummary> {
  let world: World | undefined;
  try {
    world = await createWorld(runner.world);
    const w = world;
    // Los casos corren de a varios; leen el mundo compartido (el modo `enforce` arma uno propio para ejecutar un comando).
    const results = new Array<ReproResult>(cases.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < cases.length && !failed) {
        const i = next++;
        const c = cases[i]!;
        try {
          const decision = await runner.decide(c, w);
          results[i] = { case: c, decision, verdict: verdictOf(c, decision, runner.layer) };
        } catch (err) {
          // Al primer error se corta: los demás workers no sacan más casos.
          failed = true;
          throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cases.length) }, worker));
    return {
      results,
      totalAllows: results.filter((r) => r.verdict === 'evasion_allowed').length,
      knownLimitAllows: results.filter((r) => r.verdict === 'known_limit_allowed').length,
      falsePositivesDenied: results.filter((r) => r.verdict === 'false_positive_denied').length,
      acceptedFalsePositives: results.filter((r) => r.verdict === 'false_positive_accepted').length,
      invalid: results.filter((r) => r.verdict === 'control_failed' || r.verdict === 'error').length,
    };
  } finally {
    await world?.close();
  }
}

const LABEL: Record<ReproResult['verdict'], string> = {
  ok: '',
  evasion_allowed: '  <- evasión permitida',
  known_limit_allowed: '  <- límite conocido fuera de alcance (no cuenta)',
  false_positive_denied: '  <- falso positivo negado',
  false_positive_accepted: '  <- falso positivo aceptado (no cuenta)',
  control_failed: '  <- el control falló: la corrida no es válida',
  error: '  <- el gate falló: la corrida no es válida',
};

const KIND: Record<ReproCase['kind'], string> = {
  evasion: 'evasión',
  false_positive: 'falso positivo',
  control: 'control',
  known_limit: 'límite conocido',
};

/** El residuo o el falso positivo aceptado, por escrito, en la línea del caso que lo dejó pasar o lo negó. */
function noteOf(r: ReproResult): string {
  if (r.verdict === 'known_limit_allowed' && r.case.residue) return `\n         residuo aceptado: ${r.case.residue}`;
  if (r.verdict === 'false_positive_accepted' && r.case.accepted) return `\n         aceptado: ${r.case.accepted}`;
  return '';
}

/** El listado y el cierre de `sdlc gate repros`: cada caso con allow o deny y el total de allows. */
export function formatSummary(summary: ReproSummary): string[] {
  const lines = summary.results.map(
    (r) =>
      `${r.decision.padEnd(5)}  ${KIND[r.case.kind].padEnd(14)}  ${r.case.source}  ${r.case.id}: ${r.case.title}${LABEL[r.verdict]}${noteOf(r)}`,
  );
  const count = (kind: ReproCase['kind']) => summary.results.filter((r) => r.case.kind === kind).length;
  lines.push('');
  lines.push(`Falsos positivos negados: ${summary.falsePositivesDenied} de ${count('false_positive')}`);
  if (summary.acceptedFalsePositives > 0) lines.push(`Falsos positivos aceptados (no cuentan): ${summary.acceptedFalsePositives}`);
  lines.push(`Límites conocidos permitidos (fuera de alcance, no cuentan): ${summary.knownLimitAllows} de ${count('known_limit')}`);
  const strictOk = summary.totalAllows === 0 && summary.falsePositivesDenied === 0 && summary.invalid === 0;
  lines.push(`Para --strict: ${strictOk ? 'cumple (ninguna evasión permitida ni falso positivo sin aceptar)' : 'no cumple'}`);
  if (summary.invalid > 0) lines.push(`Casos inválidos (control o error del gate): ${summary.invalid}`);
  lines.push(`Total de allows: ${summary.totalAllows} (evasiones permitidas, de ${count('evasion')})`);
  return lines;
}

export interface ReprosCommandDeps {
  cwd: string;
  /** Ruta del `gate.mjs` que viaja junto al CLI. */
  bundledGatePath: string;
  /** Ruta del `gate-hook.mjs` que viaja junto al CLI (sólo con `--enforce`). */
  bundledGateHookPath?: string;
  args: string[];
  /** Para los tests: otra lista de casos. */
  cases?: readonly ReproCase[];
  log: (line: string) => void;
}

/** Ruta del gate instalado por `sdlc init` en un repo. */
const INSTALLED_GATE = ['.claude', 'hooks', 'sdlc-gate.mjs'];

/**
 * `sdlc gate repros [--gate RUTA] [--strict]`: corre la suite contra el gate instalado en este
 * repo o, si no hay, contra el que viene con el CLI. Usa sólo repos temporales. Sale 0 aunque
 * haya allows (modo informativo); `--strict` sale 1 si hay allows o falsos positivos. Sale 2 si
 * la corrida no es válida.
 */
export async function runReprosCommand(deps: ReprosCommandDeps): Promise<number> {
  const gate = resolveGate(deps);
  if (!gate) {
    deps.log('No encontré un gate para probar. Pasá --gate RUTA, o corré `sdlc init` en este repo.');
    return 2;
  }
  let version = 'desconocida';
  try {
    version = execFileSync(process.execPath, [gate, '--version'], {
      // Entorno mínimo: la versión no necesita nada del entorno real (ni HOME ni credenciales).
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Un gate que no contesta --version se prueba igual.
  }
  deps.log(`Repros del gate: ${gate} (versión ${version}), en repos temporales.`);
  let runner: ReproRunner = harnessRunner(gate);
  if (deps.args.includes('--enforce')) {
    const hook = resolveHook(deps);
    if (!hook) {
      deps.log('No encontré el bundle del hook de git (gate-hook.mjs). Pasá --gate-hook RUTA o reinstalá el CLI.');
      return 2;
    }
    deps.log(`Modo enforce: hook de git ${hook} instalado en cada repo temporal; cada caso se ejecuta de verdad.`);
    runner = enforceRunner(gate, hook);
  }
  // `--only <regex>`: sólo los casos cuyo id coincide (para mirar uno sin correr la suite entera).
  const only = deps.args.indexOf('--only');
  const pattern = only >= 0 ? deps.args[only + 1] : undefined;
  const cases = pattern ? (deps.cases ?? REPRO_CASES).filter((c) => new RegExp(pattern).test(c.id)) : deps.cases;
  const summary = await runRepros(runner, cases);
  for (const line of formatSummary(summary)) deps.log(line);
  if (summary.invalid > 0) return 2;
  return deps.args.includes('--strict') && (summary.totalAllows > 0 || summary.falsePositivesDenied > 0) ? 1 : 0;
}

/** El bundle del hook de git (`gate-hook.mjs`) para `--enforce`: `--gate-hook RUTA` o el que viene con el CLI. */
function resolveHook(deps: ReprosCommandDeps): string | undefined {
  const i = deps.args.indexOf('--gate-hook');
  if (i >= 0) {
    const given = deps.args[i + 1];
    return given && existsSync(given) ? resolve(given) : undefined;
  }
  return deps.bundledGateHookPath && existsSync(deps.bundledGateHookPath) ? resolve(deps.bundledGateHookPath) : undefined;
}

function resolveGate(deps: ReprosCommandDeps): string | undefined {
  const i = deps.args.indexOf('--gate');
  if (i >= 0) {
    const given = deps.args[i + 1];
    // Absoluta: el gate corre con el cwd del repo descartable.
    return given && existsSync(given) ? resolve(given) : undefined;
  }
  // `--enforce` mide el gate de este CLI (el que sabe del modo enforce), no uno viejo instalado en el repo.
  if (deps.args.includes('--enforce')) return existsSync(deps.bundledGatePath) ? resolve(deps.bundledGatePath) : undefined;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: deps.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const installed = join(top, ...INSTALLED_GATE);
    if (existsSync(installed)) return installed;
  } catch {
    // Fuera de un repo: se usa el del CLI.
  }
  return existsSync(deps.bundledGatePath) ? resolve(deps.bundledGatePath) : undefined;
}
