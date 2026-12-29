import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { runDoctor, type DoctorDeps } from '../src/doctor/doctor.js';
import { dryRunGate } from '../src/doctor/dry-run.js';
import type { SettingsSource } from '../src/doctor/settings-audit.js';
import { runInit } from '../src/init/init.js';
import { installCatalog, parseManifest, writeCurrent } from '../src/catalog/store.js';
import { SAMPLE_FILES, snapshotOf } from './helpers/catalog-server.js';

// Historia #14 (épica #5). Seams: `runDoctor` sobre un repo instalado con `runInit` y el
// gate real (bundle), contra un server HTTP falso; y `dryRunGate` sobre el bundle.

let gateSource: string;
let gatePath: string;
let srv: Server;
let serverUrl: string;

beforeAll(async () => {
  gatePath = join(mkdtempSync(join(tmpdir(), 'sdlc-doctor-gate-')), 'gate.mjs');
  await buildGate(gatePath);
  gateSource = readFileSync(gatePath, 'utf8');
  srv = createServer((_req, res) => res.end('{}'));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => srv.close());

let repo: string;
let home: string;
let xdg: string;
let sources: SettingsSource[];
let localDigest: string;
/** Lo que responde `GET /catalog/current` en los tests (por defecto, el digest local). */
let catalogCurrent: () => Promise<Response>;

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-doctor-')));
  repo = join(base, 'repo');
  home = join(base, 'home');
  xdg = join(base, 'xdg');
  mkdirSync(repo);
  mkdirSync(join(home, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeServerCredential(
    serverUrl,
    {
      client_id: 'c',
      token_endpoint: `${serverUrl}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { XDG_CONFIG_HOME: xdg },
  );
  await runInit({
    cwd: repo,
    prompter: { ask: async () => '', confirm: async () => true },
    log: () => {},
    gateSource,
    login: async () => {},
    listWorkspaces: async () => ['demo'],
    flags: { server: serverUrl, workspace: 'demo', exclude: [], yes: true },
    env: { XDG_CONFIG_HOME: xdg },
  });
  const snap = snapshotOf(SAMPLE_FILES, '0.16.0');
  const manifest = parseManifest(snap.manifest)!;
  installCatalog(home, manifest, snap.files, new Date());
  writeCurrent(home, manifest.digest);
  localDigest = manifest.digest;
  catalogCurrent = async () => Response.json({ digest: localDigest, version: '0.16.0' });
  sources = [
    { label: 'usuario', path: join(home, '.claude', 'settings.json') },
    { label: 'proyecto', path: join(repo, '.claude', 'settings.json') },
    { label: 'local', path: join(repo, '.claude', 'settings.local.json') },
    { label: 'managed', path: join(home, 'managed-settings.json') },
  ];
});

/**
 * El stub HTTP vive en el proceso del test: bajo carga (CI, spawns sincrónicos del dry-run)
 * no contesta a tiempo y el doctor ve "server no responde". Por eso el well-known se
 * contesta acá, sin red, y el resto va al fetch del test.
 */
const withWellKnown =
  (inner: typeof fetch): typeof fetch =>
  async (url, init) =>
    new URL(String(url)).pathname === '/.well-known/oauth-authorization-server'
      ? Response.json({})
      : inner(url, init);

function deps(extra: Partial<DoctorDeps> = {}): DoctorDeps & { lines: string[] } {
  const lines: string[] = [];
  const { fetch: extraFetch, ...rest } = extra;
  return {
    cwd: repo,
    log: (l) => lines.push(l),
    bundledGate: gateSource,
    listWorkspaces: async () => ['demo'],
    env: { XDG_CONFIG_HOME: xdg },
    sources,
    home,
    fetch: withWellKnown(
      extraFetch ??
        (async (url) => {
          expect(String(url)).toBe(`${serverUrl}/catalog/current`);
          return catalogCurrent();
        }),
    ),
    lines,
    ...rest,
  };
}

describe('sdlc doctor', () => {
  it('en un repo sano pasan todos los chequeos y sale con 0', async () => {
    const d = deps();
    const out = await runDoctor(d);
    const names = out.checks.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'node',
        'versión del gate',
        'hooks',
        'server',
        'token',
        'membresía',
        'settings que anulan el gate',
        'hooks del catálogo',
        'catálogo local',
      ]),
    );
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.exitCode).toBe(0);
    expect(d.lines.at(-1)).toMatch(/Todo en orden/);
  });

  it.each([
    ['local', '.claude/settings.local.json'],
    ['managed', 'managed'],
  ])('disableAllHooks en el nivel %s se reporta y sale distinto de 0', async (_lvl, where) => {
    const path = where === 'managed' ? join(home, 'managed-settings.json') : join(repo, where);
    writeFileSync(path, JSON.stringify({ disableAllHooks: true }));
    const out = await runDoctor(deps());
    expect(out.exitCode).not.toBe(0);
    expect(out.checks.find((c) => c.name === 'settings que anulan el gate')?.detail).toMatch(
      /disableAllHooks/,
    );
  });

  it('un permiso del usuario que habilita editar archivos protegidos se reporta', async () => {
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Edit(.claude/**)', 'Bash(pnpm test)'] } }),
    );
    const out = await runDoctor(deps());
    expect(out.exitCode).toBe(1);
    const detail = out.checks.find((c) => c.name === 'settings que anulan el gate')!.detail;
    expect(detail).toMatch(/Edit\(\.claude\/\*\*\)/);
    expect(detail).not.toMatch(/pnpm test/);
  });

  it('con el matcher viejo y el server con otro nombre, avisa que el claim no deja lease (fix #407)', async () => {
    const settingsPath = join(repo, '.claude/settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.hooks.PostToolUse[0].matcher = 'mcp__sdlc__claim_story';
    writeFileSync(settingsPath, JSON.stringify(settings));
    const mcpPath = join(repo, '.mcp.json');
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
    mcp.mcpServers['sdlc-local'] = mcp.mcpServers.sdlc;
    delete mcp.mcpServers.sdlc;
    writeFileSync(mcpPath, JSON.stringify(mcp));

    const out = await runDoctor(deps());
    const check = out.checks.find((c) => c.name === 'claim del gate')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(/sdlc-local/);
    expect(check.detail).toMatch(/sdlc init/);
    expect(out.exitCode).toBe(1);
  });

  it('con el init de hoy el claim del gate cubre el server', async () => {
    const out = await runDoctor(deps());
    expect(out.checks.find((c) => c.name === 'claim del gate')?.ok).toBe(true);
  });

  it('sin los hooks del gate o con un gate distinto del del CLI falla', async () => {
    const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'));
    delete settings.hooks.PostToolUse;
    writeFileSync(join(repo, '.claude/settings.json'), JSON.stringify(settings));
    writeFileSync(join(repo, '.claude/hooks/sdlc-gate.mjs'), '// viejo');
    const out = await runDoctor(deps());
    expect(out.checks.find((c) => c.name === 'hooks')?.ok).toBe(false);
    expect(out.checks.find((c) => c.name === 'versión del gate')?.ok).toBe(false);
  });

  it('sin membresía al workspace del repo falla', async () => {
    const out = await runDoctor(deps({ listWorkspaces: async () => ['otro'] }));
    expect(out.checks.find((c) => c.name === 'membresía')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/otro/),
    });
  });

  it('un repo que apunta a un workspace unido lo marca y nombra el destino', async () => {
    let probed: { workspace?: string } | undefined;
    const out = await runDoctor(
      deps({
        listWorkspaces: async () => ['mi-org'],
        fetch: async (url, init) => {
          if (String(url) === `${serverUrl}/gate/v1/check`) {
            probed = JSON.parse(String(init?.body));
            return Response.json({
              ok: true,
              data: {
                valid: false,
                reason: 'workspace_merged',
                next_step: 'el repo apunta al workspace "demo", que se unió a "mi-org": corré `sdlc init --workspace mi-org` en este repo',
              },
            });
          }
          return catalogCurrent();
        },
      }),
    );
    expect(probed?.workspace).toBe('demo');
    const c = out.checks.find((x) => x.name === 'workspace unido');
    expect(c).toMatchObject({ ok: false, detail: expect.stringContaining('sdlc init --workspace mi-org') });
    expect(out.exitCode).not.toBe(0);
  });

  it('un workspace que no se unió no agrega el chequeo (server viejo o respuesta normal)', async () => {
    const out = await runDoctor(
      deps({
        fetch: async (url) =>
          String(url) === `${serverUrl}/gate/v1/check`
            ? Response.json({ ok: true, data: { valid: false, reason: 'no_lease', next_step: 'x' } })
            : catalogCurrent(),
      }),
    );
    expect(out.checks.some((x) => x.name === 'workspace unido')).toBe(false);
  });

  it('sin sesión con el server falla en token', async () => {
    const out = await runDoctor(deps({ env: { XDG_CONFIG_HOME: join(home, 'vacio') } }));
    expect(out.checks.find((c) => c.name === 'token')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/sdlc login/),
    });
  });

  it('con node < 20 falla', async () => {
    const out = await runDoctor(deps({ nodeVersion: '18.19.0' }));
    expect(out.checks.find((c) => c.name === 'node')?.ok).toBe(false);
  });
});

describe('sdlc doctor: catálogo local (historia #110, AC3)', () => {
  const check = (out: Awaited<ReturnType<typeof runDoctor>>, name: string) =>
    out.checks.find((c) => c.name === name)!;

  it('sin el SessionStart del catálogo lo avisa (no falla: sin catálogo sólo se gasta más)', async () => {
    const path = join(repo, '.claude/settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    delete settings.hooks.SessionStart;
    writeFileSync(path, JSON.stringify(settings));
    const d = deps();
    const out = await runDoctor(d);
    expect(check(out, 'hooks del catálogo')).toMatchObject({
      ok: false,
      advisory: true,
      detail: expect.stringMatching(/falta SessionStart.*sdlc init/),
    });
    expect(check(out, 'hooks')?.ok).toBe(true);
    expect(out.exitCode).toBe(0);
    expect(d.lines).toContainEqual(expect.stringMatching(/^! hooks del catálogo: falta/));
  });

  it('ya no exige el PreToolUse mcp__sdlc__.* (#131): con el init de hoy está todo ok', async () => {
    const out = await runDoctor(deps());
    expect(check(out, 'hooks del catálogo')).toMatchObject({ ok: true });
    expect(check(out, 'hook pre-sdlc retirado')).toBeUndefined();
  });

  it('si sigue instalado el pre-sdlc de un init anterior, lo avisa con el próximo paso (#131)', async () => {
    const path = join(repo, '.claude/settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    const sessionStart: string = settings.hooks.SessionStart[0].hooks[0].command;
    settings.hooks.PreToolUse.push({
      matcher: 'mcp__sdlc__.*',
      hooks: [{ type: 'command', command: sessionStart.replace(/ session-start$/, ' pre-sdlc'), timeout: 5 }],
    });
    writeFileSync(path, JSON.stringify(settings));
    const out = await runDoctor(deps());
    expect(check(out, 'hook pre-sdlc retirado')).toMatchObject({
      ok: false,
      advisory: true,
      detail: expect.stringMatching(/PreToolUse mcp__sdlc__\.\* \(pre-sdlc\).*auto mode.*sdlc init/),
    });
    expect(check(out, 'hooks del catálogo')?.ok).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it('el aviso del SessionStart no nombra el PreToolUse', async () => {
    const path = join(repo, '.claude/settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    delete settings.hooks.SessionStart;
    writeFileSync(path, JSON.stringify(settings));
    const detail = check(await runDoctor(deps()), 'hooks del catálogo').detail;
    expect(detail).not.toMatch(/PreToolUse/);
  });

  it('un digest local distinto del vigente se avisa con el próximo paso', async () => {
    catalogCurrent = async () =>
      Response.json({ digest: `sha256:${'a'.repeat(64)}`, version: '0.17.0' });
    const out = await runDoctor(deps());
    expect(check(out, 'catálogo local')).toMatchObject({
      ok: false,
      advisory: true,
      detail: expect.stringMatching(/vigente es sha256:aaaa.*sdlc catalog sync/),
    });
    expect(out.exitCode).toBe(0);
  });

  it('igual al vigente informa versión y archivos verificados', async () => {
    expect(check(await runDoctor(deps()), 'catálogo local')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/0\.16\.0, 4\/4 archivos verificados, igual al vigente/),
    });
  });

  it.each([
    ['sin red', async () => Promise.reject(new TypeError('fetch failed')), /no respondió/],
    ['server anterior', async () => new Response('{}', { status: 404 }), /no expone \/catalog/],
  ])('%s: avisa que no pudo comparar y no falla', async (_c, res, re) => {
    catalogCurrent = res as () => Promise<Response>;
    const out = await runDoctor(deps());
    expect(check(out, 'catálogo local')).toMatchObject({ ok: false, advisory: true });
    expect(check(out, 'catálogo local').detail).toMatch(re);
    expect(out.exitCode).toBe(0);
  });

  it('sin catálogo local lo dice y propone sdlc catalog sync', async () => {
    const out = await runDoctor(deps({ home: join(home, 'vacio') }));
    expect(check(out, 'catálogo local').detail).toMatch(/no hay catálogo local.*sdlc catalog sync/);
  });
});

describe('dry-run del gate', () => {
  it('Edit sin lease → deny, excluida → allow, commit sin lease → deny, server inaccesible → deny', () => {
    const cases = dryRunGate(gatePath);
    expect(cases.map((c) => [c.name, c.got])).toEqual([
      ['Edit sin lease', 'deny'],
      ['ruta excluida (CLAUDE.md)', 'allow'],
      ['commit sin lease', 'deny'],
      ['server inaccesible', 'deny'],
    ]);
    expect(cases.every((c) => c.ok)).toBe(true);
  });

  it('con lock_repro_tests suma el dry-run de la puerta: el repro commiteado se deniega', () => {
    const cases = dryRunGate(gatePath, [], { lockRepro: true });
    expect(cases.slice(4).map((c) => [c.name, c.got, c.ok])).toEqual([
      ['repro sin commitear se puede editar', 'deny', true],
      ['repro commiteado (lock_repro_tests)', 'deny', true],
    ]);
    expect(dryRunGate(gatePath).length).toBe(4);
  });

  it('un gate sin la puerta falla el dry-run del repro commiteado', () => {
    const noop = join(mkdtempSync(join(tmpdir(), 'sdlc-perm-')), 'gate.mjs');
    writeFileSync(noop, '');
    const failed = dryRunGate(noop, [], { lockRepro: true }).filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toContain('repro commiteado (lock_repro_tests)');
  });

  it('un gate que deja pasar todo falla el dry-run', () => {
    const permissive = join(mkdtempSync(join(tmpdir(), 'sdlc-perm-')), 'gate.mjs');
    writeFileSync(permissive, '');
    const cases = dryRunGate(permissive);
    expect(cases.filter((c) => !c.ok).map((c) => c.name)).toEqual([
      'Edit sin lease',
      'commit sin lease',
      'server inaccesible',
    ]);
  });
});

describe('sdlc doctor: ramas protegidas (RFC jira-y-flujo-configurable)', () => {
  const NAME = 'ramas protegidas';
  const withOrigin = () =>
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/backoffice.git'], { cwd: repo });
  const repoConfigFetch =
    (answer: () => Response): typeof fetch =>
    async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/catalog/current') return catalogCurrent();
      expect(u.pathname).toBe('/gate/repo-config');
      expect(u.searchParams.get('repo')).toBe('github.com/acme/backoffice');
      expect(u.searchParams.get('workspace')).toBe('demo');
      return answer();
    };
  const line = async (f: typeof fetch) => {
    const out = await runDoctor(deps({ fetch: f }));
    return { out, check: out.checks.find((c) => c.name === NAME) };
  };

  it('sin remote origin no consulta y no falla', async () => {
    const { out, check } = await line(async (u) => {
      expect(String(u)).toBe(`${serverUrl}/catalog/current`);
      return catalogCurrent();
    });
    expect(check).toMatchObject({ ok: true, advisory: true });
    expect(out.exitCode).toBe(0);
  });

  it('informa origen, modo de creación y si el repo figura en un component_map', async () => {
    withOrigin();
    const { out, check } = await line(
      repoConfigFetch(() =>
        Response.json({
          ok: true,
          data: { protected_branches: ['main'], in_component_map: true, origin: 'ticket', creation: 'external' },
        }),
      ),
    );
    expect(check).toMatchObject({ ok: true, advisory: true });
    expect(check?.detail).toMatch(/origen ticket, creación external, el repo figura en un component_map/);
    expect(out.exitCode).toBe(0);
  });

  it('muestra creación none tal como la devuelve el server para el repo (historias-sin-tickets)', async () => {
    withOrigin();
    const { check } = await line(
      repoConfigFetch(() =>
        Response.json({
          ok: true,
          data: { protected_branches: ['main'], in_component_map: true, origin: 'standard', creation: 'none' },
        }),
      ),
    );
    expect(check?.detail).toContain('creación none');
  });

  it('si el server protege ramas que el config no tiene, avisa que corra sdlc init', async () => {
    withOrigin();
    const { out, check } = await line(
      repoConfigFetch(() =>
        Response.json({
          ok: true,
          data: { protected_branches: ['main', 'release'], in_component_map: false, origin: 'standard', creation: 'managed' },
        }),
      ),
    );
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/no tiene release.*sdlc init.*no figura en ningún component_map/);
    expect(out.exitCode).toBe(0);
  });

  it('si el server no responde, el check sigue ahí como aviso con el motivo (no desaparece)', async () => {
    withOrigin();
    const out = await runDoctor({
      ...deps(),
      fetch: async (url) => {
        if (new URL(String(url)).pathname === '/.well-known/oauth-authorization-server') {
          throw new Error('timeout');
        }
        return catalogCurrent();
      },
    });
    expect(out.checks.find((c) => c.name === 'server')).toMatchObject({ ok: false });
    const check = out.checks.find((c) => c.name === NAME);
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/no se consultó \/gate\/repo-config \(el server no responde\)/);
    expect(out.exitCode).toBe(1);
  });

  it('si el well-known responde 500, el check sigue ahí como aviso', async () => {
    withOrigin();
    const out = await runDoctor({
      ...deps(),
      fetch: async (url) =>
        new URL(String(url)).pathname === '/.well-known/oauth-authorization-server'
          ? new Response('x', { status: 500 })
          : catalogCurrent(),
    });
    const check = out.checks.find((c) => c.name === NAME);
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/respondió 500/);
  });

  it('sin sesión vigente (token) el check sigue ahí como aviso', async () => {
    withOrigin();
    const out = await runDoctor(deps({ env: { XDG_CONFIG_HOME: join(repo, 'sin-credenciales') } }));
    expect(out.checks.find((c) => c.name === 'token')).toMatchObject({ ok: false });
    const check = out.checks.find((c) => c.name === NAME);
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/sin sesión vigente/);
  });

  it('un 404 del endpoint se toma como sin ramas extra: avisa y no falla', async () => {
    withOrigin();
    const { out, check } = await line(repoConfigFetch(() => new Response('nope', { status: 404 })));
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/no tiene \/gate\/repo-config.*sin ramas extra.*desconocidos/);
    expect(out.exitCode).toBe(0);
  });
});

describe('sdlc doctor: puertas del gate (#427)', () => {
  const NAME = 'puertas del gate';
  const CFG = join('.claude', 'sdlc', 'config.json');
  const base = { protected_branches: ['main'], in_component_map: true, origin: 'standard', creation: 'managed' };
  const gate = {
    protected_paths: [{ path: 'migrations/**', reason: 'No se editan' }],
    lock_repro_tests: true,
    release: { tag_patterns: ['cli-v*'] },
  };
  const answer =
    (data: Record<string, unknown>): typeof fetch =>
    async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/catalog/current') return catalogCurrent();
      return Response.json({ ok: true, data });
    };
  const setLocal = (extra: Record<string, unknown>) => {
    const p = join(repo, CFG);
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), ...extra }));
  };
  const line = async (f: typeof fetch) => {
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/backoffice.git'], { cwd: repo });
    const out = await runDoctor(deps({ fetch: f }));
    return { out, check: out.checks.find((c) => c.name === NAME) };
  };

  it('sin puertas en el server ni en el config no agrega ninguna línea', async () => {
    const { check } = await line(answer({ ...base, protected_paths: [], lock_repro_tests: false }));
    expect(check).toBeUndefined();
  });

  it('un server viejo (sin campos de puertas) se toma como apagado', async () => {
    const { check } = await line(answer(base));
    expect(check).toBeUndefined();
  });

  it('muestra las puertas activas cuando el config local coincide con el server', async () => {
    setLocal(gate);
    const { out, check } = await line(answer({ ...base, ...gate }));
    expect(check).toMatchObject({ ok: true, advisory: true });
    expect(check?.detail).toBe('rutas protegidas (1); tests del repro bloqueados; release cli-v*');
    expect(out.exitCode).toBe(0);
  });

  it('con el server caído las puertas del config siguen saliendo como aviso', async () => {
    setLocal(gate);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/backoffice.git'], { cwd: repo });
    const out = await runDoctor({
      ...deps(),
      fetch: async (url) => {
        if (new URL(String(url)).pathname === '/.well-known/oauth-authorization-server') {
          throw new Error('timeout');
        }
        return catalogCurrent();
      },
    });
    const check = out.checks.find((c) => c.name === NAME);
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/no se pudo comparar con el server/);
    expect(out.exitCode).toBe(1);
  });

  it('con el server caído y sin puertas locales igual sale como aviso, no con ✓', async () => {
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/backoffice.git'], { cwd: repo });
    const d = deps();
    const out = await runDoctor({
      ...d,
      fetch: async (url) => {
        if (new URL(String(url)).pathname === '/.well-known/oauth-authorization-server') {
          throw new Error('timeout');
        }
        return catalogCurrent();
      },
    });
    expect(out.checks.find((c) => c.name === NAME)).toMatchObject({ ok: false, advisory: true });
    expect(d.lines.some((l) => l.startsWith(`! ${NAME}:`))).toBe(true);
    expect(d.lines.some((l) => l.startsWith(`✓ ${NAME}`))).toBe(false);
    expect(out.exitCode).toBe(1);
  });

  it('con protected_paths en el config suma el dry-run "Edit en una ruta protegida → deny"', async () => {
    setLocal(gate);
    const { out } = await line(answer({ ...base, ...gate }));
    const dry = out.checks.find((c) => c.name.startsWith('dry-run: Edit en una ruta protegida'));
    expect(dry).toMatchObject({ ok: true });
    expect(dry?.name).toContain('migrations/**');
  });

  it('una regla con glob inválido se avisa, no tumba el doctor y no entra al dry-run', async () => {
    const bad = { ...gate, protected_paths: [{ path: 'a[z-a]', reason: 'x' }, ...gate.protected_paths] };
    setLocal(bad);
    const { out } = await line(answer({ ...base, ...bad }));
    const warn = out.checks.find((c) => c.name === 'protected_paths');
    expect(warn).toMatchObject({ ok: false, advisory: true });
    expect(warn?.detail).toMatch(/regla inválida.*a\[z-a\]/);
    expect(out.checks.some((c) => c.name.includes('a[z-a]'))).toBe(false);
    expect(out.checks.find((c) => c.name.startsWith('dry-run: Edit en una ruta protegida'))).toMatchObject({ ok: true });
  });

  it('sin protected_paths no hay dry-run de ruta protegida', async () => {
    const { out } = await line(answer({ ...base, protected_paths: [], lock_repro_tests: false }));
    expect(out.checks.some((c) => c.name.includes('ruta protegida'))).toBe(false);
  });

  it('si el server tiene puertas que el config no, avisa que corra sdlc init y no falla', async () => {
    const { out, check } = await line(answer({ ...base, ...gate }));
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/el server tiene rutas protegidas \(1\).*config local tiene las puertas apagadas.*sdlc init/);
    expect(out.exitCode).toBe(0);
  });

  it('si el server apagó una puerta que el config todavía tiene, también avisa', async () => {
    setLocal(gate);
    const { check } = await line(answer({ ...base, protected_paths: [], lock_repro_tests: false }));
    expect(check).toMatchObject({ ok: false, advisory: true });
    expect(check?.detail).toMatch(/el server tiene las puertas apagadas.*config local tiene rutas protegidas/);
  });
});
