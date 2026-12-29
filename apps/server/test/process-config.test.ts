import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig, parseStoredProcess, type IntegrationConfig, type IntegrationRef } from '../src/integrations/types.js';
import { integrationConfigWarnings, validateIntegrationConfig } from '../src/integrations/validate.js';
import { parseIntegrationsConfig } from '../src/integrations/seed.js';
import { configInputWarnings, validateConfigInput } from '../src/integrations/config-io.js';
import { resolveCreation } from '../src/integrations/creation.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { testCtx } from './helpers/tenant-ctx.js';

const jira = (settings: Record<string, unknown> = {}): IntegrationRef => ({
  kind: 'jira',
  secret_ref: 'aws-sm://jira',
  settings: {
    site: 'empresa.atlassian.net',
    project_key: 'PRJ',
    component_map: { Backoffice: { repo: 'https://github.com/org/backoffice', base_branch: 'main' } },
    ...settings,
  },
});
const drive: IntegrationRef = { kind: 'google-drive', secret_ref: 'aws-sm://d', settings: { sharedDriveId: 'x' } };
const repoDocs: IntegrationRef = { kind: 'github-repo', secret_ref: 'aws-sm://g', settings: { owner: 'o', repo: 'r' } };

function proc(over: Record<string, unknown> = {}): ProcessConfig {
  return ProcessConfig.parse(over);
}
const paths = (c: IntegrationConfig) => validateIntegrationConfig(c).map((e) => e.path);

describe('ProcessConfig', () => {
  it('sin nada configurado equivale al comportamiento de hoy (REQ-19)', () => {
    expect(proc()).toEqual({
      flow_origins: ['standard'],
      default_origin: 'standard',
      creation: { default: 'managed', allow_override: false },
      docs: { allow_override: false },
      functional_qa: 'off',
      review: { enabled: false, inline: true, level: 'standard', by_repo: {} },
      gate: { lock_repro_tests: false, git_hook: 'off', audit: 'off', agents: ['claude', 'opencode', 'codex', 'cursor-agent'], audit_ignore_committers: [], by_repo: {} },
    });
  });

  it('review: guarda las claves de by_repo en minúsculas', () => {
    const p = proc({ review: { enabled: true, level: 'quick', by_repo: { 'Org/Core': 'deep' } } });
    expect(p.review).toEqual({ enabled: true, inline: true, level: 'quick', by_repo: { 'org/core': 'deep' } });
  });

  it('review: una clave by_repo como URL se guarda como owner/repo', () => {
    const p = proc({ review: { by_repo: { 'https://github.com/Org/Repo': 'deep', 'https://dev.azure.com/Acme/Proj/_git/Svc': 'quick' } } });
    expect(p.review.by_repo).toEqual({ 'org/repo': 'deep', 'acme/proj/svc': 'quick' });
  });

  it('review: una clave que no se puede normalizar se rechaza al guardar, pero no descarta el process al leer', () => {
    const errs = validateIntegrationConfig({ process: { review: { by_repo: { 'https://evil.com/org/repo': 'deep' } } } as never });
    expect(errs.map((e) => e.path)).toEqual(['process.review.by_repo.https://evil.com/org/repo']);
    expect(errs[0]!.message).toContain('no es un repo');
    const ok = validateIntegrationConfig({ process: { review: { by_repo: { 'https://github.com/org/repo': 'deep', 'a/b/c': 'quick' } } } as never });
    expect(ok).toEqual([]);
    // Lectura tolerante: un process guardado con una clave inválida conserva el resto.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stored = parseStoredProcess({ functional_qa: 'required', review: { by_repo: { 'Sin Repo': 'deep' } } });
    expect(stored.functional_qa).toBe('required');
    expect(stored.review.by_repo).toEqual({ 'sin repo': 'deep' });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('review: rechaza un nivel inválido y claves que difieren sólo en mayúsculas, nombrando el campo', () => {
    const lvl = validateIntegrationConfig({ process: { review: { level: 'profundo' } } as never });
    expect(lvl.map((e) => e.path)).toEqual(['process.review.level']);
    expect(lvl[0]!.message).toContain('quick | standard | deep');
    const repo = validateIntegrationConfig({ process: { review: { by_repo: { 'o/r': 'profundo' } } } as never });
    expect(repo[0]!.path).toBe('process.review.by_repo.o/r');
    expect(repo[0]!.message).toContain('quick | standard | deep');
    const dup = validateIntegrationConfig({ process: { review: { by_repo: { 'O/R': 'deep', 'o/r': 'quick' } } } as never });
    expect(dup).toHaveLength(1);
    expect(dup[0]!.path).toContain('process.review.by_repo');
    expect(dup[0]!.message).toContain('mayúsculas');
  });

  it('review: el archivo de integraciones guarda lo mismo con claves en minúsculas', () => {
    const cfg = parseIntegrationsConfig({
      tenants: [
        {
          tenant_id: 't',
          projects: [{ project: 'w', doc_store: drive, process: { review: { enabled: true, inline: false, level: 'deep', by_repo: { 'Org/Core': 'quick' } } } }],
        },
      ],
    });
    expect(cfg.tenants[0]!.projects[0]!.process!.review).toEqual({ enabled: true, inline: false, level: 'deep', by_repo: { 'org/core': 'quick' } });
    expect(() =>
      parseIntegrationsConfig({ tenants: [{ tenant_id: 't', projects: [{ project: 'w', doc_store: drive, process: { review: { level: 'x' } } }] }] }),
    ).toThrow(/invalid_enum_value|quick/);
  });

  it('review: un workspace sin review lo lee con los defaults desde el store', async () => {
    const store = new InMemoryIntegrationConfigStore();
    await store.upsertIntegration({ tenant_id: 't', project: 'w', config: { process: { flow_origins: ['standard'] } as never } });
    expect((await store.getProcessConfig('t', 'w'))?.review).toEqual({ enabled: false, inline: true, level: 'standard', by_repo: {} });
  });
});

describe('validateIntegrationConfig', () => {
  it('una config sin process y con doc_store como objeto es válida', () => {
    expect(validateIntegrationConfig({ doc_store: drive })).toEqual([]);
    expect(validateIntegrationConfig({ task_system: { kind: 'github-issues', settings: {} } })).toEqual([]);
  });

  it('una config completa con Jira, external y dos destinos distintos es válida', () => {
    const cfg: IntegrationConfig = {
      task_system: jira(),
      doc_store: [drive, repoDocs],
      process: proc({ flow_origins: ['ticket', 'standard'], default_origin: 'ticket', creation: { default: 'external' } }),
    };
    expect(validateIntegrationConfig(cfg)).toEqual([]);
  });

  it('rechaza ticket sin Jira, nombrando el campo y el valor permitido', () => {
    const errors = validateIntegrationConfig({
      task_system: { kind: 'github-issues', settings: {} },
      process: proc({ flow_origins: ['ticket'], default_origin: 'ticket' }),
    });
    const e = errors.find((x) => x.path === 'process.flow_origins');
    expect(e?.message).toContain('process.flow_origins');
    expect(e?.message).toContain('jira');
  });

  it('rechaza ticket con Jira sin component_map', () => {
    const cfg = (settings: Record<string, unknown>): IntegrationConfig => ({
      task_system: { kind: 'jira', settings },
      process: proc({ flow_origins: ['ticket'], default_origin: 'ticket', creation: { default: 'external' } }),
    });
    expect(paths(cfg({}))).toContain('task_system.settings.component_map');
    expect(paths(cfg({ component_map: {} }))).toContain('task_system.settings.component_map');
    const e = validateIntegrationConfig(cfg({})).find((x) => x.path === 'task_system.settings.component_map');
    expect(e?.message).toContain('component_map');
    expect(e?.allowed).toMatch(/repo/);
  });

  it('rechaza default_origin fuera de flow_origins y lista los permitidos', () => {
    const errors = validateIntegrationConfig({ process: proc({ flow_origins: ['standard'], default_origin: 'ticket' }) });
    const e = errors.find((x) => x.path === 'process.default_origin');
    expect(e?.message).toContain('process.default_origin');
    expect(e?.allowed).toBe('standard');
  });

  it('rechaza creation.default = managed con Jira', () => {
    const errors = validateIntegrationConfig({ task_system: jira(), process: proc() });
    const e = errors.find((x) => x.path === 'process.creation.default');
    expect(e?.allowed).toBe('external | none');
    // sin process también aplica el default managed
    expect(paths({ task_system: jira() })).toContain('process.creation.default');
  });

  it('rechaza dos destinos de documentos del mismo kind', () => {
    const errors = validateIntegrationConfig({ doc_store: [drive, repoDocs, { ...drive }] });
    expect(errors.map((e) => e.path)).toEqual(['doc_store[2].kind']);
    expect(errors[0]?.message).toContain('google-drive');
  });

  it('un valor fuera del enum de process nombra la ruta completa', () => {
    const errors = validateIntegrationConfig({
      process: { functional_qa: 'siempre' } as unknown as ProcessConfig,
    });
    expect(errors[0]?.path).toBe('process.functional_qa');
    expect(errors[0]?.allowed).toBe('off | optional | required');
  });

  it('acumula todos los errores en una pasada', () => {
    const errors = validateIntegrationConfig({
      task_system: jira({ component_map: {} }),
      doc_store: [drive, drive],
      process: proc({ flow_origins: ['standard'], default_origin: 'ticket' }),
    });
    expect(errors.map((e) => e.path).sort()).toEqual(
      ['doc_store[1].kind', 'process.creation.default', 'process.default_origin'].sort(),
    );
  });

  it('seed:integrations usa la misma validación y acepta doc_store como lista', () => {
    const ok = parseIntegrationsConfig({
      tenants: [{ tenant_id: 't', projects: [{ project: 'p', doc_store: [drive, repoDocs] }] }],
    });
    expect(Array.isArray(ok.tenants[0]?.projects[0]?.doc_store)).toBe(true);
    expect(() =>
      parseIntegrationsConfig({
        tenants: [{ tenant_id: 't', projects: [{ project: 'p', doc_store: [drive, drive] }] }],
      }),
    ).toThrow(/doc_store\[1\]\.kind/);
  });
});

describe('InMemoryIntegrationConfigStore con los campos nuevos', () => {
  it('guarda y devuelve process y doc_store como lista', async () => {
    const s = new InMemoryIntegrationConfigStore();
    const process = proc({ docs: { allow_override: true } });
    await s.upsertIntegration({ tenant_id: 't', project: 'w', config: { doc_store: [drive, repoDocs], process } });
    expect(await s.getProcessConfig('t', 'w')).toEqual(process);
    expect((await s.getDocStoreConfig('t', 'w'))?.kind).toBe('google-drive');
    expect((await s.getDocStoreConfigs('t', 'w')).map((d) => d.kind)).toEqual(['google-drive', 'github-repo']);
    const [row] = await s.listIntegrations('t');
    expect(row?.config.process).toEqual(process);
  });

  it('sin process devuelve undefined y doc_store como objeto sigue andando', async () => {
    const s = new InMemoryIntegrationConfigStore();
    await s.upsertIntegration({ tenant_id: 't', project: 'w', config: { doc_store: drive } });
    expect(await s.getProcessConfig('t', 'w')).toBeUndefined();
    expect(await s.getDocStoreConfig('t', 'w')).toEqual(drive);
    expect(await s.getDocStoreConfigs('t', 'w')).toEqual([drive]);
  });
});

describe('InMemoryFlowStore con los campos nuevos', () => {
  it('guarda y devuelve origin, creation, doc_stores, spec_ref, spec_context, functional_qa y blocked_by', async () => {
    const store = new InMemoryFlowStore();
    const flow = await store.createFlow({
      tenant_id: 't', project: 'w', slug: 's', title: 'Titulo', origin: 'ticket', creation: 'external', doc_stores: ['google-drive'],
    });
    expect(flow).toMatchObject({ origin: 'ticket', creation: 'external', doc_stores: ['google-drive'] });
    const spec_ref = { external_id: 'PRJ-1', url: 'https://x/PRJ-1', sha256: 'abc', pending_count: 2 };
    const spec_context = [{ external_id: 'PRJ-0', url: 'https://x/PRJ-0', title: 'Contexto' }];
    await store.updateFlow(flow.flow_id, { spec_ref, spec_context, functional_qa: { status: 'pending' } });
    const read = await store.getFlow(flow.flow_id);
    expect(read).toMatchObject({ spec_ref, spec_context, functional_qa: { status: 'pending' } });
    const story = await store.createStory({
      flow_id: flow.flow_id, external_id: 'PRJ-2', external_url: 'https://x/PRJ-2', title: 'S', acceptance_criteria: ['a'], blocked_by: ['PRJ-1'],
    });
    expect(story.blocked_by).toEqual(['PRJ-1']);
    expect((await store.getStory(story.story_id))?.blocked_by).toEqual(['PRJ-1']);
  });
});

describe('migración 0019', () => {
  const sql = readFileSync(join(__dirname, '../migrations/0019_jira_configurable.sql'), 'utf8');
  const stmts = sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  it('es aditiva: ni DROP ni cambios de tipo', () => {
    expect(sql).not.toMatch(/DROP |ALTER COLUMN|RENAME/i);
  });

  it('cada sentencia es idempotente', () => {
    for (const st of stmts) expect(st).toMatch(/IF NOT EXISTS/);
  });

  it('lleva todas las columnas e índices del RFC', () => {
    for (const col of ['origin', 'creation', 'doc_stores', 'spec_ref', 'spec_context', 'functional_qa']) {
      expect(sql).toContain(`ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "${col}"`);
    }
    expect(sql).toContain('ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "blocked_by" jsonb NOT NULL DEFAULT');
    expect(sql).toContain('ALTER TABLE "tenant_integrations" ADD COLUMN IF NOT EXISTS "process" jsonb');
    expect(sql).toContain('flows_live_spec_anchor_uq');
    expect(sql).toContain('stories_external_id_idx');
  });
});

describe('start_flow con overrides de creation y doc_stores', () => {
  function ctx(): TenantCtx {
    return testCtx({ tenantId: 'default', userId: 'alice', roles: ['product-manager'], workspaces: ['w'] });
  }
  function setup(config: IntegrationConfig) {
    const flows = new InMemoryFlowStore();
    const integrations = new InMemoryIntegrationConfigStore();
    integrations.seed('default', 'w', config);
    return { flows, integrations, tool: makeStartFlowTool(flows, integrations) };
  }
  const base = { project: 'w', title: 'Una iniciativa', initiative_type: 'feature' as const };
  type Res = { ok: boolean; error?: string; data?: { flow_id: string } };

  it('sin process: el flow se crea como hoy y sin campos nuevos (REQ-19)', async () => {
    const { tool, flows } = setup({ doc_store: drive });
    const res = (await tool.handler(base, ctx())) as Res;
    expect(res.ok).toBe(true);
    const flow = await flows.getFlow(res.data!.flow_id);
    expect(flow?.creation).toBeUndefined();
    expect(flow?.doc_stores).toBeUndefined();
    expect(flow?.origin).toBeUndefined();
  });

  it('allow_override en false rechaza creation y doc_stores', async () => {
    const { tool, flows } = setup({ doc_store: [drive, repoDocs], process: proc() });
    const a = (await tool.handler({ ...base, creation: 'external' }, ctx())) as Res;
    expect(a.ok).toBe(false);
    expect(a.error).toContain('process.creation.allow_override');
    const b = (await tool.handler({ ...base, doc_stores: ['google-drive'] }, ctx())) as Res;
    expect(b.ok).toBe(false);
    expect(b.error).toContain('process.docs.allow_override');
    expect(await flows.listFlows('default', 'w')).toEqual([]);
  });

  it('sin integrations en el registry también rechaza los overrides', async () => {
    const tool = makeStartFlowTool(new InMemoryFlowStore());
    const res = (await tool.handler({ ...base, creation: 'external' }, ctx())) as Res;
    expect(res.ok).toBe(false);
  });

  it('con allow_override en true quedan en el flow y la config posterior no los cambia', async () => {
    const { tool, flows, integrations } = setup({
      doc_store: [drive, repoDocs],
      process: proc({ creation: { allow_override: true }, docs: { allow_override: true } }),
    });
    const res = (await tool.handler({ ...base, creation: 'external', doc_stores: ['github-repo'] }, ctx())) as Res;
    expect(res.ok).toBe(true);
    const id = res.data!.flow_id;
    expect(await flows.getFlow(id)).toMatchObject({ creation: 'external', doc_stores: ['github-repo'] });

    // El admin cambia el workspace: el flow abierto no se entera.
    await integrations.upsertIntegration({
      tenant_id: 'default',
      project: 'w',
      config: { doc_store: drive, process: proc({ creation: { default: 'external' } }) },
    });
    expect(await flows.getFlow(id)).toMatchObject({ creation: 'external', doc_stores: ['github-repo'] });
  });

  it('sin override, el flow fija el creation.default vigente al abrirlo', async () => {
    const { tool, flows, integrations } = setup({ process: proc({ creation: { default: 'managed' } }) });
    const res = (await tool.handler(base, ctx())) as Res;
    expect(res.ok).toBe(true);
    await integrations.upsertIntegration({
      tenant_id: 'default',
      project: 'w',
      config: { process: proc({ creation: { default: 'external' } }) },
    });
    expect((await flows.getFlow(res.data!.flow_id))?.creation).toBe('managed');
  });

  it('doc_stores con un kind no configurado se rechaza y lista los permitidos', async () => {
    const { tool } = setup({ doc_store: [drive], process: proc({ docs: { allow_override: true } }) });
    const res = (await tool.handler({ ...base, doc_stores: ['sharepoint'] }, ctx())) as Res;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('sharepoint');
    expect(res.error).toContain('google-drive');
  });
});

describe('process guardado inválido (#387)', () => {
  it('cae a los defaults y loguea en vez de tirar', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new InMemoryIntegrationConfigStore();
    await store.upsertIntegration({ tenant_id: 't', project: 'p', config: { process: { review: { level: 'ultra' } } as never } });
    const p = await store.getProcessConfig('t', 'p');
    expect(p?.review).toEqual({ enabled: false, inline: true, level: 'standard', by_repo: {} });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('process.gate (#427)', () => {
  const full = {
    lock_repro_tests: true,
    by_repo: {
      'GitHub.com/Acme/App': {
        protected_paths: [{ path: 'apps/server/migrations/**', reason: 'No se editan', exception: 'Nueva migración' }],
        release: { tag_patterns: ['cli-v*'], approver_roles: ['tech-lead', 'pmo'], self_signoff: true },
      },
    },
  };

  it('criterio 1: acepta el ejemplo del RFC y guarda las claves en minúsculas', () => {
    const g = proc({ gate: full }).gate;
    expect(g.lock_repro_tests).toBe(true);
    expect(Object.keys(g.by_repo)).toEqual(['github.com/acme/app']);
    expect(g.by_repo['github.com/acme/app']!.release).toEqual({
      tag_patterns: ['cli-v*'],
      approver_roles: ['tech-lead', 'pmo'],
      self_signoff: true,
    });
  });

  it('criterio 1: sin gate todo queda apagado y approver_roles default es tech-lead', () => {
    expect(proc().gate).toEqual({ lock_repro_tests: false, git_hook: 'off', audit: 'off', agents: ['claude', 'opencode', 'codex', 'cursor-agent'], audit_ignore_committers: [], by_repo: {} });
    const g = proc({ gate: { by_repo: { 'o/r': { release: { tag_patterns: ['v*'] } } } } }).gate;
    expect(g.by_repo['o/r']).toEqual({ protected_paths: [], release: { tag_patterns: ['v*'], approver_roles: ['tech-lead'] } });
  });

  it('claves nuevas (#545): acepta el ejemplo del RFC y rechaza valores inválidos con el campo que falla', () => {
    const g = proc({
      gate: {
        lock_repro_tests: true,
        git_hook: 'enforce',
        audit: 'warn',
        agents: ['claude', 'opencode'],
        audit_ignore_committers: ['web-flow'],
      },
    }).gate;
    expect(g).toMatchObject({
      git_hook: 'enforce',
      audit: 'warn',
      agents: ['claude', 'opencode'],
      audit_ignore_committers: ['web-flow'],
    });
    const bad = (gate: unknown) => paths({ process: { gate } as never });
    expect(bad({ git_hook: 'maybe' })).toEqual(['process.gate.git_hook']);
    expect(bad({ audit: 'strict' })).toEqual(['process.gate.audit']);
    expect(bad({ agents: ['Claude Code'] })).toEqual(['process.gate.agents.0']);
    expect(bad({ audit_ignore_committers: Array.from({ length: 21 }, (_, i) => `c${i}`) })).toEqual([
      'process.gate.audit_ignore_committers',
    ]);
  });

  it('rechaza roles inexistentes, reason vacío, tag_patterns vacío y más de 100 rutas', () => {
    const bad = (gate: unknown) => paths({ process: { gate } as never });
    expect(bad({ by_repo: { 'o/r': { release: { tag_patterns: ['v*'], approver_roles: ['release-boss'] } } } })).toEqual([
      'process.gate.by_repo.o/r.release.approver_roles.0',
    ]);
    expect(bad({ by_repo: { 'o/r': { protected_paths: [{ path: 'a', reason: '' }] } } })).toEqual([
      'process.gate.by_repo.o/r.protected_paths.0.reason',
    ]);
    expect(bad({ by_repo: { 'o/r': { release: { tag_patterns: [] } } } })).toEqual(['process.gate.by_repo.o/r.release.tag_patterns']);
    const many = Array.from({ length: 101 }, (_, i) => ({ path: `p${i}`, reason: 'x' }));
    expect(bad({ by_repo: { 'o/r': { protected_paths: many } } })).toEqual(['process.gate.by_repo.o/r.protected_paths']);
  });

  it('rechaza un glob inválido en protected_paths (rango invertido) y acepta "]" inicial', () => {
    const gate = (path: string) => ({ by_repo: { 'o/r': { protected_paths: [{ path, reason: 'x' }] } } });
    const bad = (path: string) => paths({ process: { gate: gate(path) } as never });
    expect(bad('a[z-a]')).toEqual(['process.gate.by_repo.o/r.protected_paths.0.path']);
    expect(bad('a[a-\\]')).toEqual(['process.gate.by_repo.o/r.protected_paths.0.path']);
    expect(bad('a[]]b')).toEqual([]);
    expect(bad('migrations/00[0-1][0-9]_*.sql')).toEqual([]);
  });

  it('rechaza claves de by_repo que difieren sólo en mayúsculas', () => {
    const errs = validateIntegrationConfig({ process: { gate: { by_repo: { 'O/R': {}, 'o/r': {} } } } as never });
    expect(errs).toHaveLength(1);
    expect(errs[0]!.path).toContain('process.gate.by_repo');
    expect(errs[0]!.allowed).toBe('una sola clave por repo (mayúsculas, URL y forma corta cuentan como el mismo)');
  });

  it('rechaza `acme/app` y `github.com/acme/app` como la misma clave de repo', () => {
    const errs = validateIntegrationConfig({
      process: { gate: { by_repo: { 'acme/app': {}, 'https://github.com/Acme/App.git': {} } } } as never,
    });
    expect(errs).toHaveLength(1);
    expect(errs[0]!.path).toContain('process.gate.by_repo');
  });

  it('el store lee un gate guardado', async () => {
    const store = new InMemoryIntegrationConfigStore();
    await store.upsertIntegration({ tenant_id: 't', project: 'w', config: { process: proc({ gate: full }) } });
    expect((await store.getProcessConfig('t', 'w'))?.gate.lock_repro_tests).toBe(true);
  });

  it('criterio 6: avisa una clave de by_repo que no coincide con ningún repo del workspace, y no frena', () => {
    const config: IntegrationConfig = {
      task_system: jira(),
      process: proc({ creation: { default: 'external' }, gate: { by_repo: { 'github.com/org/backoffice': {}, 'github.com/org/typo': {} } } }),
    };
    expect(validateIntegrationConfig(config)).toEqual([]);
    const w = integrationConfigWarnings(config);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/process\.gate\.by_repo\.github\.com\/org\/typo.*ningún repo del workspace/);
  });

  it('criterio 6: sin repos declarados o sin gate no avisa', () => {
    expect(integrationConfigWarnings({ process: proc({ gate: { by_repo: { 'o/r': {} } } }) })).toEqual([]);
    expect(integrationConfigWarnings({ task_system: jira(), process: proc() })).toEqual([]);
  });

  it('criterio 6: el archivo de integraciones acepta process.gate y avisa con tenant/workspace', () => {
    const cfg = parseIntegrationsConfig({
      tenants: [
        {
          tenant_id: 't',
          projects: [
            {
              project: 'w',
              task_system: jira(),
              process: { creation: { default: 'external' }, gate: { by_repo: { 'github.com/org/typo': { protected_paths: [{ path: 'a', reason: 'x' }] } } } },
            },
          ],
        },
      ],
    });
    expect(configInputWarnings(cfg)).toEqual([
      expect.stringMatching(/^t\/w: process\.gate\.by_repo\.github\.com\/org\/typo: no coincide/),
    ]);
  });
});

describe('creation: none y creation.by_repo (historias-sin-tickets)', () => {
  const byRepo = (over: Record<string, unknown>) => ({ process: { creation: over } as never });
  const file = (task_system: IntegrationRef, creation: unknown) => ({
    tenants: [{ tenant_id: 't', projects: [{ project: 'p', task_system, process: { creation } }] }],
  });
  const github: IntegrationRef = { kind: 'github', secret_ref: 'aws-sm://g', settings: { owner: 'org', repo: 'web' } };

  it('criterio 1: integrations apply acepta none y by_repo y guarda las claves en minúsculas', () => {
    const creation = { default: 'none', by_repo: { 'GitHub.com/Org/Web': { mode: 'managed' } } };
    const res = validateConfigInput(file(github, creation));
    expect(res.problems).toEqual([]);
    expect(res.config!.tenants[0]!.projects[0]!.process!.creation).toEqual({
      default: 'none',
      allow_override: false,
      by_repo: { 'github.com/org/web': { mode: 'managed' } },
    });
  });

  it('criterio 1: rechaza dos claves que son el mismo repo y un mode fuera de managed | none', () => {
    const dup = byRepo({ by_repo: { 'org/web': { mode: 'none' }, 'https://github.com/Org/Web': { mode: 'managed' } } });
    const errs = validateIntegrationConfig(dup);
    expect(errs.map((e) => e.path)).toEqual(['process.creation.by_repo.https://github.com/Org/Web']);
    expect(errs[0]!.message).toContain('mismo repo');
    expect(errs[0]!.allowed).toContain('una sola clave por repo');
    expect(paths(byRepo({ by_repo: { 'org/web': { mode: 'external' } } }))).toEqual(['process.creation.by_repo.org/web.mode']);
    expect(validateConfigInput(file(github, { by_repo: { 'org/web': {} } })).problems).not.toEqual([]);
  });

  it('criterio 2: con Jira acepta none y rechaza managed, también dentro de by_repo, nombrando el campo', () => {
    const conJira = (creation: unknown) => ({ task_system: jira(), ...byRepo(creation as Record<string, unknown>) });
    expect(paths(conJira({ default: 'none', by_repo: { 'org/backoffice': { mode: 'none' } } }))).toEqual([]);
    const errs = validateIntegrationConfig(conJira({ default: 'managed', by_repo: { 'org/backoffice': { mode: 'managed' } } }));
    expect(errs.map((e) => e.path)).toEqual(['process.creation.default', 'process.creation.by_repo.org/backoffice.mode']);
    for (const e of errs) expect(e.message).toContain(e.path);
    expect(paths(conJira({ default: 'external', by_repo: { 'org/backoffice': { mode: 'managed' } } }))).toEqual([
      'process.creation.by_repo.org/backoffice.mode',
    ]);
  });

  it('criterio 3: external gana; si no, la entrada del repo; si no, el valor del flow; sin nada, managed', () => {
    const p = proc({ creation: { default: 'managed', by_repo: { 'org/api': { mode: 'none' }, 'org/web': { mode: 'managed' } } } });
    expect(resolveCreation(p, { creation: 'external' }, 'org/api')).toBe('external');
    expect(resolveCreation(p, { creation: 'managed' }, 'https://github.com/Org/Api.git')).toBe('none');
    expect(resolveCreation(p, { creation: 'none' }, 'github.com/org/web')).toBe('managed');
    expect(resolveCreation(p, { creation: 'none' }, 'org/otro')).toBe('none');
    expect(resolveCreation(p, { creation: 'none' }, undefined)).toBe('none');
    expect(resolveCreation(p, {}, 'org/otro')).toBe('managed');
    expect(resolveCreation(undefined, {}, 'org/api')).toBe('managed');
  });

  it('criterio 4: avisa al guardar una clave de creation.by_repo que no es ningún repo del workspace', () => {
    const cfg = { task_system: github, ...byRepo({ by_repo: { 'org/web': { mode: 'none' }, 'org/wbe': { mode: 'none' } } }) };
    expect(validateIntegrationConfig(cfg)).toEqual([]);
    const warnings = integrationConfigWarnings(cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('process.creation.by_repo.org/wbe');
  });

  it('start_flow fija none desde el default y no lo admite como override', async () => {
    const integrations = new InMemoryIntegrationConfigStore();
    integrations.seed('default', 'w', { process: proc({ creation: { default: 'none', allow_override: true } }) });
    const flows = new InMemoryFlowStore();
    const tool = makeStartFlowTool(flows, integrations);
    const who = testCtx({ tenantId: 'default', userId: 'alice', roles: ['product-manager'], workspaces: ['w'] });
    const res = (await tool.handler({ project: 'w', title: 'Sin tickets', initiative_type: 'feature' }, who)) as {
      data: { flow_id: string };
    };
    expect((await flows.getFlow(res.data.flow_id))?.creation).toBe('none');
    expect(tool.inputSchema.shape.creation.safeParse('none').success).toBe(false);
    expect(tool.inputSchema.shape.creation.safeParse('external').success).toBe(true);
  });
});
