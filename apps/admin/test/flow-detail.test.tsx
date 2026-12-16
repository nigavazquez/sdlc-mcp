import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { FlowDetailView } from '../src/pages/FlowDetail';
import { flowSteps, safeHttpUrl } from '../src/flow-steps';
import { DEFAULT_LABELS, type FlowDetail } from '../src/api';

const base = (flow: Record<string, unknown>): FlowDetail => ({
  flow: {
    flow_id: 'default:sdlc-mcp:demo',
    title: 'Flow de prueba',
    status: 'impl_in_review',
    current_phase: 'implementation',
    project: 'sdlc-mcp',
    initiative_type: 'feature',
    ...flow,
  } as FlowDetail['flow'],
  stories: [
    { story_id: 's1', title: 'Historia uno', status: 'in_progress', component: 'api', pr_url: 'https://github.com/o/r/pull/1' },
    { story_id: 's2', title: 'Historia dos', status: 'merged', component: 'web', pr_url: 'javascript:alert(1)' },
  ],
  events: [
    { type: 'flow.started', actor: 'ana@x.com', ts: '2026-12-01T10:00:00Z', payload: {} },
    { type: 'story.claimed', actor: 'bob@x.com', ts: '2026-12-02T10:00:00Z', payload: {} },
  ],
});
const render = (d: FlowDetail) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <FlowDetailView data={d} labels={DEFAULT_LABELS} workspaceName="Mi workspace" />
    </MemoryRouter>,
  );

describe('flowSteps', () => {
  it('fase intermedia, done y aborted', () => {
    expect(flowSteps('implementation', 'impl_in_review')).toEqual(['done', 'done', 'done', 'current', 'todo', 'todo']);
    expect(flowSteps('done', 'merged').every((s) => s === 'done')).toBe(true);
    expect(flowSteps('rfc', 'aborted').every((s) => s === 'off')).toBe(true);
  });
  it('safeHttpUrl descarta lo que no es http(s)', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('ftp://x.com/a')).toBeNull();
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl('https://x.com/a')).toBe('https://x.com/a');
  });
});

describe('FlowDetailView', () => {
  it('fase intermedia: recorrido, qué falta, migas con nombre del workspace', () => {
    const html = render(base({ prd_ref: { url: 'https://docs.example/prd' } }));
    expect(html).toContain('flow-step--current');
    expect(html).toContain('Qué falta:');
    expect(html).toContain('Mi workspace');
    expect(html).toContain('Funcionalidad');
    expect(html).toContain('default:sdlc-mcp:demo');
    expect(html).toContain('href="https://docs.example/prd"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain('href="https://github.com/o/r/pull/1"');
    expect(html).toContain('Componente');
    expect(html.indexOf('bob@x.com tomó una historia')).toBeLessThan(html.indexOf('ana@x.com inició el flow'));
    expect(html).toContain('Detalle técnico');
    expect(html).not.toContain('Flow cancelado');
    expect(html).not.toContain('javascript:');
  });

  it('done: todos los pasos completos', () => {
    const html = render(base({ status: 'merged', current_phase: 'done' }));
    expect(html.match(/flow-step--done/g)).toHaveLength(6);
    expect(html).not.toContain('flow-step--current');
  });

  it('aborted: aviso y recorrido en gris', () => {
    const html = render(base({ status: 'aborted', current_phase: 'rfc' }));
    expect(html).toContain('Flow cancelado');
    expect(html.match(/flow-step--off/g)).toHaveLength(6);
    expect(html).not.toContain('flow-step--done');
  });

  it('links de documentos que no son http(s) no se renderizan', () => {
    const html = render(base({ prd_ref: { url: 'javascript:alert(1)' }, rfc_ref: { url: 'data:text/html,x' } }));
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text');
    expect(html).not.toContain('flow-links');
  });

  it('flow archivado: usa flow.project, avisa de dónde viene y linkea el issue original', () => {
    const d = base({ flow_id: 'default:viejo:demo', project: 'nuevo', merged_from: 'viejo' });
    d.stories[0]!.external_url = 'https://github.com/o/r/issues/34';
    d.stories[1]!.external_url = 'javascript:alert(1)';
    const html = render(d);
    expect(html).toContain('Historial de viejo');
    expect(html).toContain('href="/workspaces/nuevo/flows"');
    expect(html).not.toContain('/workspaces/viejo/flows');
    expect(html).toContain('Issue original');
    expect(html).toContain('href="https://github.com/o/r/issues/34"');
    expect(html).not.toContain('javascript:alert');
  });

  it('flow no archivado: sin aviso ni columna de issue original', () => {
    const html = render(base({}));
    expect(html).not.toContain('Historial de');
    expect(html).not.toContain('Issue original');
  });
});
