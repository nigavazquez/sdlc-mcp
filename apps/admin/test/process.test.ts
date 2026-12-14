import { describe, expect, it } from 'vitest';
import {
  addDocDraft,
  buildDocStore,
  buildIntegrationConfig,
  defaultProcess,
  docFormFrom,
  docStoreBadges,
  issuesAt,
  normalizeIssues,
  processCopy,
  processFormFrom,
  remapDocIssues,
  removeDocDraft,
  setPrimaryDoc,
  toggleOrigin,
  unplacedIssues,
} from '../src/process';

describe('process form', () => {
  it('sin process guardado vale los defaults de hoy', () => {
    expect(processFormFrom(undefined)).toEqual(defaultProcess());
  });

  it('marca orígenes, default, allow_override y functional_qa y arma el mismo process', () => {
    let f = processFormFrom(undefined);
    f = toggleOrigin(f, 'ticket', true);
    f = {
      ...f,
      default_origin: 'ticket',
      creation: { default: 'external', allow_override: true },
      docs: { allow_override: true },
      functional_qa: 'required',
    };
    const cfg = buildIntegrationConfig(
      { task_system: { kind: 'jira', settings: {} } },
      f,
      undefined,
    ) as {
      process: unknown;
      task_system: unknown;
    };
    expect(cfg.process).toEqual({
      flow_origins: ['standard', 'ticket'],
      default_origin: 'ticket',
      creation: { default: 'external', allow_override: true },
      docs: { allow_override: true },
      functional_qa: 'required',
    });
    expect(cfg.task_system).toEqual({ kind: 'jira', settings: {} });
    // recargar: el formulario vuelve a lo guardado
    expect(processFormFrom(cfg.process as never)).toEqual(f);
  });

  it('desmarcar un origen no corrige el default (lo reporta el server)', () => {
    const f = toggleOrigin(
      { ...defaultProcess(), flow_origins: ['standard', 'ticket'], default_origin: 'ticket' },
      'ticket',
      false,
    );
    expect(f.flow_origins).toEqual(['standard']);
    expect(f.default_origin).toBe('ticket');
  });
});

describe('process.review en el panel (#387)', () => {
  const review = {
    enabled: true,
    inline: false,
    level: 'deep' as const,
    by_repo: { 'org/repo': 'quick' as const },
  };

  it('guardar la sección conserva process.review aunque el form no lo edite', () => {
    const f = {
      ...processFormFrom({ ...defaultProcess(), review }),
      functional_qa: 'required' as const,
    };
    const cfg = buildIntegrationConfig(undefined, f, undefined) as {
      process: { review?: unknown; functional_qa: string };
    };
    expect(cfg.process.functional_qa).toBe('required');
    expect(cfg.process.review).toEqual(review);
  });

  it('sin review guardado, el form no agrega la clave', () => {
    const f = { ...processFormFrom(defaultProcess()), functional_qa: 'required' as const };
    const cfg = buildIntegrationConfig(undefined, f, undefined) as {
      process: Record<string, unknown>;
    };
    expect('review' in cfg.process).toBe(false);
  });
});

describe('process.gate en el panel (#427)', () => {
  const gate = {
    lock_repro_tests: true,
    by_repo: {
      'github.com/acme/app': {
        protected_paths: [{ path: 'migrations/**', reason: 'x' }],
        release: { tag_patterns: ['v*'] },
      },
    },
  };

  it('guardar la sección conserva process.gate aunque el form no lo edite', () => {
    const f = {
      ...processFormFrom({ ...defaultProcess(), gate }),
      functional_qa: 'required' as const,
    };
    const cfg = buildIntegrationConfig(undefined, f, undefined) as {
      process: { gate?: unknown; functional_qa: string };
    };
    expect(cfg.process.functional_qa).toBe('required');
    expect(cfg.process.gate).toEqual(gate);
  });

  it('sin gate guardado, el form no agrega la clave', () => {
    const cfg = buildIntegrationConfig(undefined, processFormFrom(defaultProcess()), undefined) as {
      process: Record<string, unknown>;
    };
    expect('gate' in cfg.process).toBe(false);
  });
});

describe('destinos de documentos', () => {
  const two = () => ({
    drafts: [
      { kind: 'gdrive', secret_ref: 'aws-sm://g', settings: '{"folder":"x"}' },
      { kind: 'repo', secret_ref: '', settings: '{}' },
    ],
    primary: 0,
  });

  it('con dos destinos guarda una lista con el principal primero', () => {
    const out = buildDocStore(setPrimaryDoc(two(), 1));
    expect(out).toEqual({
      ok: true,
      value: [
        { kind: 'repo', settings: {} },
        { kind: 'gdrive', secret_ref: 'aws-sm://g', settings: { folder: 'x' } },
      ],
    });
  });

  it('con un solo destino guarda el objeto de siempre; sin destinos, nada', () => {
    expect(buildDocStore({ drafts: [two().drafts[0]!], primary: 0 })).toMatchObject({
      ok: true,
      value: { kind: 'gdrive' },
    });
    expect(buildDocStore({ drafts: [], primary: 0 })).toEqual({ ok: true, value: undefined });
  });

  it('agregar suma un destino vacío', () => {
    expect(addDocDraft(docFormFrom(undefined)).drafts).toHaveLength(1);
  });

  it('settings inválido o kind vacío se marca en el campo y no arma nada', () => {
    const out = buildDocStore({
      drafts: [{ kind: '', secret_ref: '', settings: '[1]' }],
      primary: 0,
    });
    expect(out.ok).toBe(false);
    if (!out.ok)
      expect(Object.keys(out.errors)).toEqual(['doc_store[0].kind', 'doc_store[0].settings']);
  });

  it('quitar el principal pasa el principal al primero; quitar uno anterior lo corre', () => {
    expect(removeDocDraft({ ...two(), primary: 1 }, 0).primary).toBe(0);
    expect(removeDocDraft({ ...two(), primary: 0 }, 0).primary).toBe(0);
  });

  it('lee una lista guardada con el principal primero y muestra cada kind', () => {
    const list = [
      { kind: 'repo', settings: {} },
      { kind: 'gdrive', secret_ref: 'aws-sm://g', settings: {} },
    ];
    expect(docFormFrom(list).drafts.map((d) => d.kind)).toEqual(['repo', 'gdrive']);
    expect(docStoreBadges(list)).toEqual([
      { kind: 'repo', primary: true },
      { kind: 'gdrive', secret_ref: 'aws-sm://g', primary: false },
    ]);
    expect(docStoreBadges({ kind: 'gdrive', settings: {} })).toEqual([
      { kind: 'gdrive', primary: true },
    ]);
  });

  it('las rutas del server (principal primero) vuelven al índice del formulario', () => {
    const issues = [
      { path: 'doc_store[1].kind', message: 'doc_store[1].kind: repetido. Valor permitido: x.' },
    ];
    const out = remapDocIssues(issues, setPrimaryDoc(two(), 1));
    expect(out[0]!.path).toBe('doc_store[0].kind');
    expect(out[0]!.message).toContain('doc_store[0].kind');
  });
});

describe('errores del server', () => {
  it('normaliza issues de validateIntegrationConfig y de zod', () => {
    const out = normalizeIssues([
      { path: 'process.default_origin', allowed: 'standard', message: 'process.default_origin: x' },
      { path: ['process', 'functional_qa'], message: 'Invalid' },
      { path: ['doc_store', 1, 'kind'], message: 'k' },
      { nope: 1 },
    ]);
    expect(out.map((i) => i.path)).toEqual([
      'process.default_origin',
      'process.functional_qa',
      'doc_store[1].kind',
    ]);
  });

  it('muestra cada error junto a su campo y junta el resto', () => {
    const issues = normalizeIssues([
      { path: 'process.default_origin', message: 'a' },
      { path: 'task_system.settings.component_map', message: 'b' },
    ]);
    expect(issuesAt(issues, 'process.default_origin')).toEqual(['a']);
    expect(issuesAt(issues, 'process.flow_origins')).toEqual([]);
    expect(unplacedIssues(issues, ['process.default_origin']).map((i) => i.message)).toEqual(['b']);
  });
});

describe('textos', () => {
  it('usan el nombre configurado del flow', () => {
    const c = processCopy('proceso', 'procesos');
    expect(Object.values(c).join(' ')).toContain('proceso');
    expect(Object.values(c).join(' ')).not.toMatch(/\bflows?\b/i);
  });
});
