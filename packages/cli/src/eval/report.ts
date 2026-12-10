import { execFileSync } from 'node:child_process';
import { readConfig } from '../gate/config.js';
import { gitTree } from '../gate/git.js';
import { DEFAULT_SERVER } from '../init/init.js';
import { getAccessToken } from '../token.js';
import type { EvalReport, TargetReport } from './runner.js';
import { callTool, type MemoryServer } from './server.js';

// `sdlc eval --report`: manda una corrida por destino a `POST /evals/v1/runs` (historia #424).
// Sólo viajan resultados por caso (id, veredicto, intentos, duración, costo, tokens, modelo): nada de
// prompts, transcripts ni código. Credencial: `SDLC_EVAL_TOKEN` (CI) o la sesión de `sdlc login`.

export type EvalTrigger = 'pr' | 'schedule' | 'manual';
export const EVAL_TRIGGERS: readonly EvalTrigger[] = ['pr', 'schedule', 'manual'];

export interface RunBody {
  workspace: string;
  catalog_version: string;
  catalog_digest: string;
  git_sha: string | null;
  trigger: EvalTrigger;
  threshold: number;
  pass_rate: number;
  target: string;
  agent: string;
  model: string | null;
  cases: Array<{
    id: string;
    version: number;
    verdict: 'passed' | 'failed' | 'infra_error';
    attempts: number;
    duration_ms: number;
    cost_usd: number | null;
    input_tokens: number;
    output_tokens: number;
    model: string;
  }>;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

export function buildRunBodies(
  report: EvalReport,
  meta: {
    workspace: string;
    trigger: EvalTrigger;
    catalog: { version: string; digest: string };
    gitSha: string | null;
  },
): RunBody[] {
  return report.targets
    .filter((t: TargetReport) => t.cases.length > 0)
    .map((t) => {
      const models = [...new Set(t.cases.map((c) => c.model))];
      return {
        workspace: meta.workspace,
        catalog_version: meta.catalog.version,
        catalog_digest: meta.catalog.digest,
        git_sha: meta.gitSha,
        trigger: meta.trigger,
        threshold: round3(report.threshold),
        pass_rate: round3(t.pass_rate),
        target: t.target,
        agent: t.agent,
        // El modelo de cada caso va en `cases[]`; acá, el común si todos coinciden.
        model: models.length === 1 ? models[0]! : null,
        cases: t.cases.map((c) => ({
          id: c.id,
          version: c.version,
          verdict: c.outcome,
          attempts: c.attempts,
          duration_ms: Math.round(c.duration_ms),
          cost_usd: c.cost_usd,
          input_tokens: c.input_tokens,
          output_tokens: c.output_tokens,
          model: c.model,
        })),
      };
    });
}

function repoConfig(cwd: string): { server_url?: string; workspace?: string } {
  try {
    const tree = gitTree(cwd);
    if (!tree) return {};
    const c = readConfig(tree.mainRoot);
    return { server_url: c.server_url, workspace: c.workspace };
  } catch {
    return {};
  }
}

function gitSha(cwd: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

export interface ReportDeps {
  cwd: string;
  report: EvalReport;
  trigger: EvalTrigger;
  /** `--workspace`; si falta, el de `.claude/sdlc/config.json`. */
  workspace?: string;
  /** `--server`; si falta, `SDLC_SERVER_URL`, luego la config del repo y por último el default. */
  server?: string;
  env?: Record<string, string | undefined>;
  /** El server en memoria: de ahí salen la versión y el digest del catálogo que se evaluó. */
  memory: Pick<MemoryServer, 'url' | 'token'>;
  fetch?: typeof fetch;
  getToken?: (serverUrl: string) => Promise<string>;
  log: (line: string) => void;
}

/** Devuelve un mensaje de error, o undefined si se reportó todo. */
export async function reportRuns(deps: ReportDeps): Promise<string | undefined> {
  const env = deps.env ?? process.env;
  const f = deps.fetch ?? fetch;
  const cfg = repoConfig(deps.cwd);
  const workspace = deps.workspace ?? cfg.workspace;
  if (!workspace) return 'falta --workspace (o un repo habilitado con sdlc init)';
  const serverUrl = (deps.server ?? env.SDLC_SERVER_URL ?? cfg.server_url ?? DEFAULT_SERVER).replace(/\/+$/, '');

  let catalog: { version: string; digest: string };
  try {
    const who = (await callTool(deps.memory, 'whoami', {}, f)) as {
      data?: { catalog_version?: unknown; catalog_digest?: unknown };
    };
    if (typeof who.data?.catalog_version !== 'string' || typeof who.data.catalog_digest !== 'string') {
      return 'el server en memoria no informó la versión del catálogo';
    }
    catalog = { version: who.data.catalog_version, digest: who.data.catalog_digest };
  } catch (e) {
    return `no se pudo leer la versión del catálogo: ${(e as Error).message}`;
  }

  let token: string;
  if (env.SDLC_EVAL_TOKEN) {
    token = env.SDLC_EVAL_TOKEN;
  } else {
    try {
      token = await (deps.getToken ?? ((u: string) => getAccessToken(u)))(serverUrl);
    } catch (e) {
      return `${(e as Error).message} (o definí SDLC_EVAL_TOKEN)`;
    }
  }

  const bodies = buildRunBodies(deps.report, {
    workspace,
    trigger: deps.trigger,
    catalog,
    gitSha: gitSha(deps.cwd),
  });
  for (const body of bodies) {
    let res: Response;
    try {
      res = await f(`${serverUrl}/evals/v1/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      return `no se pudo contactar a ${serverUrl}: ${(e as Error).message}`;
    }
    if (!res.ok) {
      const detail = ((await res.text().catch(() => '')) || '').slice(0, 200);
      return `${serverUrl} rechazó el reporte del destino ${body.target} (${res.status}): ${detail}`;
    }
    deps.log(`Reportado el destino ${body.target} (${body.cases.length} casos) en ${serverUrl}`);
  }
  return undefined;
}
