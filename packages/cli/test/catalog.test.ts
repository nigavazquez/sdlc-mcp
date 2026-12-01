import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCatalogCommand } from '../src/catalog/command.js';
import { runSessionStart } from '../src/catalog/session-start.js';
import {
  catalogRoot,
  digestDir,
  localCatalogClaim,
  readVerified,
  sdlcHome,
} from '../src/catalog/store.js';
import { CatalogSyncError, syncCatalog } from '../src/catalog/sync.js';
import { LoginRequiredError } from '../src/token.js';
import {
  SAMPLE_FILES,
  TOKEN,
  startCatalogServer,
  type FakeCatalogServer,
} from './helpers/catalog-server.js';

// Historia #109 (épica #105). Seams: `syncCatalog` (lo que hace `sdlc catalog sync`)
// contra un server HTTP de prueba con los endpoints de #108, `localCatalogClaim` (lo que
// el SessionStart declara con PUT /catalog/claim) y `runSessionStart` (el hook SessionStart).

let home: string;
let server: FakeCatalogServer;
const getToken = async () => TOKEN;
const sync = (extra: Partial<Parameters<typeof syncCatalog>[0]> = {}) =>
  syncCatalog({ serverUrl: server.url, home, getToken, ...extra });
const mode = (p: string) => statSync(p).mode & 0o777;
const dir = () => digestDir(home, server.digest);

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-home-'));
  server = await startCatalogServer();
});

afterEach(async () => {
  await server.close();
});

describe('sdlc catalog sync (AC1)', () => {
  it('deja manifest.json, todos los archivos, current y la raíz en 0700', async () => {
    const r = await sync();
    expect(r).toMatchObject({ digest: server.digest, downloaded: true, failed: [] });
    expect(r.verified).toBe(Object.keys(SAMPLE_FILES).length);

    const d = dir();
    expect(d).toBe(join(home, '.@nigav-sdlc-mcp', 'catalog', server.digest.slice(7)));
    for (const [path, content] of Object.entries(SAMPLE_FILES)) {
      expect(readFileSync(join(d, path), 'utf8')).toBe(content);
    }
    const manifest = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({
      schema: 'sdlc.catalog-manifest/v1',
      digest: server.digest,
      version: '0.14.1',
    });
    expect(Date.parse(manifest.synced_at)).not.toBeNaN();
    expect(manifest.entries).toHaveLength(4);
    expect(readFileSync(join(catalogRoot(home), 'current'), 'utf8').trim()).toBe(server.digest);
    expect(mode(sdlcHome(home))).toBe(0o700);
    expect(mode(catalogRoot(home))).toBe(0o700);
    expect(mode(d)).toBe(0o700);
  });

  it('con una raíz que ya existía con permisos abiertos la deja en 0700', async () => {
    mkdirSync(sdlcHome(home), { mode: 0o755 });
    await sync();
    expect(mode(sdlcHome(home))).toBe(0o700);
  });

  it('una segunda corrida con el mismo digest no vuelve a descargar', async () => {
    await sync();
    const r = await sync();
    expect(r).toMatchObject({ downloaded: false, failed: [], verified: 4 });
    expect(server.downloads).toBe(1);
    expect(server.requests.filter((q) => q === 'GET /catalog/current')).toHaveLength(2);
  });

  it('si el server publica otro digest, lo baja y mueve current', async () => {
    await sync();
    const before = server.digest;
    server.publish({ ...SAMPLE_FILES, 'skills/nueva.md': '# Nueva\n' }, '0.15.0');
    const r = await sync();
    expect(r).toMatchObject({ downloaded: true, version: '0.15.0' });
    expect(server.downloads).toBe(2);
    expect(readFileSync(join(catalogRoot(home), 'current'), 'utf8').trim()).toBe(server.digest);
    expect(existsSync(join(dir(), 'skills/nueva.md'))).toBe(true);
    // La carpeta anterior queda: una sesión abierta puede seguir leyéndola.
    expect(existsSync(digestDir(home, before))).toBe(true);
  });

  it('el comando imprime el resultado y sale con 0', async () => {
    const lines: string[] = [];
    const code = await runCatalogCommand({
      cwd: home,
      args: ['sync', '--server', server.url],
      log: (l) => lines.push(l),
      home,
      getToken,
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toMatch(/Descargado: catálogo 0\.14\.1/);
    expect(lines.join('\n')).toMatch(/4 archivos verificados/);
    // Historia #131: también declara el catálogo, como el SessionStart.
    expect(server.claims).toEqual([{ digest: server.digest, have: localCatalogClaim(home)!.have }]);
    expect(lines.join('\n')).toMatch(/Declarado en el server: 4 archivos/);
  });

  it('si el claim falla, sync avisa y sale con 0 igual (#131)', async () => {
    server.claimStatus = 503;
    const lines: string[] = [];
    const code = await runCatalogCommand({
      cwd: home,
      args: ['sync', '--server', server.url],
      log: (l) => lines.push(l),
      home,
      getToken,
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toMatch(/No se pudo declarar el catálogo.*503/);
  });

  it('sin token válido es LoginRequiredError; un server viejo sin /catalog es un error claro', async () => {
    await expect(sync({ getToken: async () => 'otro' })).rejects.toBeInstanceOf(LoginRequiredError);
    await expect(sync({ fetch: async () => new Response('{}', { status: 404 }) })).rejects.toThrow(
      /no expone \/catalog/,
    );
    expect(existsSync(join(catalogRoot(home), 'current'))).toBe(false);
  });
});

describe('archivo alterado y --force (AC2)', () => {
  it('un archivo alterado no figura en .verified ni se declara; --force lo vuelve a bajar', async () => {
    await sync();
    const altered = join(dir(), 'skills/skill-qa-plan.md');
    writeFileSync(altered, '# QA plan\n\nOtro contenido.\n');

    // Sin re-sync, ya no se declara (mtime posterior a .verified).
    const future = new Date(Date.now() + 5_000);
    utimesSync(altered, future, future);
    const claim = localCatalogClaim(home)!;
    expect(claim.have).toHaveLength(3);

    // Un sync sin --force verifica, lo saca de .verified y no descarga.
    const r = await sync();
    expect(r).toMatchObject({ downloaded: false, failed: ['skills/skill-qa-plan.md'] });
    const verified = readVerified(home, server.digest)!;
    expect(verified.files.map((f) => f.path)).not.toContain('skills/skill-qa-plan.md');
    expect(verified.files).toHaveLength(3);

    const lines: string[] = [];
    const code = await runCatalogCommand({
      cwd: home,
      args: ['sync', '--server', server.url],
      log: (l) => lines.push(l),
      home,
      getToken,
    });
    expect(code).toBe(2);
    expect(lines.join('\n')).toMatch(/--force/);

    // --force lo vuelve a bajar y queda verificado de nuevo.
    const forced = await sync({ force: true });
    expect(forced).toMatchObject({ downloaded: true, failed: [], verified: 4 });
    expect(server.downloads).toBe(2);
    expect(readFileSync(altered, 'utf8')).toBe(SAMPLE_FILES['skills/skill-qa-plan.md']);
    expect(readVerified(home, server.digest)!.files).toHaveLength(4);
    expect(localCatalogClaim(home)!.have).toHaveLength(4);
  });

  it('un archivo borrado tampoco se declara', async () => {
    await sync();
    rmSync(join(dir(), 'templates/rfc-template.md'));
    expect(localCatalogClaim(home)!.have).toHaveLength(3);
    expect((await sync()).failed).toEqual(['templates/rfc-template.md']);
  });
});

describe('malformados y escritura atómica (AC4)', () => {
  it('un manifest.json malformado es catálogo ausente: no hay claim y el sync lo vuelve a bajar', async () => {
    await sync();
    writeFileSync(join(dir(), 'manifest.json'), '{ esto no es json');
    expect(localCatalogClaim(home)).toBeUndefined();
    const r = await sync();
    expect(r).toMatchObject({ downloaded: true, failed: [] });
    expect(localCatalogClaim(home)!.have).toHaveLength(4);
  });

  it('un manifest.json con forma inesperada (JSON válido) también es ausente', async () => {
    await sync();
    writeFileSync(join(dir(), 'manifest.json'), JSON.stringify({ schema: 'otro', entries: 3 }));
    expect(localCatalogClaim(home)).toBeUndefined();
    expect((await sync()).downloaded).toBe(true);
  });

  it('un .verified malformado no se usa (sin crash) y el sync lo regenera sin descargar', async () => {
    await sync();
    for (const bad of ['no json', '{"schema":"sdlc.catalog-verified/v1","files":"x"}', '[]']) {
      writeFileSync(join(dir(), '.verified'), bad);
      expect(readVerified(home, server.digest)).toBeUndefined();
      expect(localCatalogClaim(home)).toBeUndefined();
    }
    const r = await sync();
    expect(r).toMatchObject({ downloaded: false, verified: 4 });
    expect(localCatalogClaim(home)!.have).toHaveLength(4);
  });

  it('un current que no es un digest es catálogo ausente', async () => {
    await sync();
    writeFileSync(join(catalogRoot(home), 'current'), 'basura\n');
    expect(localCatalogClaim(home)).toBeUndefined();
    expect((await sync()).downloaded).toBe(false);
    expect(localCatalogClaim(home)!.digest).toBe(server.digest);
  });

  it('una descarga que no verifica no escribe nada y deja el catálogo anterior intacto', async () => {
    await sync();
    const previous = server.digest;
    server.publish({ ...SAMPLE_FILES, 'skills/nueva.md': '# Nueva\n' }, '0.15.0');
    server.tamper = (body) => {
      body.files['skills/nueva.md'] = '# Adulterada\n';
      return body;
    };
    await expect(sync()).rejects.toBeInstanceOf(CatalogSyncError);
    expect(existsSync(dir())).toBe(false);
    expect(readFileSync(join(catalogRoot(home), 'current'), 'utf8').trim()).toBe(previous);
    expect(localCatalogClaim(home)!.digest).toBe(previous);
    // Ni temporales ni carpetas a medias.
    expect(readdirSync(catalogRoot(home)).sort()).toEqual(['current', previous.slice(7)].sort());
  });

  it('rechaza rutas que salen de la carpeta del digest', async () => {
    server.tamper = (body) => {
      const b = body as { manifest: { entries: Array<{ path: string }> } };
      b.manifest.entries[0]!.path = '../../escape.md';
      return b;
    };
    await expect(sync()).rejects.toThrow(/manifest inválido/);
    expect(existsSync(join(home, '.@nigav-sdlc-mcp', 'escape.md'))).toBe(false);
  });

  it('--force sobre un catálogo existente lo reemplaza entero, sin temporales ni restos', async () => {
    await sync();
    writeFileSync(join(dir(), 'skills/basura.md'), 'no está en el manifest');
    await sync({ force: true });
    expect(existsSync(join(dir(), 'skills/basura.md'))).toBe(false);
    expect(readdirSync(catalogRoot(home)).filter((n) => n.startsWith('.'))).toEqual([]);
    expect(readdirSync(dir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('bordes', () => {
  it('un catálogo sin entradas se instala igual (carpeta con manifest y .verified vacío)', async () => {
    server.publish({}, '0.0.0');
    const r = await sync();
    expect(r).toMatchObject({ downloaded: true, verified: 0, failed: [] });
    expect(localCatalogClaim(home)).toMatchObject({ digest: server.digest, have: [] });
  });

  it('dos syncs a la vez (dos sesiones) terminan con un catálogo válido y sin restos', async () => {
    const [a, b] = await Promise.all([sync(), sync()]);
    expect(a.digest).toBe(b.digest);
    expect(localCatalogClaim(home)!.have).toHaveLength(4);
    expect(readdirSync(catalogRoot(home)).sort()).toEqual(
      ['current', server.digest.slice(7)].sort(),
    );
    expect((await sync()).downloaded).toBe(false);
  });
});

describe('hook SessionStart (AC3)', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'sdlc-proj-'));
    mkdirSync(join(project, '.claude', 'sdlc'), { recursive: true });
    writeConfig(server.url);
  });
  const writeConfig = (url: string) =>
    writeFileSync(
      join(project, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: url,
        workspace: 'demo',
        default_branch: 'main',
        exclude: [],
      }),
    );

  it('sincroniza si el digest cambió, regenera .verified y no imprime nada', async () => {
    expect(await runSessionStart({ projectDir: project, home, getToken })).toBe('');
    expect(server.downloads).toBe(1);
    server.publish({ ...SAMPLE_FILES, 'skills/nueva.md': '# Nueva\n' }, '0.15.0');
    expect(await runSessionStart({ projectDir: project, home, getToken })).toBe('');
    expect(server.downloads).toBe(2);
    expect(localCatalogClaim(home)).toMatchObject({ digest: server.digest });
    expect(localCatalogClaim(home)!.have).toHaveLength(5);
    // Mismo digest: no baja.
    await runSessionStart({ projectDir: project, home, getToken });
    expect(server.downloads).toBe(2);
  });

  it('sin red avisa, la sesión sigue con la última versión local y .verified se regenera', async () => {
    await runSessionStart({ projectDir: project, home, getToken });
    const digest = server.digest;
    writeFileSync(join(dir(), '.verified'), 'roto');
    await server.close();
    const out = await runSessionStart({ projectDir: project, home, getToken, timeoutMs: 1000 });
    const msg = JSON.parse(out).systemMessage as string;
    expect(msg).toMatch(/^sdlc: no se pudo sincronizar el catálogo/);
    expect(msg).toMatch(/catálogo local 0\.14\.1 \(4 archivos verificados\)/);
    expect(localCatalogClaim(home)).toMatchObject({ digest });
    expect(localCatalogClaim(home)!.have).toHaveLength(4);
    server = await startCatalogServer(); // para el afterEach
  });

  it('sin red y sin catálogo local avisa que el server va a mandar todo', async () => {
    writeConfig('http://127.0.0.1:9');
    const out = await runSessionStart({ projectDir: project, home, getToken, timeoutMs: 1000 });
    expect(JSON.parse(out).systemMessage).toMatch(/No hay catálogo local/);
  });

  it('sin sesión (login vencido) también avisa y no falla', async () => {
    const out = await runSessionStart({
      projectDir: project,
      home,
      getToken: async () => {
        throw new LoginRequiredError(server.url, 'no hay sesión');
      },
    });
    expect(JSON.parse(out).systemMessage).toMatch(/sdlc login/);
  });

  it('con archivos alterados avisa que corras --force', async () => {
    await runSessionStart({ projectDir: project, home, getToken });
    writeFileSync(join(dir(), 'skills/skill-qa-plan.md'), 'x');
    const out = await runSessionStart({ projectDir: project, home, getToken });
    expect(JSON.parse(out).systemMessage).toMatch(/sdlc catalog sync --force/);
  });

  it('después de sincronizar declara el catálogo con PUT /catalog/claim (historia #131)', async () => {
    expect(await runSessionStart({ projectDir: project, home, getToken })).toBe('');
    expect(server.requests.at(-1)).toBe('PUT /catalog/claim');
    expect(server.claims).toEqual([
      { digest: server.digest, have: localCatalogClaim(home)!.have },
    ]);
    expect(server.claims[0]!.have).toHaveLength(4);
  });

  it('un archivo alterado no entra en el claim', async () => {
    await runSessionStart({ projectDir: project, home, getToken });
    writeFileSync(join(dir(), 'skills/skill-qa-plan.md'), 'x');
    await runSessionStart({ projectDir: project, home, getToken });
    expect(server.claims.at(-1)!.have).toHaveLength(3);
  });

  it('si el claim falla avisa y la sesión sigue (el server manda el contenido completo)', async () => {
    server.claimStatus = 500;
    const out = await runSessionStart({ projectDir: project, home, getToken });
    const msg = JSON.parse(out).systemMessage as string;
    expect(msg).toMatch(/^sdlc: no se pudo declarar el catálogo/);
    expect(msg).toMatch(/respondió 500/);
    expect(msg).toMatch(/contenido completo/);
    // El sync sí quedó hecho.
    expect(localCatalogClaim(home)).toMatchObject({ digest: server.digest });
  });

  it('un server anterior a #131 (404 en el claim) se avisa con el motivo', async () => {
    server.claimStatus = 404;
    const out = await runSessionStart({ projectDir: project, home, getToken });
    expect(JSON.parse(out).systemMessage).toMatch(/no expone PUT \/catalog\/claim/);
  });

  it('el claim respeta el timeout: un server colgado no traba la sesión', async () => {
    server.claimDelayMs = 3_000;
    const t0 = Date.now();
    const out = await runSessionStart({ projectDir: project, home, getToken, timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(JSON.parse(out).systemMessage).toMatch(/no se pudo declarar el catálogo.*TimeoutError/);
  });

  it('sin red no intenta el claim', async () => {
    writeConfig('http://127.0.0.1:9');
    await runSessionStart({ projectDir: project, home, getToken, timeoutMs: 1000 });
    expect(server.claims).toEqual([]);
  });

  it('sin config del repo avisa y no falla', async () => {
    const out = await runSessionStart({ projectDir: home, home, getToken });
    expect(JSON.parse(out).systemMessage).toMatch(/config del repo/);
  });
});
