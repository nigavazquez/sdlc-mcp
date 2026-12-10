import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitTree } from '../gate/git.js';
import { readConfig } from '../gate/config.js';
import { getAccessToken } from '../token.js';
import { DEFAULT_COMMAND_TIMEOUT_S, EVAL_SCHEMA, parseEvalCase } from './case.js';

// `sdlc eval new --from-flow <flow_id> [--story <id>]`: esqueleto de caso desde la nota de
// cambio (repro, repro_files) o los casos fallidos del QA (RFC playbook-metricas-evals-puertas, CLI).

export interface FlowEventLite {
  type: string;
  payload?: Record<string, unknown>;
}

export const SOURCE_EVENT_TYPES = ['change_note.submitted', 'qa.results.submitted'] as const;

export interface EvalNewDeps {
  cwd: string;
  flowId: string;
  storyId?: string;
  out?: string;
  log: (line: string) => void;
  env?: Record<string, string | undefined>;
  /** Eventos del flow con la sesión de la persona; tira si no hay acceso. */
  fetchEvents?: (serverUrl: string, token: string, flowId: string) => Promise<FlowEventLite[]>;
}

export class EvalNewError extends Error {}

/** `get_flow_state` por la debug surface, con el filtro de tipos: los últimos 10 eventos no alcanzan. */
export async function fetchFlowEvents(
  serverUrl: string,
  token: string,
  flowId: string,
): Promise<FlowEventLite[]> {
  const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/mcp/tools/get_flow_state`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ flow_id: flowId, event_types: [...SOURCE_EVENT_TYPES] }),
  });
  const body = (await res.json().catch(() => undefined)) as
    | { ok?: boolean; error?: string; data?: { recent_events?: FlowEventLite[] } }
    | undefined;
  if (!res.ok || !body?.ok) {
    throw new EvalNewError(
      `no se pudo leer el flow ${flowId} (${res.status}): ${body?.error ?? 'sin detalle'}. ` +
        'Revisá el id y que tu usuario tenga acceso al workspace del flow',
    );
  }
  return body.data?.recent_events ?? [];
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const q = (s: string): string => JSON.stringify(s);

function slugOf(flowId: string): string {
  const last = flowId.split(':').pop() ?? flowId;
  const slug = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'flow';
}

const storyKey = (id: string): string => id.split('::').pop() ?? id;

interface FailedCase {
  case_id: string;
  notes?: string;
}

export interface Skeleton {
  yaml: string;
  id: string;
}

/** Arma el YAML; tira `EvalNewError` si el flow no tiene de dónde sacar un check. */
export function buildSkeleton(
  flowId: string,
  events: FlowEventLite[],
  storyId?: string,
): Skeleton {
  const note = [...events].reverse().find((e) => e.type === 'change_note.submitted');
  const repro = note?.payload?.repro as { kind?: string; value?: string } | null | undefined;
  const reproCmd = repro?.kind === 'repro' && repro.value ? repro.value : undefined;
  const reproFiles = Array.isArray(note?.payload?.repro_files)
    ? (note!.payload!.repro_files as unknown[]).filter((f): f is string => typeof f === 'string')
    : [];

  let failed: FailedCase[] = [];
  if (storyId) {
    const want = storyKey(storyId);
    const qa = [...events]
      .reverse()
      .find(
        (e) =>
          e.type === 'qa.results.submitted' &&
          typeof e.payload?.story_id === 'string' &&
          (e.payload.story_id === storyId || storyKey(e.payload.story_id) === want),
      );
    const results = Array.isArray(qa?.payload?.results)
      ? (qa!.payload!.results as Array<Record<string, unknown>>)
      : [];
    failed = results
      .filter((r) => r.status === 'failed' && typeof r.case_id === 'string')
      .map((r) => ({
        case_id: r.case_id as string,
        ...(typeof r.notes === 'string' && r.notes ? { notes: r.notes } : {}),
      }));
  }

  if (!reproCmd && failed.length === 0) {
    const missing = storyId
      ? `el flow ${flowId} no tiene una nota de cambio con \`repro\` ni un QA fallido de la historia ${storyId}`
      : `el flow ${flowId} no tiene una nota de cambio con \`repro\` (con \`no_repro\` no hay comando). ` +
        'Para partir de un QA fallido, sumá `--story <id>`';
    throw new EvalNewError(`no hay de dónde sacar un check: ${missing}`);
  }

  const id = `${slugOf(flowId)}${storyId ? `-${slugOf(storyKey(storyId))}` : ''}`;
  const lines: string[] = [
    `# Esqueleto generado por \`sdlc eval new --from-flow ${flowId}${storyId ? ` --story ${storyId}` : ''}\`.`,
    '# Completá `covers`, el prompt y los checks; después corré `sdlc eval`.',
    `schema: ${EVAL_SCHEMA}`,
    `id: ${id}`,
    'version: 1',
    'role: developer',
    'phase: implementation',
    '# Globs de lo que este caso protege (por ejemplo packages/catalog/**).',
    'covers: []',
    `prompt: ${q('COMPLETAR: la instrucción que se le da al agente')}`,
    'checks:',
  ];
  if (reproCmd) {
    lines.push('  # Repro de la nota de cambio.');
    lines.push(
      `  - command: { run: ${q(reproCmd)}, exit: 0, timeout_s: ${DEFAULT_COMMAND_TIMEOUT_S} }`,
    );
  }
  for (const f of reproFiles) {
    // Sólo paths relativos que el loader acepta.
    if (f.startsWith('/') || /^[A-Za-z]:/.test(f) || f.split(/[\\/]/).includes('..')) continue;
    lines.push(`  - file_exists: ${q(f)}`);
  }
  for (const c of failed) {
    lines.push(`  # QA fallido, caso ${oneLine(c.case_id)}: ${oneLine(c.notes ?? 'sin descripción')}`);
    lines.push(`  - command: { run: ${q('false # COMPLETAR')}, exit: 0, timeout_s: ${DEFAULT_COMMAND_TIMEOUT_S} }`);
  }
  return { yaml: `${lines.join('\n')}\n`, id };
}

/** Devuelve el path escrito. No escribe nada si algo falla. */
export async function runEvalNew(deps: EvalNewDeps): Promise<string> {
  const tree = gitTree(deps.cwd);
  if (!tree) throw new EvalNewError('no es un repo git');
  const config = readConfig(tree.mainRoot);
  const token = await getAccessToken(config.server_url, { env: deps.env ?? process.env });
  const events = await (deps.fetchEvents ?? fetchFlowEvents)(config.server_url, token, deps.flowId);

  const { yaml, id } = buildSkeleton(deps.flowId, events, deps.storyId);
  // Lo que se escribe tiene que cargar con el mismo loader que usa `sdlc eval`.
  parseEvalCase(yaml, `${id}.yaml`);

  const file = deps.out ?? join(tree.top, 'evals', `${id}.yaml`);
  if (existsSync(file)) throw new EvalNewError(`${file} ya existe: no se pisa`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, yaml);
  deps.log(`Esqueleto escrito en ${file}`);
  deps.log('Completá `covers`, el prompt y los checks marcados con COMPLETAR.');
  return file;
}
