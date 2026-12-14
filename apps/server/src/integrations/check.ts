import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import { ConfigBackedDocStoreProvider, type DocStoreProvider, isNoOpDocStoreAdapter } from '../adapters/doc-store-provider.js';
import { ConfigBackedTaskSystemProvider, type TaskSystemProvider } from '../adapters/task-system-provider.js';
import { InMemoryTaskSystemAdapter } from '../adapters/in-memory-task-system.js';
import { NotionTaskSystemAdapter } from '../adapters/notion-task-system.js';
import { isTicketSourceKind } from '../adapters/ticket-source.js';
import { adoRepoIdentity, githubRepoIdentity } from '../repos/identity.js';
import type { IntegrationConfigStore } from './types.js';

/**
 * `sdlc server integrations check WORKSPACE` (RFC jira-y-flujo-configurable): resuelve los
 * adapters del workspace con el mismo código que usa el server y prueba cada uno, uno por uno:
 * Jira lee el proyecto, cada repo de `component_map` existe y el token del PR provider lo ve,
 * y cada destino de documentos publica y borra un archivo de prueba.
 *
 * Nunca imprime credenciales: los mensajes salen de los adapters (que no las incluyen) o de
 * este módulo, que sólo nombra el `secret_ref`.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface CheckLine {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface CheckDeps {
  configStore: IntegrationConfigStore;
  resolveSecret: (ref: string) => Promise<string>;
  /** Para los tests; por defecto, los providers del server. */
  taskSystemProvider?: TaskSystemProvider;
  docStoreProvider?: DocStoreProvider;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        t = setTimeout(() => rej(new Error(`${what}: no respondió en ${ms / 1000} s`)), ms);
      }),
    ]);
  } finally {
    if (t) clearTimeout(t);
  }
}

export async function checkWorkspace(tenantId: string, workspace: string, deps: CheckDeps): Promise<CheckLine[]> {
  const out: CheckLine[] = [];
  const ms = deps.timeoutMs ?? 20_000;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const ctx: TenantCtx = { tenantId, userId: 'integrations-check', roles: [], resolveSecret: deps.resolveSecret };
  const flow = { flow_id: 'integrations-check', project: workspace } as unknown as Flow;
  const label = `workspace ${workspace}`;

  // -- task system ---------------------------------------------------------
  const taskCfg = await deps.configStore.getTaskSystemConfig(tenantId, workspace);
  const tasks =
    deps.taskSystemProvider ??
    new ConfigBackedTaskSystemProvider({ configStore: deps.configStore, inMemory: new InMemoryTaskSystemAdapter() });
  if (taskCfg.kind === 'in-memory') {
    out.push({ name: `${label}: task_system`, status: 'ok', detail: 'in-memory (sin sistema externo que probar)' });
  } else {
    try {
      const adapter = await tasks.resolve(ctx, flow);
      if (taskCfg.kind === 'jira') {
        const key = String((taskCfg.settings as { project_key?: unknown }).project_key ?? '');
        const items = await withTimeout(adapter.search({ project_key: key, limit: 1 }, ctx), ms, 'Jira');
        out.push({
          name: `${label}: jira proyecto`,
          status: 'ok',
          detail: `lee el proyecto ${key} (${items.length === 0 ? 'sin tickets todavía' : `ve ${items[0]!.external_id}`})`,
        });
      } else if (taskCfg.kind === 'notion' && adapter instanceof NotionTaskSystemAdapter) {
        out.push(...(await checkNotion(label, adapter, ms)));
      } else {
        out.push({ name: `${label}: task_system`, status: 'ok', detail: `${taskCfg.kind} resuelve` });
      }
    } catch (e) {
      const name = taskCfg.kind === 'jira' ? 'jira proyecto' : taskCfg.kind === 'notion' ? 'notion base' : 'task_system';
      out.push({ name: `${label}: ${name}`, status: 'fail', detail: msg(e) });
    }
  }

  // -- component_map vs PR provider -----------------------------------------
  const map = (taskCfg.settings as { component_map?: Record<string, { repo: string }> }).component_map;
  if (isTicketSourceKind(taskCfg.kind) && map && Object.keys(map).length > 0) {
    const pr = await deps.configStore.getPrProviderConfig(tenantId, workspace);
    let token: string | undefined;
    let tokenError: string | undefined;
    if (pr?.secret_ref) {
      try {
        token = await deps.resolveSecret(pr.secret_ref);
      } catch (e) {
        tokenError = msg(e);
      }
    }
    for (const [component, target] of Object.entries(map)) {
      const name = `${label}: component_map ${component}`;
      if (!pr) {
        out.push({ name, status: 'warn', detail: `no hay pr_provider configurado: no puedo verificar el repo ${target.repo}.` });
      } else if (token === undefined) {
        out.push({ name, status: 'fail', detail: `pr_provider.secret_ref ${pr.secret_ref ?? '(falta)'}: ${tokenError ?? 'falta secret_ref'}.` });
      } else {
        out.push(await checkRepo(name, pr.kind, target.repo, token, doFetch, ms));
      }
    }
  }

  // -- doc stores -----------------------------------------------------------
  const docs =
    deps.docStoreProvider ?? new ConfigBackedDocStoreProvider({ configStore: deps.configStore });
  const configured = await deps.configStore.getDocStoreConfigs(tenantId, workspace);
  if (configured.length === 0) {
    out.push({ name: `${label}: doc_store`, status: 'ok', detail: 'sin doc_store configurado (no publica documentos)' });
  } else {
    try {
      const resolved = await docs.resolve(ctx, flow);
      const all = [resolved.primary, ...resolved.secondaries];
      for (const [i, adapter] of all.entries()) {
        const name = `${label}: doc_store ${adapter.kind}${i === 0 ? ' (principal)' : ''}`;
        if (isNoOpDocStoreAdapter(adapter)) continue;
        if (!adapter.remove) {
          out.push({ name, status: 'warn', detail: 'el adapter no sabe borrar: no se probó la publicación.' });
          continue;
        }
        const stamp = now().toISOString().replace(/[:.]/g, '-');
        try {
          const ref = await withTimeout(
            adapter.publish(
              {
                title: 'sdlc-mcp: archivo de prueba',
                markdown: `# Archivo de prueba\n\nLo publicó \`sdlc server integrations check\` el ${stamp} y se borra solo.\n`,
                doc_kind: 'change-note',
                folder_path: ['_sdlc-check'],
                flow_folder: `check-${stamp}`,
              },
              ctx,
            ),
            ms,
            `${adapter.kind} publicar`,
          );
          try {
            await withTimeout(adapter.remove(ref, ctx), ms, `${adapter.kind} borrar`);
            out.push({ name, status: 'ok', detail: 'publicó y borró un archivo de prueba' });
          } catch (e) {
            out.push({
              name,
              status: 'fail',
              detail: `publicó pero no pudo borrar el archivo de prueba (${ref.url || ref.id}): ${msg(e)}. Borralo a mano.`,
            });
          }
        } catch (e) {
          out.push({ name, status: 'fail', detail: `no pudo publicar: ${msg(e)}` });
        }
      }
    } catch (e) {
      out.push({ name: `${label}: doc_store`, status: 'fail', detail: msg(e) });
    }
  }
  return out;
}

async function checkRepo(
  name: string,
  prKind: string,
  repo: string,
  token: string,
  doFetch: typeof fetch,
  ms: number,
): Promise<CheckLine> {
  try {
    let url: string;
    let headers: Record<string, string>;
    if (prKind === 'github') {
      const id = githubRepoIdentity(repo);
      if (!id) return { name, status: 'fail', detail: `repo "${repo}": no es un repo de GitHub interpretable (owner/repo).` };
      url = `https://api.github.com/repos/${id}`;
      headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    } else if (prKind === 'azure-devops-repos') {
      const id = adoRepoIdentity(repo);
      if (!id) return { name, status: 'fail', detail: `repo "${repo}": no es una URL de Azure DevOps (dev.azure.com/org/proyecto/_git/repo).` };
      const [org, project, name2] = id.split('/') as [string, string, string];
      url = `https://dev.azure.com/${org}/${project}/_apis/git/repositories/${name2}?api-version=7.1`;
      headers = { Authorization: `Basic ${Buffer.from(`:${token}`).toString('base64')}`, Accept: 'application/json' };
    } else {
      return { name, status: 'warn', detail: `pr_provider ${prKind}: no sé verificar repos de ese proveedor.` };
    }
    const res = await withTimeout(doFetch(url, { headers, redirect: 'manual' }), ms, `repo ${repo}`);
    if (res.ok) return { name, status: 'ok', detail: `el repo ${repo} existe y el token del PR provider lo ve` };
    if (res.status === 404) return { name, status: 'fail', detail: `el repo ${repo} no existe o el token del PR provider no lo ve (404).` };
    if (res.status === 401 || res.status === 403) return { name, status: 'fail', detail: `el PR provider rechazó el token (${res.status}) al leer ${repo}.` };
    return { name, status: 'fail', detail: `el PR provider respondió ${res.status} al leer ${repo}.` };
  } catch (e) {
    return { name, status: 'fail', detail: msg(e) };
  }
}

/**
 * Notion: la base se lee con el token de la integración (404 = no está compartida con ella o el
 * data_source_id está mal) y cada propiedad que falta o tiene otro tipo, y cada opción de
 * `state_map` que la base no tiene, sale como una línea con el nombre de la propiedad.
 */
async function checkNotion(label: string, adapter: NotionTaskSystemAdapter, ms: number): Promise<CheckLine[]> {
  const base = `${label}: notion base`;
  let report: Awaited<ReturnType<NotionTaskSystemAdapter['inspect']>>;
  try {
    report = await withTimeout(adapter.inspect(), ms, 'Notion');
  } catch (e) {
    const status = (e as { status?: unknown }).status;
    if (status === 404) {
      return [
        {
          name: base,
          status: 'fail',
          detail:
            'la base no está compartida con la integración de Notion, o data_source_id no existe (404). ' +
            'Compartila desde la conexión de Notion (Content access > Edit access); el id es el de la fuente de datos (Copy data source ID), no el de la URL.',
        },
      ];
    }
    if (status === 401) {
      return [{ name: base, status: 'fail', detail: 'Notion rechazó el token (401): revisá el secret_ref y que la integración esté activa.' }];
    }
    if (status === 403) {
      return [
        {
          name: base,
          status: 'fail',
          detail:
            'la integración no tiene las capabilities para leer la base (403): activá "Read content", "Update content" e "Insert content" en la integración de Notion.',
        },
      ];
    }
    return [{ name: base, status: 'fail', detail: msg(e) }];
  }
  const out: CheckLine[] = [{ name: base, status: 'ok', detail: 'el token ve la base (compartida)' }];
  for (const p of report.problems) {
    out.push({
      name: `${label}: notion propiedad "${p.property}"`,
      status: 'fail',
      detail:
        p.found === undefined
          ? `falta en la base (tiene que ser ${p.expected}).`
          : `es ${p.found} en la base y tiene que ser ${p.expected}.`,
    });
  }
  for (const m of report.missingStates) {
    out.push({
      name: `${label}: notion estado "${m.option}"`,
      status: 'fail',
      detail: `state_map.${m.state} apunta a una opción que la propiedad de estado no tiene: agregala en la base o corregí state_map.`,
    });
  }
  if (report.comments === 'forbidden') {
    out.push({
      name: `${label}: notion comentarios`,
      status: 'fail',
      detail:
        'la integración no puede leer ni crear comentarios (403 restricted_resource): activá las capabilities "Read comments" e "Insert comments" en la integración de Notion, o sacá "comment" de capabilities.',
    });
  }
  if (report.problems.length === 0 && report.missingStates.length === 0) {
    out.push({ name: `${label}: notion propiedades`, status: 'ok', detail: 'todas existen con su tipo y las opciones de state_map están' });
  }
  return out;
}
