import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { CATALOG_MANIFEST_SCHEMA, Catalog, type CatalogSnapshot } from '@sdlc/catalog';
import { createOAuthBearerAuth } from '../src/auth/oauth-bearer.js';
import { signJwt } from '../src/oauth/crypto.js';
import { CATALOG_CACHE_CONTROL, registerCatalogRoutes } from '../src/http/catalog-routes.js';
import { makeWhoamiTool } from '../src/mcp/tools/whoami.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia #108 (épica #105, RFC optimizer-tokens). Seam: las rutas HTTP
// `GET /catalog/current` y `GET /catalog/:digest`, con el mismo authenticate que /mcp
// (bearer firmado por el AS propio), contra el catálogo real del repo.

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const PUBLIC_URL = 'https://sdlc.test';
const SECRET = 'sec';

function token(overrides: Record<string, unknown> = {}, secret = SECRET): string {
  const nowS = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      iss: PUBLIC_URL,
      aud: 'sdlc-mcp',
      sub: 'dev@example.com',
      tenant_id: 't1',
      roles: ['developer'],
      workspaces: { demo: ['developer'] },
      iat: nowS,
      exp: nowS + 3600,
      ...overrides,
    },
    secret,
  );
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

let app: FastifyInstance;
let catalog: Catalog;

beforeAll(async () => {
  catalog = await Catalog.load(CATALOG_ROOT);
  app = Fastify();
  registerCatalogRoutes(app, {
    catalog,
    authenticate: createOAuthBearerAuth(
      { signingSecret: SECRET, publicUrl: PUBLIC_URL },
      { resolve: async () => 'x' },
    ),
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const get = (
  url: string,
  headers: Record<string, string> = { authorization: `Bearer ${token()}` },
) => app.inject({ method: 'GET', url, headers });

async function current(): Promise<{ digest: string; version: string }> {
  const res = await get('/catalog/current');
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('GET /catalog/current', () => {
  it('devuelve {digest, version} y el digest es el de whoami.catalog_digest', async () => {
    const body = await current();
    expect(Object.keys(body).sort()).toEqual(['digest', 'version']);
    expect(body.version).toBe(catalog.version);

    const whoami = await makeWhoamiTool(catalog).handler({}, testCtx());
    expect(whoami.data.catalog_digest).not.toBeNull();
    expect(body.digest).toBe(whoami.data.catalog_digest);
  });

  it('sin bearer, con firma inválida o vencido responde 401 en ambos endpoints', async () => {
    const { digest } = await current();
    const nowS = Math.floor(Date.now() / 1000);
    const malos: Array<Record<string, string>> = [
      {},
      { authorization: `Bearer ${token({}, 'otro-secreto')}` },
      { authorization: `Bearer ${token({ exp: nowS - 10 })}` },
      { authorization: 'Basic abc' },
    ];
    for (const headers of malos) {
      for (const url of ['/catalog/current', `/catalog/${digest}`, '/catalog/sha256:otro']) {
        const res = await get(url, headers);
        expect(res.statusCode, `${url} ${JSON.stringify(headers)}`).toBe(401);
        expect(res.json().ok).toBe(false);
        expect(res.json()).not.toHaveProperty('manifest');
      }
    }
    const res = await get('/catalog/current', {});
    expect(res.headers['www-authenticate']).toMatch(/resource_metadata/);
  });
});

describe('GET /catalog/:digest', () => {
  it('con el digest vigente responde 200 {manifest, files} y cada sha coincide con files[path]', async () => {
    const { digest, version } = await current();
    const res = await get(`/catalog/${digest}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as CatalogSnapshot;
    expect(Object.keys(body).sort()).toEqual(['files', 'manifest']);
    expect(body.manifest.schema).toBe(CATALOG_MANIFEST_SCHEMA);
    expect(body.manifest.schema).toBe('sdlc.catalog-manifest/v1');
    expect(body.manifest.digest).toBe(digest);
    expect(body.manifest.version).toBe(version);
    expect(body.manifest.entries.length).toBeGreaterThan(0);

    const paths = new Set<string>();
    for (const entry of body.manifest.entries) {
      expect(Object.keys(entry).sort()).toEqual([
        'id',
        'kind',
        'path',
        'sha256',
        'summary',
        'version',
      ]);
      expect(['role', 'phase', 'skill', 'template', 'agent']).toContain(entry.kind);
      expect(entry.id).not.toBe('');
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.summary.trim()).not.toBe('');
      const file = body.files[entry.path];
      expect(file, entry.path).toBeTypeOf('string');
      expect(sha256(file!), entry.path).toBe(entry.sha256);
      paths.add(entry.path);
    }
    // Ni un archivo sin entrada ni una entrada repetida.
    expect(Object.keys(body.files).sort()).toEqual([...paths].sort());
    expect(paths.size).toBe(body.manifest.entries.length);
  });

  it('sirve los mismos archivos que Catalog: skills, templates y prompts en sus rutas canónicas', async () => {
    const { digest } = await current();
    const body = (await get(`/catalog/${digest}`)).json() as CatalogSnapshot;
    const skill = await catalog.getSkill('skill-rfc-template');
    expect(body.files['skills/skill-rfc-template.md']).toContain(skill.markdown.trim());
    const template = await catalog.getTemplate('rfc-template');
    expect(body.files['templates/rfc-template.md']).toBe(template.content);
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    // El system prompt es rol + fase sin frontmatter: los dos archivos crudos lo contienen.
    for (const rel of ['roles/tech-lead/role.md', 'roles/tech-lead/phases/rfc-draft.md']) {
      const heading = /^# .+$/m.exec(body.files[rel]!.replace(/^---\n[\s\S]*?\n---\n/, ''))![0];
      expect(bundle.system_prompt, rel).toContain(heading);
    }
    const phase = body.manifest.entries.find(
      (e) => e.kind === 'phase' && e.id === 'tech-lead.rfc-draft',
    );
    expect(phase).toMatchObject({
      path: 'roles/tech-lead/phases/rfc-draft.md',
      version: bundle.version,
    });
  });

  it('con el vigente manda ETag = digest y Cache-Control inmutable; If-None-Match da 304', async () => {
    const { digest } = await current();
    const res = await get(`/catalog/${digest}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['etag']).toBe(`"${digest}"`);
    expect(res.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(CATALOG_CACHE_CONTROL).toBe('private, max-age=31536000, immutable');

    const again = await get(`/catalog/${digest}`, {
      authorization: `Bearer ${token()}`,
      'if-none-match': `"${digest}"`,
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
  });

  it('pedidos concurrentes reciben el mismo catálogo, armado una sola vez', async () => {
    const { digest } = await current();
    const responses = await Promise.all(Array.from({ length: 8 }, () => get(`/catalog/${digest}`)));
    for (const res of responses) expect(res.statusCode).toBe(200);
    expect(new Set(responses.map((r) => r.body)).size).toBe(1);
    expect(catalog.snapshot()).toBe(catalog.snapshot());
  });

  it('con un digest que no es el vigente responde 404, sin manifest ni headers de cache', async () => {
    const { digest } = await current();
    const otros = [
      `sha256:${'0'.repeat(64)}`,
      'sha256:900882cdcd19178a05c39ff6340e2e685e5c86187de173edcc267d9fa9b96743',
      digest.replace(/^sha256:/, ''),
      `${digest}0`,
      digest.toUpperCase(),
      'cualquier-cosa',
      `sha256:${'f'.repeat(90)}`,
    ];
    for (const d of otros) {
      const res = await get(`/catalog/${encodeURIComponent(d)}`);
      expect(res.statusCode, d).toBe(404);
      expect(res.json()).toMatchObject({ ok: false });
      expect(res.headers['etag']).toBeUndefined();
      expect(res.headers['cache-control']).toBeUndefined();
    }
  });
});

describe('summary por entrada del catálogo', () => {
  it('toda skill, template, fase y rol del catálogo real tiene summary no vacío', async () => {
    const { manifest } = await catalog.snapshot();
    const byKind = (k: string) => manifest.entries.filter((e) => e.kind === k);
    const roles = catalog.listRoles();
    expect(byKind('role')).toHaveLength(roles.length);
    expect(byKind('phase')).toHaveLength(roles.reduce((n, r) => n + r.phases.length, 0));
    expect(byKind('skill').length).toBeGreaterThan(0);
    expect(byKind('template').length).toBeGreaterThan(0);
    for (const entry of manifest.entries) {
      expect(entry.summary.trim(), `${entry.kind} ${entry.id}`).not.toBe('');
      // Una línea: es lo que viaja en el índice.
      expect(entry.summary, `${entry.kind} ${entry.id}`).not.toMatch(/\n/);
    }
    // Las skills y las fases toman el H1; los templates, el summary de catalog.yaml.
    expect(manifest.entries.find((e) => e.id === 'skill-rfc-template')?.summary).toBe(
      'Skill: Redacción de RFC',
    );
    expect(manifest.entries.find((e) => e.id === 'tech-lead.rfc-draft')?.summary).toBe(
      'Fase: Redacción del RFC',
    );
    expect(manifest.entries.find((e) => e.id === 'rfc-template')?.summary).toMatch(
      /^Esqueleto del RFC/,
    );
  });

  describe('con un catálogo de fixture', () => {
    const temps: string[] = [];
    afterAll(() => {
      for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    });

    function fixture(opts: { skillSummary?: string; skillBody: string; template: string }): string {
      const root = mkdtempSync(join(tmpdir(), 'sdlc-catalog-summary-'));
      temps.push(root);
      const write = (rel: string, content: string) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), content, 'utf8');
      };
      write(
        'catalog.yaml',
        [
          'schema: 1',
          'catalog_version: 1.0.0',
          'roles:',
          '  product-manager:',
          '    role_prompt: roles/pm/role.md',
          '    version: 1.0.0',
          '    summary: El PM del flujo',
          '    phases:',
          '      prd-draft:',
          '        path: roles/pm/phases/prd-draft.md',
          '        version: 1.0.0',
          '        skills: [skill-x]',
          '        templates: [tpl-x]',
          'skills:',
          '  skill-x:',
          '    path: skills/x.md',
          '    version: 1.0.0',
          ...(opts.skillSummary ? [`    summary: ${opts.skillSummary}`] : []),
          'templates:',
          '  tpl-x:',
          '    path: templates/x.md',
          '    version: 1.0.0',
          '',
        ].join('\n'),
      );
      write(
        'roles/pm/role.md',
        '---\nid: roles.product-manager\nversion: 1.0.0\n---\n\n# Rol: PM\n',
      );
      write(
        'roles/pm/phases/prd-draft.md',
        '---\nid: roles.product-manager.phases.prd-draft\nversion: 1.0.0\n# comentario: no es un H1\n---\n\nIntro.\n\n# Fase: Borrador ##\n',
      );
      write(
        'skills/x.md',
        `---\nid: skill-x\nversion: 1.0.0\ndescription: Hace X.\n---\n${opts.skillBody}`,
      );
      write('templates/x.md', opts.template);
      return root;
    }

    it('usa el summary de catalog.yaml si está, y si no el H1 del cuerpo (sin frontmatter)', async () => {
      const root = fixture({
        skillSummary: 'Resumen explícito',
        skillBody: '\n# Skill: X\n',
        template: '# Template C#\n\n## Sección\n',
      });
      const { manifest, files } = await (await Catalog.load(root)).snapshot();
      const by = Object.fromEntries(manifest.entries.map((e) => [`${e.kind}:${e.id}`, e]));
      expect(by['role:product-manager']?.summary).toBe('El PM del flujo');
      expect(by['phase:product-manager.prd-draft']?.summary).toBe('Fase: Borrador');
      expect(by['skill:skill-x']?.summary).toBe('Resumen explícito');
      expect(by['template:tpl-x']?.summary).toBe('Template C#');
      expect(by['skill:skill-x']?.path).toBe('skills/skill-x.md');
      expect(files['skills/skill-x.md']).toContain('# Skill: X');
      expect(manifest.digest).toBe(await (await Catalog.load(root)).contentDigest());
    });

    it('sin summary ni H1, el snapshot falla nombrando el archivo', async () => {
      const root = fixture({ skillBody: '\nSin título.\n', template: '# T\n' });
      await expect((await Catalog.load(root)).snapshot()).rejects.toThrow(/skills\/x\.md/);
    });

    it('un summary vacío en catalog.yaml no carga', async () => {
      const root = fixture({
        skillSummary: '"  "',
        skillBody: '\n# Skill: X\n',
        template: '# T\n',
      });
      await expect(Catalog.load(root)).rejects.toThrow();
    });
  });
});
