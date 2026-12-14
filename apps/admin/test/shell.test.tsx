import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { Breadcrumbs, Page } from '../src/shell/Page';
import { LabelsContext } from '../src/shell/labels';
import { WorkspaceProvider, requestWorkspaceNames } from '../src/shell/workspace';
import { buildCrumbs, documentTitle, legacyTabTarget } from '../src/shell/titles';
import { workspaceNav } from '../src/shell/Shell';
import { DEFAULT_LABELS } from '../src/api';
import { Login } from '../src/pages/Login';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  Notice,
  Table,
  Tag,
  Td,
  Toast,
} from '../src/ui';

const ws = { id: 'sdlc-mcp', name: 'sdlc-mcp' };
const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

describe('título y migas', () => {
  it('el título nombra la pantalla y el workspace', () => {
    expect(documentTitle('Gente y roles', ws)).toBe('Gente y roles · sdlc-mcp');
    expect(documentTitle('Workspaces')).toBe('Workspaces · SDLC Admin');
  });

  it('migas: lista, resumen, pantalla de workspace y detalle de flow', () => {
    expect(buildCrumbs({ rootLabel: 'Workspaces', current: 'Workspaces' })).toEqual([
      { label: 'Workspaces' },
    ]);
    expect(buildCrumbs({ rootLabel: 'Workspaces', workspace: ws })).toEqual([
      { label: 'Workspaces', to: '/' },
      { label: 'sdlc-mcp' },
    ]);
    expect(buildCrumbs({ rootLabel: 'Workspaces', workspace: ws, section: 'Métricas' })).toEqual([
      { label: 'Workspaces', to: '/' },
      { label: 'sdlc-mcp', to: '/workspaces/sdlc-mcp' },
      { label: 'Métricas' },
    ]);
    expect(
      buildCrumbs({
        rootLabel: 'Workspaces',
        workspace: ws,
        trail: [{ label: 'Flows', to: '/workspaces/sdlc-mcp/flows' }],
        current: 'Mi flow',
      }).map((c) => c.label),
    ).toEqual(['Workspaces', 'sdlc-mcp', 'Flows', 'Mi flow']);
  });

  it('renderiza las migas con la actual sin link', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Breadcrumbs
          crumbs={buildCrumbs({ rootLabel: 'Workspaces', workspace: ws, section: 'Gente y roles' })}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('aria-label="Dónde estoy"');
    expect(html).toContain('href="/workspaces/sdlc-mcp"');
    expect(html).toContain('<span aria-current="page">Gente y roles</span>');
  });
});

describe('menú', () => {
  it('dentro de un workspace ofrece Resumen, Flows, Gente y roles, Configuración y Métricas', () => {
    const nav = workspaceNav('sdlc-mcp', DEFAULT_LABELS);
    expect(nav.map((n) => n.label)).toEqual([
      'Resumen',
      'Flows',
      'Gente y roles',
      'Configuración',
      'Métricas',
    ]);
    expect(nav.map((n) => n.to)).toEqual([
      '/workspaces/sdlc-mcp',
      '/workspaces/sdlc-mcp/flows',
      '/workspaces/sdlc-mcp/people',
      '/workspaces/sdlc-mcp/settings',
      '/workspaces/sdlc-mcp/metrics',
    ]);
  });

  it('en < 820 px el menú se abre con un botón y no hay scroll horizontal', () => {
    const css = src('shell/shell.css');
    expect(css).toMatch(
      /@media \(max-width: 820px\)[\s\S]*\.btn\.menu-btn\s*{\s*display: inline-flex/,
    );
    expect(css).toMatch(/transform: translateX\(-102%\)/);
    expect(src('theme.css')).toMatch(/overflow-x: clip/);
    expect(src('shell/Shell.tsx')).toContain('aria-expanded={open}');
  });
});

describe('rutas viejas ?tab=', () => {
  it('redirigen a la ruta nueva equivalente', () => {
    expect(legacyTabTarget('a', '?tab=integration')).toBe('/workspaces/a/settings');
    expect(legacyTabTarget('a', '?tab=members')).toBe('/workspaces/a/people');
    expect(legacyTabTarget('a', '?tab=flows')).toBe('/workspaces/a/flows');
    expect(legacyTabTarget('a', '?tab=metrics&days=7&initiative=fix&x=1')).toBe(
      '/workspaces/a/metrics?days=7&initiative=fix',
    );
    expect(legacyTabTarget('a', '')).toBeNull();
    expect(legacyTabTarget('a', '?tab=otra')).toBeNull();
  });

  it('App declara las rutas finales', () => {
    const app = src('App.tsx');
    for (const p of [
      'path="/"',
      'path="/workspaces/:id"',
      'path="/workspaces/:id/flows"',
      'path="/workspaces/:id/people"',
      'path="/workspaces/:id/settings/:section?"',
      'path="/workspaces/:id/metrics"',
      'path="/flows/:flowId"',
    ]) {
      expect(app).toContain(p);
    }
  });
});

describe('componentes de ui', () => {
  it('Button, Tag, Card, Table, Notice, Toast, Field, estados', () => {
    expect(renderToStaticMarkup(<Button variant="primary">Guardar</Button>)).toContain(
      'class="btn btn--primary"',
    );
    expect(renderToStaticMarkup(<Button variant="danger">Quitar</Button>)).toContain('btn--danger');
    expect(renderToStaticMarkup(<Tag tone="ok">Completa</Tag>)).toContain('tag tag--ok');
    expect(renderToStaticMarkup(<Card title="T">x</Card>)).toContain('<h2');
    const t = renderToStaticMarkup(
      <Table head={['A']}>
        <tr>
          <Td label="A">1</Td>
        </tr>
      </Table>,
    );
    expect(t).toContain('data-label="A"');
    expect(
      renderToStaticMarkup(
        <Notice tone="bad" title="Ojo">
          algo
        </Notice>,
      ),
    ).toContain('role="alert"');
    expect(renderToStaticMarkup(<Toast>Guardado</Toast>)).toContain('role="status"');
    const f = renderToStaticMarkup(
      <Field label="Email" help="Ayuda" error="Falta">
        {(p) => <input {...p} />}
      </Field>,
    );
    expect(f).toMatch(/<label for="([^"]+)">Email<\/label><input id="\1"/);
    expect(f).toContain('aria-invalid="true"');
    expect(f).toContain('aria-describedby=');
    expect(renderToStaticMarkup(<EmptyState title="Vacío" />)).toContain('Vacío');
    expect(renderToStaticMarkup(<Loading />)).toContain('role="status"');
    expect(
      renderToStaticMarkup(<ErrorState onRetry={() => undefined}>Probá de nuevo</ErrorState>),
    ).toContain('Reintentar');
  });

  it('ConfirmDialog usa <dialog>, cierra con Escape y no usa window.confirm', () => {
    const html = renderToStaticMarkup(
      <ConfirmDialog
        open={false}
        title="¿Quitar?"
        confirmLabel="Quitar"
        danger
        onConfirm={() => undefined}
        onCancel={() => undefined}
      >
        Pierde acceso.
      </ConfirmDialog>,
    );
    expect(html).toContain('<dialog');
    expect(html).toContain('aria-labelledby');
    expect(html).toContain('Quitar');
    const code = src('ui/ConfirmDialog.tsx');
    expect(code).toContain('showModal()');
    expect(code).toContain('onCancel'); // el evento "cancel" del <dialog> es Escape
    expect(code).not.toContain('window.confirm');
    expect(code).not.toMatch(/\bconfirm\(/);
  });
});

describe('login', () => {
  it('usa la base nueva con el botón Entrar con Google', () => {
    const html = renderToStaticMarkup(<Login />);
    expect(html).toContain('Entrar con Google');
    expect(html).toContain('href="/oauth/authorize?mode=admin"');
    expect(html).toContain('btn btn--primary');
  });
});

describe('fuentes y pantallas', () => {
  it('Inter y JetBrains Mono salen de @fontsource, sin hosts externos en el código', () => {
    const main = src('main.tsx');
    expect(main).toContain('@fontsource/inter/');
    expect(main).toContain('@fontsource/jetbrains-mono/');
    const files = ['theme.css', 'ui/ui.css', 'shell/shell.css', 'main.tsx', '../index.html'];
    for (const f of files) expect(src(f)).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
  });

  it('hay un archivo por pantalla', () => {
    const pages = readdirSync(new URL('../src/pages', import.meta.url));
    for (const p of [
      'WorkspaceSummary',
      'WorkspaceFlows',
      'People',
      'Settings',
      'Metrics',
      'Workspaces',
      'FlowDetail',
      'Login',
    ]) {
      expect(pages).toContain(`${p}.tsx`);
    }
    expect(pages).not.toContain('WorkspaceDetail.tsx');
  });
});

describe('WorkspaceProvider', () => {
  it('pide la lista una sola vez aunque el id no esté en ella', async () => {
    const requested = new Set<string>();
    let calls = 0;
    const list = async () => {
      calls++;
      return { workspaces: [{ workspace_id: 'otro', name: 'Otro' }] };
    };
    const applied: Record<string, string>[] = [];
    for (let i = 0; i < 5; i++)
      requestWorkspaceNames(requested, 'ausente', list, (n) => applied.push(n));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(1);
    expect(applied).toEqual([{ otro: 'Otro' }]);
    requestWorkspaceNames(requested, 'ausente', list, () => undefined);
    requestWorkspaceNames(requested, undefined, list, () => undefined);
    expect(calls).toBe(1);
    requestWorkspaceNames(requested, 'otro', list, () => undefined);
    expect(calls).toBe(2);
  });

  it('aplica la respuesta aunque el efecto se haya limpiado (StrictMode)', async () => {
    const requested = new Set<string>();
    const applied: Record<string, string>[] = [];
    const cleanup = requestWorkspaceNames(
      requested,
      'a',
      async () => ({ workspaces: [{ workspace_id: 'a', name: 'Alfa' }] }),
      (n) => applied.push(n),
    );
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    expect(applied).toEqual([{ a: 'Alfa' }]);
  });

  it('no se vuelve a pedir si la consulta falla', async () => {
    const requested = new Set<string>();
    let calls = 0;
    const list = async () => {
      calls++;
      throw new Error('boom');
    };
    requestWorkspaceNames(requested, 'a', list, () => undefined);
    await new Promise((r) => setTimeout(r, 0));
    requestWorkspaceNames(requested, 'a', list, () => undefined);
    expect(calls).toBe(1);
  });

  it('la miga raíz sale de labels.workspace.plural', () => {
    const labels = { ...DEFAULT_LABELS, workspace: { singular: 'espacio', plural: 'espacios' } };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <LabelsContext.Provider value={labels}>
          <WorkspaceProvider id="x">
            <Page title="Gente" section="Gente" />
          </WorkspaceProvider>
        </LabelsContext.Provider>
      </MemoryRouter>,
    );
    expect(html).toContain('>Espacios</a>');
    expect(html).not.toContain('>Workspaces<');
  });
});
