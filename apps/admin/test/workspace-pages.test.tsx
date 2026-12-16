import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_LABELS, type FlowSummary, type WorkspaceSummary } from '../src/api';
import { MergedSection, MergedWorkspacesTable, NewWorkspaceForm, WorkspacesView, type WorkspacesState } from '../src/pages/Workspaces';
import { SummaryView, countInReview, type SummaryState } from '../src/pages/WorkspaceSummary';
import { FlowsView, type FlowsState } from '../src/pages/WorkspaceFlows';
import { configState, createErrors, flowsToDetail, sortFlows } from '../src/pages/workspaces-view';

const L = DEFAULT_LABELS;
const noop = () => undefined;
const html = (el: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);

const ws = (over: Partial<WorkspaceSummary>): WorkspaceSummary => ({
  workspace_id: 'proj',
  name: 'Proyecto',
  created_at: '2026-01-01',
  members: 3,
  integrations: 1,
  active_flows: 2,
  missing_config: [],
  ...over,
});

const flow = (over: Partial<FlowSummary>): FlowSummary => ({
  flow_id: 'f1',
  project: 'proj',
  title: 'Mi flow',
  initiative_type: 'feature',
  status: 'impl_in_review',
  current_phase: 'implementation',
  updated_at: '2026-12-01T10:00:00Z',
  ...over,
});

describe('lista de workspaces', () => {
  it('estado de configuración legible', () => {
    expect(configState([])).toEqual({ kind: 'complete' });
    expect(configState(['task_system', 'doc_store', 'pr_provider'])).toEqual({ kind: 'none' });
    expect(configState(['doc_store'])).toEqual({ kind: 'partial', text: 'Falta documentos' });
  });

  it('muestra nombre, id en mono, gente, flows activos y configuración', () => {
    const state: WorkspacesState = {
      kind: 'ready',
      workspaces: [
        ws({}),
        ws({
          workspace_id: 'b',
          name: 'Beta',
          missing_config: ['task_system', 'doc_store', 'pr_provider'],
        }),
        ws({ workspace_id: 'c', name: 'Gama', missing_config: ['pr_provider', 'doc_store'] }),
      ],
    };
    const out = html(<WorkspacesView state={state} labels={L} onRetry={noop} onNew={noop} />);
    expect(out).toContain('>Proyecto</a>');
    expect(out).toContain('class="ws-id">proj<');
    expect(out).toContain('Completa');
    expect(out).toContain('Sin herramientas');
    expect(out).toContain('Falta pull requests, documentos');
    expect(out).not.toContain('doc_store');
  });

  it('cargando, error y vacío dicen qué pasó y el próximo paso', () => {
    const view = (state: WorkspacesState) =>
      html(<WorkspacesView state={state} labels={L} onRetry={noop} onNew={noop} />);
    expect(view({ kind: 'loading' })).toContain('Cargando');
    const err = view({ kind: 'error', message: 'Sin sesión' });
    expect(err).toContain('No se pudieron cargar');
    expect(err).toContain('Sin sesión');
    expect(err).toContain('Reintentar');
    const empty = view({ kind: 'ready', workspaces: [] });
    expect(empty).toContain('Todavía no hay workspaces');
    expect(empty).toContain('Nuevo workspace');
  });

  it('el formulario tiene ayuda en cada campo y error junto al campo', () => {
    const out = html(
      <NewWorkspaceForm
        workspaceId="X"
        name=""
        fieldErrors={{ id: 'Usá sólo minúsculas', name: 'Escribí un nombre.' }}
        onId={noop}
        onName={noop}
        onSubmit={noop}
        onCancel={noop}
        singular="workspace"
      />,
    );
    expect(out).toContain('Minúsculas, números');
    expect(out).toContain('Cómo lo ve la gente');
    expect(out).toContain('Usá sólo minúsculas');
    expect(out).toContain('Escribí un nombre.');
    expect(out).toContain('aria-invalid="true"');
  });
});

describe('resumen', () => {
  const data = {
    info: ws({ missing_config: ['doc_store'] }),
    flows: [flow({}), flow({ flow_id: 'f2', status: 'merged', title: 'Viejo' })],
    stories: {
      f1: [
        { story_id: 's1', title: 'a', status: 'in_review', component: null, pr_url: null },
        { story_id: 's2', title: 'b', status: 'in_progress', component: null, pr_url: null },
      ],
    },
  };

  it('avisos con link, cifras y tabla de activos con textos legibles', () => {
    const state: SummaryState = { kind: 'ready', data };
    const out = html(
      <SummaryView state={state} labels={L} base="/workspaces/proj" onRetry={noop} />,
    );
    expect(out).toContain('Falta configurar:');
    expect(out).toContain('href="/workspaces/proj/settings"');
    expect(out).toContain('>1</b><span>Flows activos');
    expect(out).toContain('>1</b><span>Stories en revisión');
    expect(out).toContain('>3</b>');
    expect(out).toContain('Mi flow');
    expect(out).not.toContain('Viejo');
    expect(out).toContain('En desarrollo');
    expect(out).toContain('Faltan 2 historias');
    expect(out).not.toContain('impl_in_review');
    expect(out).not.toContain('>implementation<');
    expect(countInReview(data.stories)).toBe(1);
  });

  it('cargando, error y vacío', () => {
    const view = (state: SummaryState) =>
      html(<SummaryView state={state} labels={L} base="/workspaces/proj" onRetry={noop} />);
    expect(view({ kind: 'loading' })).toContain('Cargando');
    expect(view({ kind: 'error', message: 'Falló' })).toContain('No se pudo cargar el resumen');
    const empty = view({ kind: 'ready', data: { info: ws({}), flows: [], stories: {} } });
    expect(empty).toContain('No hay flows activos');
    expect(empty).toContain('start_flow');
  });
});

describe('pantalla Flows', () => {
  const flows = [
    flow({
      flow_id: 'a',
      title: 'Terminado',
      status: 'merged',
      updated_at: '2026-12-09T00:00:00Z',
    }),
    flow({ flow_id: 'b', title: 'Activo viejo', updated_at: '2026-11-01T00:00:00Z' }),
    flow({ flow_id: 'c', title: 'Cancelado', status: 'aborted', initiative_type: null }),
  ];
  const view = (state: FlowsState, filter: 'active' | 'done' | 'aborted') =>
    html(<FlowsView state={state} labels={L} filter={filter} onFilter={noop} onRetry={noop} />);

  it('activos primero', () => {
    expect(sortFlows(flows).map((f) => f.flow_id)).toEqual(['b', 'a', 'c']);
  });

  it('filtra por estado y no muestra valores crudos', () => {
    const s: FlowsState = { kind: 'ready', flows };
    const act = view(s, 'active');
    expect(act).toContain('Activo viejo');
    expect(act).not.toContain('Terminado<');
    expect(act).toContain('Funcionalidad');
    expect(act).not.toContain('impl_in_review');
    expect(act).not.toContain('>feature<');
    expect(view(s, 'done')).toContain('>Terminado</span>');
    expect(view(s, 'aborted')).toContain('>Cancelado</span>');
    expect(view(s, 'aborted')).not.toContain('Activo viejo');
  });

  it('cargando, error y vacío', () => {
    expect(view({ kind: 'loading' }, 'active')).toContain('Cargando');
    expect(view({ kind: 'error', message: 'Falló' }, 'active')).toContain('Reintentar');
    const empty = view({ kind: 'ready', flows: [] }, 'active');
    expect(empty).toContain('Sin flows en este filtro');
    expect(empty).toContain('start_flow');
  });
});

describe('recorte del detalle y errores de alta', () => {
  it('sólo pide detalle de los impl_in_review, los 20 más recientes', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      flow({ flow_id: `f${i}`, updated_at: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }),
    );
    const all = [
      ...many,
      flow({ flow_id: 'prd', status: 'draft' }),
      flow({ flow_id: 'm', status: 'merged' }),
    ];
    const r = flowsToDetail(all);
    expect(r.ids).toHaveLength(20);
    expect(r.ids[0]).toBe('f24');
    expect(r.ids).not.toContain('f0');
    expect(r.ids).not.toContain('prd');
    expect(r.truncated).toBe(true);
    expect(flowsToDetail(many.slice(0, 3)).truncated).toBe(false);
  });

  it('un flow backlog_ready se consulta y sus historias en revisión se cuentan', () => {
    const fl = [
      flow({ flow_id: 'bk', status: 'backlog_ready' }),
      flow({ flow_id: 'dr', status: 'draft' }),
    ];
    expect(flowsToDetail(fl).ids).toEqual(['bk']);
    const stories = {
      bk: [{ story_id: 's', title: 't', status: 'in_review', component: null, pr_url: null }],
    };
    expect(countInReview(stories)).toBe(1);
    const state: SummaryState = {
      kind: 'ready',
      data: { info: ws({}), flows: fl, stories },
    };
    const out = html(
      <SummaryView state={state} labels={L} base="/workspaces/proj" onRetry={noop} />,
    );
    expect(out).toContain('>1</b><span>Stories en revisión');
    expect(out).toContain('Falta que alguien tome la primera historia');
  });

  it('avisa del recorte junto a la cifra y usa el hint si no hay detalle', () => {
    const state: SummaryState = {
      kind: 'ready',
      data: { info: ws({}), flows: [flow({})], stories: {}, truncated: true },
    };
    const out = html(
      <SummaryView state={state} labels={L} base="/workspaces/proj" onRetry={noop} />,
    );
    expect(out).toContain('en los 20 más recientes');
    expect(out).toContain('Las historias se están desarrollando');
  });

  it('el encabezado usa labels.flow.plural', () => {
    const labels = { ...L, flow: { singular: 'trámite', plural: 'trámites' } };
    const out = html(
      <WorkspacesView
        state={{ kind: 'ready', workspaces: [ws({})] }}
        labels={labels}
        onRetry={noop}
        onNew={noop}
      />,
    );
    expect(out).toContain('<th>Trámites activos</th>');
  });

  it('409 e issues van junto a su campo', () => {
    expect(createErrors({ status: 409, message: 'x' }).id).toContain('Ya existe');
    const e = createErrors({
      status: 400,
      message: 'invalid body',
      issues: [
        { path: ['workspace_id'], message: 'Invalid' },
        { path: ['name'], message: 'Requerido' },
      ],
    });
    expect(e).toEqual({ id: 'Invalid', name: 'Requerido' });
    expect(createErrors({ status: 500, message: 'boom' })).toEqual({ general: 'boom' });
  });
});

describe('workspaces unidos', () => {
  it('"Ver unidos" usa aria-expanded (no aria-pressed) y el texto cambia con el estado', () => {
    const closed = html(<MergedSection show={false} merged={{ kind: 'loading' }} names={{}} onToggle={noop} onRetry={noop} />);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain('Ver unidos');
    expect(closed).not.toContain('aria-pressed');
    const open = html(<MergedSection show merged={{ kind: 'error', message: 'Error de red' }} names={{}} onToggle={noop} onRetry={noop} />);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('Ocultar unidos');
    expect(open).toContain('Error de red');
  });
  it('el botón sólo alterna y el reintento usa loadMerged', () => {
    const page = readFileSync(new URL('../src/pages/Workspaces.tsx', import.meta.url), 'utf8');
    expect(page).toContain('onToggle={toggleMerged}');
    expect(page).toContain('onRetry={loadMerged}');
    expect(page).toMatch(/const next = !showMerged;/);
  });
  it('un workspace unido abierto por URL directa avisa, linkea al destino y no ofrece Gente ni Configuración', () => {
    const state: SummaryState = {
      kind: 'ready',
      data: { info: null, flows: [], stories: {}, mergedInto: 'nuevo' },
    };
    const out = html(<SummaryView state={state} labels={L} base="/workspaces/viejo" onRetry={noop} />);
    expect(out).toContain('Se unió a nuevo');
    expect(out).toContain('href="/workspaces/nuevo"');
    expect(out).not.toContain('/workspaces/viejo/people');
    expect(out).not.toContain('/workspaces/viejo/settings');
  });
  it('un workspace vivo sigue mostrando Gente y no el aviso', () => {
    const state: SummaryState = { kind: 'ready', data: { info: ws({}), flows: [], stories: {} } };
    const out = html(<SummaryView state={state} labels={L} base="/workspaces/proj" onRetry={noop} />);
    expect(out).toContain('/workspaces/proj/people');
    expect(out).not.toContain('Se unió a');
  });
  it('la tabla muestra el destino (con link) y la fecha de la unión', () => {
    const out = html(
      <MergedWorkspacesTable
        workspaces={[
          { workspace_id: 'viejo', name: 'Viejo', created_at: '2026-01-01', merged_into: 'nuevo', merged_at: '2026-12-16T12:00:00Z' },
        ]}
        names={{ nuevo: 'Nuevo' }}
      />,
    );
    expect(out).toContain('Viejo');
    expect(out).toContain('href="/workspaces/nuevo"');
    expect(out).toContain('>Nuevo<');
    expect(out).toContain(new Date('2026-12-16T12:00:00Z').toLocaleDateString());
  });
  it('sin unidos avisa que no hay ninguno', () => {
    expect(html(<MergedWorkspacesTable workspaces={[]} names={{}} />)).toContain('Todavía no se unió ninguno');
  });
  it('la lista de flows del destino marca los archivados con su origen', () => {
    const state: FlowsState = {
      kind: 'ready',
      flows: [flow({ flow_id: 'a', title: 'Nuevo flow' }), flow({ flow_id: 'b', title: 'Viejo flow', merged_from: 'viejo' })],
    };
    const out = html(<FlowsView state={state} labels={L} filter="active" onFilter={noop} onRetry={noop} />);
    expect(out).toContain('Nuevo flow');
    expect(out).toContain('Historial de viejo');
    expect(out.match(/Historial de/g)).toHaveLength(1);
  });
});
