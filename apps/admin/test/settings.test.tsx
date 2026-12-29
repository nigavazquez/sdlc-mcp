import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  buildProcessPatch,
  buildReviewPatch,
  buildToolPatch,
  diffConfig,
  diffSection,
  mergeReviewFromServer,
  untouchedKeys,
} from '../src/settings/patch';
import {
  buildTool,
  descriptorFor,
  DOC_PROVIDERS,
  PR_PROVIDERS,
  switchTool,
  TASK_PROVIDERS,
  toolFormFrom,
} from '../src/settings/providers';
import { byRepoFrom, normalizeIssues, processFormFrom, repoIssues, repoRowErrors, repoRowsFrom } from '../src/process';
import { api, ApiError, DEFAULT_LABELS } from '../src/api';
import { AdvancedSection, parseConfigJson } from '../src/pages/settings/AdvancedSection';
import { DiffView, readFreshConfig, ToolFields } from '../src/pages/settings/shared';
import { buildDocItems, docItemsFrom, DocsSection, ToolSection } from '../src/pages/settings/ToolSection';
import { buildReview, GateSection, ReviewSection, reviewFormFrom } from '../src/pages/settings/ReviewGateSection';
import { CreationByRepoFields, ProcessSection, saveProcess } from '../src/pages/settings/ProcessSection';
import { isSectionId, SettingsTabs, SETTINGS_SECTIONS } from '../src/pages/Settings';

const noop = () => {};
const html = (n: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{n}</MemoryRouter>);

describe('descriptores (criterio 1)', () => {
  it('cubre las herramientas del RFC con etiqueta y ayuda por campo', () => {
    expect(TASK_PROVIDERS.map((d) => d.kind)).toEqual(['jira', 'azure-devops', 'github', 'linear']);
    expect(DOC_PROVIDERS.map((d) => d.kind)).toEqual(['google-drive', 'github-repo', 'repo']);
    expect(PR_PROVIDERS.map((d) => d.kind)).toEqual(['github', 'azure-devops-repos']);
    for (const d of [...TASK_PROVIDERS, ...DOC_PROVIDERS, ...PR_PROVIDERS]) {
      for (const f of d.fields) {
        expect(f.label, `${d.kind}.${f.key}`).toBeTruthy();
        expect(f.help, `${d.kind}.${f.key}`).toBeTruthy();
      }
    }
  });

  it('los campos son los que leen los adapters del server', () => {
    const keys = (kind: string, s: 'task_system' | 'doc_store') => descriptorFor(s, kind)!.fields.map((f) => f.key);
    expect(keys('jira', 'task_system')).toEqual(expect.arrayContaining(['site', 'project_key', 'component_field', 'capabilities', 'qa_comment', 'component_map']));
    expect(keys('azure-devops', 'task_system')).toEqual(expect.arrayContaining(['org', 'project', 'epicType', 'storyType', 'subtaskType', 'areaPath', 'iterationPath', 'stateMap']));
    expect(keys('github', 'task_system')).toEqual(expect.arrayContaining(['owner', 'repo', 'apiBaseUrl', 'typeLabelPrefix', 'statusLabelPrefix', 'estimateLabelPrefix', 'stateMap']));
    expect(keys('linear', 'task_system')).toEqual(['teamId', 'projectId', 'apiUrl', 'stateMap']);
    expect(keys('google-drive', 'doc_store')).toEqual(['sharedDriveId', 'rootFolderId']);
    expect(keys('github-repo', 'doc_store')).toEqual(['owner', 'repo', 'branch', 'basePath', 'apiBaseUrl']);
    expect(descriptorFor('doc_store', 'repo')!.secret).toBe(false);
  });

  it('un kind sin descriptor cae en un editor JSON sólo de esa herramienta', () => {
    const form = toolFormFrom('task_system', { kind: 'notion', secret_ref: 'env://N', settings: { database: 'x' } });
    expect(form.other).toBe(true);
    const out = html(<ToolFields section="task_system" form={form} saved={null} errors={{}} idPrefix="t" onChange={noop} />);
    expect(out).toContain('Settings (JSON)');
    expect(out).toContain('&quot;database&quot;: &quot;x&quot;');
    const b = buildTool('task_system', form, null);
    expect(b).toEqual({ ok: true, value: { kind: 'notion', secret_ref: 'env://N', settings: { database: 'x' } } });
  });

  it('el formulario de Jira muestra etiqueta y ayuda de cada campo', () => {
    const form = toolFormFrom('task_system', { kind: 'jira', secret_ref: 'aws-sm://j', settings: { site: 'a.atlassian.net', project_key: 'KAN' } });
    const out = html(<ToolFields section="task_system" form={form} saved={null} errors={{}} idPrefix="t" onChange={noop} />);
    expect(out).toContain('Sitio de Jira');
    expect(out).toContain('a.atlassian.net');
    expect(out).toContain('Clave del proyecto');
  });
});

describe('referencia a secreto (criterio 2)', () => {
  const form = (secret: string) => ({ ...toolFormFrom('pr_provider', { kind: 'github', settings: {} }), secret_ref: secret });

  it('acepta referencias y rechaza un valor pegado a mano', () => {
    expect(buildTool('pr_provider', form('aws-sm://gh-token'), null).ok).toBe(true);
    expect(buildTool('pr_provider', form('env://GH_TOKEN'), null).ok).toBe(true);
    const bad = buildTool('pr_provider', form('ghp_abcdefghijklmnop'), null);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.secret_ref).toMatch(/referencia/);
  });

  it('pide la referencia con ejemplo y no tiene campo de valor', () => {
    const out = html(<ToolFields section="pr_provider" form={form('')} saved={null} errors={{}} idPrefix="p" onChange={noop} />);
    expect(out).toContain('aws-sm://gh-token');
    expect(out).toContain('env://VAR');
    expect(out).not.toMatch(/type="password"/);
  });

  it('muestra la referencia guardada, nunca otro valor', () => {
    const saved = { kind: 'github', secret_ref: 'aws-sm://gh-token', settings: {} };
    const out = html(
      <ToolSection section="pr_provider" workspaceId="w" config={{ pr_provider: saved }} onSaved={noop} />,
    );
    expect(out).toContain('aws-sm://gh-token');
  });

  it('la herramienta sin secreto (repo) no pide referencia', () => {
    const f = toolFormFrom('doc_store', { kind: 'repo', settings: {} });
    const out = html(<ToolFields section="doc_store" form={f} saved={null} errors={{}} idPrefix="d" onChange={noop} />);
    expect(out).not.toContain('Referencia');
    expect(buildTool('doc_store', f, null)).toEqual({ ok: true, value: { kind: 'repo', settings: {} } });
  });
});

describe('buildTool', () => {
  it('conserva las claves de settings que el formulario no maneja', () => {
    const saved = { kind: 'jira', secret_ref: 'aws-sm://j', settings: { site: 'a.atlassian.net', project_key: 'KAN', children: { subtasks: false } } };
    const form = { ...toolFormFrom('task_system', saved), values: { ...toolFormFrom('task_system', saved).values, project_key: 'ABC' } };
    const b = buildTool('task_system', form, saved);
    expect(b.ok && b.value.settings).toEqual({ site: 'a.atlassian.net', project_key: 'ABC', children: { subtasks: false } });
  });

  it('marca los obligatorios y el JSON inválido', () => {
    const f = switchTool('task_system', null, 'azure-devops');
    const b = buildTool('task_system', { ...f, secret_ref: 'aws-sm://x', values: { ...f.values, stateMap: '[1]' } }, null);
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(Object.keys(b.errors)).toEqual(expect.arrayContaining(['org', 'project', 'stateMap']));
    }
  });

  it('Drive pide exactamente una de unidad compartida o carpeta', () => {
    const f = { ...switchTool('doc_store', null, 'google-drive'), secret_ref: 'aws-sm://g' };
    expect(buildTool('doc_store', f, null).ok).toBe(false);
    const ok = buildTool('doc_store', { ...f, values: { sharedDriveId: '', rootFolderId: 'root' } }, null);
    expect(ok).toEqual({ ok: true, value: { kind: 'google-drive', secret_ref: 'aws-sm://g', settings: { rootFolderId: 'root' } } });
  });
});

describe('body del PATCH por sección (criterio 3)', () => {
  it('tareas, documentos y PRs mandan sólo su clave; null la borra', () => {
    const ref = { kind: 'github', secret_ref: 'aws-sm://t', settings: {} };
    expect(buildToolPatch('task_system', ref)).toEqual({ task_system: ref });
    expect(Object.keys(buildToolPatch('pr_provider', ref))).toEqual(['pr_provider']);
    expect(buildToolPatch('doc_store', null)).toEqual({ doc_store: null });
  });

  it('proceso manda sólo sus subclaves, sin review ni gate', () => {
    const form = { ...processFormFrom(undefined), review: { enabled: true }, gate: { lock_repro_tests: true } };
    const body = buildProcessPatch(form);
    expect(Object.keys(body)).toEqual(['process']);
    expect(Object.keys(body.process).sort()).toEqual(['creation', 'default_origin', 'docs', 'flow_origins', 'functional_qa']);
  });

  it('review manda sólo process.review y conserva by_repo', () => {
    const saved = { enabled: false, by_repo: { 'acme/app': 'deep' as const } };
    const review = buildReview({ enabled: true, level: 'quick', inline: false }, saved);
    expect(buildReviewPatch(review)).toEqual({
      process: { review: { enabled: true, level: 'quick', inline: false, by_repo: { 'acme/app': 'deep' } } },
    });
  });

  it('documentos: el principal va primero y uno solo es objeto', () => {
    const a = { kind: 'google-drive', secret_ref: 'aws-sm://g', settings: { rootFolderId: 'root' } };
    const b = { kind: 'github-repo', secret_ref: 'aws-sm://h', settings: { owner: 'o', repo: 'r' } };
    const items = docItemsFrom([a, b]);
    expect(buildDocItems({ ...items, primary: 1 }, [a, b])).toEqual({ ok: true, value: [b, a] });
    expect(buildDocItems({ ...items, forms: [items.forms[0]!], primary: 0 }, [a, b])).toEqual({ ok: true, value: a });
    expect(buildDocItems({ forms: [], primary: 0 }, [a])).toEqual({ ok: true, value: null });
  });
});

describe('vista de cambios (criterio 3)', () => {
  const config = {
    task_system: { kind: 'github', secret_ref: 'aws-sm://t', settings: { owner: 'o', repo: 'r' } },
    pr_provider: { kind: 'github', secret_ref: 'aws-sm://p', settings: {} },
  };

  it('lista lo que cambia y marca lo que no como queda igual', () => {
    const after = { kind: 'jira', secret_ref: 'aws-sm://t', settings: { site: 'a.atlassian.net', project_key: 'KAN' } };
    const d = diffSection('task_system', config, after);
    expect(d.changes.map((c) => [c.path, c.kind])).toEqual(
      expect.arrayContaining([
        ['task_system.kind', 'changed'],
        ['task_system.settings.site', 'added'],
        ['task_system.settings.owner', 'removed'],
      ]),
    );
    expect(d.same).toEqual(['task_system.secret_ref']);
    expect(untouchedKeys('task_system')).toEqual(['doc_store', 'pr_provider', 'process']);
  });

  it('sin cambios, todo queda igual', () => {
    const d = diffSection('task_system', config, config.task_system);
    expect(d.changes).toEqual([]);
    const out = html(<DiffView diff={d} untouched={untouchedKeys('task_system')} />);
    expect(out).toContain('No hay cambios para guardar');
    expect(out).toContain('Queda igual: doc_store, pr_provider, process, task_system.kind');
  });

  it('el formulario muestra los cambios antes de guardar', () => {
    const out = html(<ToolSection section="task_system" workspaceId="w" config={config} onSaved={noop} />);
    expect(out).toContain('Cambios antes de guardar');
    expect(out).toContain('Queda igual');
  });

  it('diff del JSON completo para Avanzado', () => {
    const d = diffConfig(config, { ...config, process: { functional_qa: 'optional' } });
    expect(d.changes.map((c) => c.path)).toEqual(['process.functional_qa']);
  });
});

describe('Proceso (criterio 4)', () => {
  it('conserva los campos y usa los textos de copy.ts', () => {
    const out = html(<ProcessSection workspaceId="w" config={{}} onSaved={noop} labels={DEFAULT_LABELS} />);
    expect(out).toContain('Desde dónde arranca');
    expect(out).toContain('Las crea sdlc-mcp');
    expect(out).toContain('QA funcional');
    expect(out).toContain('Destinos de documentos');
  });
});

describe('Review (criterio 5)', () => {
  it('permite activar, elegir nivel y comentarios en línea; by_repo es de sólo lectura', () => {
    const config = { process: { review: { enabled: true, level: 'deep', by_repo: { 'acme/app': 'quick' } } } };
    const out = html(<ReviewSection workspaceId="w" config={config} onSaved={noop} />);
    expect(out).toContain('Activar el review automático');
    expect(out).toContain('Rápido');
    expect(out).toContain('Estándar');
    expect(out).toContain('Profundo');
    expect(out).toContain('Comentarios en línea');
    expect(out).toContain('acme/app');
    expect(out).toContain('Sólo lectura');
    expect(out).not.toContain('name="by_repo"');
  });

  it('los defaults son los del server', () => {
    expect(reviewFormFrom(undefined)).toEqual({ enabled: false, level: 'standard', inline: true });
  });
});

describe('Gate (criterio 6)', () => {
  it('muestra rutas protegidas y release en sólo lectura con el texto de CLI', () => {
    const gate = {
      by_repo: {
        'acme/app': {
          protected_paths: [{ path: 'infra/**', reason: 'lo toca el equipo de plataforma', exception: 'docs' }],
          release: { tag_patterns: ['v*'], approver_roles: ['release-manager'] },
        },
      },
    };
    const out = html(<GateSection config={{ process: { gate } }} />);
    expect(out).toContain('acme/app');
    expect(out).toContain('infra/**');
    expect(out).toContain('lo toca el equipo de plataforma');
    expect(out).toContain('v*');
    expect(out).toContain('release-manager');
    expect(out).toContain('por CLI');
    expect(out).not.toMatch(/<input|<textarea|<button/);
  });
});

describe('Avanzado (criterio 7)', () => {
  it('muestra el JSON completo con la advertencia y confirmación antes del PUT', () => {
    const config = { task_system: { kind: 'github', secret_ref: 'aws-sm://t', settings: {} } };
    const out = html(<AdvancedSection workspaceId="w" config={config} hasRow onChanged={noop} />);
    expect(out).toContain('reemplaza toda la configuración');
    expect(out).toContain('aws-sm://t');
    expect(out).toContain('Cambios antes de guardar');
    expect(out).toContain('<dialog');
    expect(out).toContain('¿Reemplazar toda la configuración?');
  });

  it('valida el JSON', () => {
    expect(parseConfigJson('{').ok).toBe(false);
    expect(parseConfigJson('[]').ok).toBe(false);
    expect(parseConfigJson('{"a":1}').ok).toBe(true);
  });
});

describe('secciones y rutas', () => {
  it('las secciones son las del RFC y las desconocidas se descartan', () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toEqual(['tasks', 'docs', 'prs', 'process', 'review', 'gate', 'advanced']);
    expect(isSectionId('gate')).toBe(true);
    expect(isSectionId('otra')).toBe(false);
    const out = html(<SettingsTabs workspaceId="w" current="review" />);
    expect(out).toContain('/workspaces/w/settings/review');
    expect(out).toContain('aria-current="page"');
  });

  it('Documentos sin destinos avisa en lugar de mostrar un formulario vacío', () => {
    const out = html(<DocsSection workspaceId="w" config={{}} onSaved={noop} />);
    expect(out).toContain('Sin destino de documentos');
    expect(out).toContain('Agregar destino');
  });
});

describe('relectura antes de guardar (#531)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('Review parte del review vigente del server y conserva su by_repo, no el de la carga', () => {
    const loaded = { enabled: false, level: 'standard' as const, inline: true, by_repo: { 'acme/app': 'quick' as const } };
    const server = { enabled: false, level: 'standard' as const, inline: true, by_repo: { 'acme/app': 'deep' as const, 'acme/api': 'quick' as const } };
    const body = buildReviewPatch(mergeReviewFromServer(server, { enabled: true, level: 'deep', inline: false }));
    expect(body.process.review).toEqual({ enabled: true, level: 'deep', inline: false, by_repo: server.by_repo });
    expect(body.process.review.by_repo).not.toEqual(loaded.by_repo);
  });

  it('sin review en el server, manda sólo los campos editados', () => {
    expect(mergeReviewFromServer(undefined, { enabled: true, level: 'quick', inline: true })).toEqual({
      enabled: true,
      level: 'quick',
      inline: true,
    });
  });

  it('readFreshConfig devuelve la config vigente', async () => {
    vi.spyOn(api, 'integration').mockResolvedValue({ integration: { config: { process: { review: { enabled: true } } } } } as never);
    expect(await readFreshConfig('w')).toEqual({ ok: true, config: { process: { review: { enabled: true } } }, hasRow: true });
    vi.spyOn(api, 'integration').mockResolvedValue({ integration: null });
    expect(await readFreshConfig('w')).toEqual({ ok: true, config: {}, hasRow: false });
  });

  it('si la relectura falla no hay config y el mensaje dice qué hacer', async () => {
    vi.spyOn(api, 'integration').mockRejectedValue(new ApiError('boom', 500));
    const r = await readFreshConfig('w');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/no se guardó/i);
      expect(r.message).toMatch(/probá de nuevo/);
    }
  });
});

describe('Proceso: historias sin tareas en el tablero', () => {
  afterEach(() => vi.restoreAllMocks());

  const labels = {
    flow: { singular: 'flow', plural: 'flows' },
    story: { singular: 'historia', plural: 'historias' },
    workspace: { singular: 'workspace', plural: 'workspaces' },
  } as never;
  const stored = (creation: Record<string, unknown>) => ({ process: { creation } });
  const form = (creation: Record<string, unknown>) => processFormFrom(stored(creation).process as never);
  const section = (creation: Record<string, unknown>) =>
    html(<ProcessSection workspaceId="w" labels={labels} config={stored(creation)} onSaved={noop} />);

  /** Guarda con `server` como config vigente y devuelve el `creation` que salió en el PATCH. */
  async function patched(server: Record<string, unknown>, loaded: ReturnType<typeof form>, edited: ReturnType<typeof form>) {
    vi.spyOn(api, 'integration').mockResolvedValue({ integration: { config: stored(server) } } as never);
    const patch = vi.spyOn(api, 'patchIntegration').mockResolvedValue({ integration: {}, warnings: [] } as never);
    await saveProcess('w', loaded, edited);
    return (patch.mock.calls[0]![1] as { process: { creation: unknown } }).process.creation;
  }

  it('criterio 1: se puede elegir none como default y el texto lo explica', () => {
    const out = section({ default: 'none' });
    expect(out).toMatch(/<option value="none" selected="">Sin tareas en el tablero<\/option>/);
    expect(out).toContain('Las historias quedan sólo en sdlc-mcp.');
  });

  it('criterio 2: muestra una fila por repo, con agregar y quitar', () => {
    const out = section({ default: 'managed', by_repo: { 'acme/app': { mode: 'none' } } });
    expect(out).toContain('value="acme/app"');
    expect(out).toContain('Quitar');
    expect(out).toContain('Agregar repo');
  });

  it('criterio 2: agregar, cambiar y quitar entradas llega al PATCH', async () => {
    const base = { default: 'managed', allow_override: false, by_repo: { 'a/uno': { mode: 'none' }, 'a/dos': { mode: 'none' } } };
    const by_repo = byRepoFrom([
      { repo: 'a/dos', mode: 'managed' },
      { repo: ' a/tres ', mode: 'none' },
    ]);
    expect(await patched(base, form(base), form({ ...base, by_repo }))).toEqual({
      default: 'managed',
      allow_override: false,
      by_repo: { 'a/dos': { mode: 'managed' }, 'a/tres': { mode: 'none' } },
    });
  });

  it('criterio 2: quitar la última entrada saca by_repo', async () => {
    const base = { default: 'managed', allow_override: false, by_repo: { 'a/uno': { mode: 'none' } } };
    expect(await patched(base, form(base), form({ ...base, by_repo: {} }))).toEqual({ default: 'managed', allow_override: false });
  });

  it('criterio 2: los errores del server salen en su fila', () => {
    const issues = normalizeIssues([{ path: ['process', 'creation', 'by_repo', 'Acme/App', 'mode'], message: 'con Jira no' }]);
    expect(repoIssues(issues, 'acme/app')).toHaveLength(1);
    expect(repoIssues(issues, 'acme/ap')).toHaveLength(0);
    const out = html(
      <CreationByRepoFields rows={[{ repo: 'acme/app', mode: 'managed' }]} errors={{}} issues={issues} onChange={noop} />,
    );
    expect(out).toContain('con Jira no');
  });

  it('criterio 2: filas sin repo o repetidas se marcan antes de guardar', () => {
    expect(
      repoRowErrors([
        { repo: 'a/b', mode: 'none' },
        { repo: ' ', mode: 'none' },
        { repo: 'a/b', mode: 'managed' },
      ]),
    ).toEqual({ 1: 'Falta el repo', 2: 'Este repo ya está en la lista' });
  });

  it('criterio 3: sin tocar los campos se guarda lo mismo, con by_repo, con {} o sin él', async () => {
    for (const creation of [
      { default: 'none', allow_override: false, by_repo: { 'a/b': { mode: 'managed' } } },
      { default: 'managed', allow_override: false, by_repo: {} },
      { default: 'managed', allow_override: false },
    ]) {
      const loaded = form(creation);
      const edited = { ...loaded, creation: { ...loaded.creation, by_repo: byRepoFrom(repoRowsFrom(loaded.creation.by_repo)) } };
      expect(await patched(creation, loaded, edited)).toEqual(creation);
      vi.restoreAllMocks();
    }
  });

  it('criterio 3: no pisa default ni by_repo cambiados por fuera después de cargar la página', async () => {
    const loaded = form({ default: 'managed', by_repo: { 'a/uno': { mode: 'none' }, 'a/dos': { mode: 'none' } } });
    const server = { default: 'none', allow_override: true, by_repo: { 'a/uno': { mode: 'managed' }, 'a/tres': { mode: 'none' } } };
    expect(await patched(server, loaded, { ...loaded, functional_qa: 'optional' })).toEqual(server);
  });

  it('criterio 3: si la relectura falla no se guarda nada', async () => {
    vi.spyOn(api, 'integration').mockRejectedValue(new ApiError('boom', 500));
    const patch = vi.spyOn(api, 'patchIntegration');
    expect((await saveProcess('w', form({}), form({}))).ok).toBe(false);
    expect(patch).not.toHaveBeenCalled();
  });
});
