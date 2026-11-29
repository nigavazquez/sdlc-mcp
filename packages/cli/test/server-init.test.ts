import { mkdirSync, mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveLatestVersion, runServerInit, type Docker, type ServerInitDeps, type ServerPrompter } from '../src/server/init.js';
import { composeVersionOk, latestSemver, localPort, maskEnv, renderCompose } from '../src/server/files.js';

/**
 * Historia C3 (#78): `sdlc server init` en local. Seam: `runServerInit` con Docker,
 * fetch y prompter falsos y un directorio temporal como raíz de instancias. La
 * corrida contra Docker real está en el QA de la historia.
 */

const GOOGLE_SECRET = 'GOCSPX-supersecreto-1234abcd';

class FakeDocker implements Docker {
  calls: string[][] = [];
  constructor(
    private readonly version: string | null = '2.29.1',
    private readonly failOn?: string,
  ) {}
  async composeVersion() {
    return this.version ?? undefined;
  }
  async compose(_dir: string, args: string[]) {
    this.calls.push(args);
    if (this.failOn && args.includes(this.failOn)) return { code: 1, output: 'boom' };
    return { code: 0, output: '' };
  }
  async composeAuth() {
    return { code: 1, stdout: '' };
  }
}

function healthFetch(body: object = { ok: true, version: '0.0.1', setup: { oidc: true } }): typeof fetch {
  return (async (url: string | URL) => {
    if (String(url).endsWith('/health')) return new Response(JSON.stringify(body), { status: 200 });
    throw new Error(`fetch inesperado: ${String(url)}`);
  }) as typeof fetch;
}

function prompter(answers: Record<string, string>, confirm = true): ServerPrompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q, d) => {
      asked.push(q);
      return answers[q] ?? d ?? '';
    },
    secret: async (q) => {
      asked.push(q);
      return answers[q] ?? '';
    },
    confirm: async () => confirm,
  };
}

let home: string;
let lines: string[];
let seq: number;

function deps(over: Partial<ServerInitDeps> = {}): ServerInitDeps {
  return {
    home,
    flags: { name: 'nigav', publicUrl: 'http://localhost:3199', admins: ['Admin@Example.com'], version: '0.0.1' },
    prompter: prompter({ 'Google client id': 'cid.apps.googleusercontent.com', 'Google client secret': GOOGLE_SECRET }),
    docker: new FakeDocker(),
    fetch: healthFetch(),
    log: (l) => lines.push(l),
    random: () => `${String(++seq).padStart(2, '0')}${'f'.repeat(60)}ab${seq}`,
    sleep: async () => {},
    ...over,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-server-init-'));
  lines = [];
  seq = 0;
});

const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

describe('sdlc server init', () => {
  it('GIVEN compose v2.20+ y URL localhost WHEN init THEN deja el directorio 0700, archivos 0600, secretos generados y la instancia healthy', async () => {
    const docker = new FakeDocker();
    const code = await runServerInit(deps({ docker }));
    expect(code, lines.join('\n')).toBe(0);

    const dir = join(home, '.sdlc', 'servers', 'nigav');
    expect(mode(dir)).toBe('700');
    for (const f of ['compose.yml', '.env', 'state.json']) expect(mode(join(dir, f))).toBe('600');

    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.1');
    expect(env).toContain('SDLC_DIAGRAMS_IMAGE=ghcr.io/nigavazquez/sdlc-diagrams:0.0.1');
    expect(env).toContain('PUBLIC_URL=http://localhost:3199');
    expect(env).toContain('SDLC_PORT=3199');
    expect(env).toContain('SDLC_BIND=127.0.0.1');
    expect(env).not.toContain('COMPOSE_PROFILES');
    expect(existsSync(join(dir, 'Caddyfile'))).toBe(false);
    expect(env).toContain('ADMIN_EMAILS=admin@example.com');
    expect(env).toContain(`GOOGLE_CLIENT_SECRET=${GOOGLE_SECRET}`);
    const secrets = ['POSTGRES_PASSWORD', 'OAUTH_SIGNING_SECRET', 'ADMIN_SESSION_SECRET'].map(
      (k) => new RegExp(`^${k}=(\\S+)$`, 'm').exec(env)![1]!,
    );
    expect(new Set(secrets).size).toBe(3);

    expect(docker.calls).toEqual([
      ['pull', '--quiet'],
      ['--profile', 'migrate', 'run', '--rm', 'migrate'],
      ['up', '-d'],
    ]);
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    expect(state).toMatchObject({ version: 1, name: 'nigav', current: '0.0.1', public_url: 'http://localhost:3199' });
    expect(state.history).toEqual([expect.objectContaining({ op: 'init', to: '0.0.1', ok: true })]);
    expect(lines.join('\n')).toContain('healthy');
    expect(lines.join('\n')).toContain('npx @nigav/sdlc init --server http://localhost:3199');
  });

  it('muestra el diff de cada archivo, pide confirmación y nunca imprime un secreto completo', async () => {
    let confirmed = false;
    const p = prompter({ 'Google client id': 'cid', 'Google client secret': GOOGLE_SECRET });
    const code = await runServerInit(
      deps({ prompter: { ...p, confirm: async () => ((confirmed = true), true) } }),
    );
    expect(code).toBe(0);
    expect(confirmed).toBe(true);
    const out = lines.join('\n');
    expect(out).toContain('--- compose.yml (nuevo, 0600)');
    expect(out).toContain('--- .env (nuevo, 0600)');
    expect(out).toContain('+ SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.1');

    const env = readFileSync(join(home, '.sdlc', 'servers', 'nigav', '.env'), 'utf8');
    for (const k of ['POSTGRES_PASSWORD', 'OAUTH_SIGNING_SECRET', 'ADMIN_SESSION_SECRET', 'GOOGLE_CLIENT_SECRET']) {
      const value = new RegExp(`^${k}=(\\S+)$`, 'm').exec(env)![1]!;
      expect(out, k).not.toContain(value);
      expect(out).toContain(`+ ${k}=…${value.slice(-4)}`);
    }
  });

  it('si no confirma, no escribe nada ni toca docker', async () => {
    const docker = new FakeDocker();
    const code = await runServerInit(deps({ docker, prompter: prompter({}, false) }));
    expect(code).toBe(1);
    expect(existsSync(join(home, '.sdlc', 'servers', 'nigav'))).toBe(false);
    expect(docker.calls).toEqual([]);
  });

  it('se niega a crear el directorio dentro de un repo git', async () => {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const docker = new FakeDocker();
    const code = await runServerInit(deps({ docker, flags: { ...deps().flags, root: join(repo, 'servers') } }));
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/adentro de un repo git/);
    expect(existsSync(join(repo, 'servers'))).toBe(false);
    expect(docker.calls).toEqual([]);
  });

  it('si el directorio existe, propone upgrade y no toca nada', async () => {
    const dir = join(home, '.sdlc', 'servers', 'nigav');
    mkdirSync(dir, { recursive: true });
    const docker = new FakeDocker();
    const code = await runServerInit(deps({ docker }));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('sdlc server upgrade --name nigav');
    expect(existsSync(join(dir, '.env'))).toBe(false);
    expect(docker.calls).toEqual([]);
  });

  it('sin docker compose o con una versión menor a 2.20, falla antes de preguntar nada', async () => {
    for (const v of [null, '2.19.1', 'v1.29.2']) {
      lines = [];
      const p = prompter({});
      expect(await runServerInit(deps({ docker: new FakeDocker(v), prompter: p, flags: {} }))).toBe(1);
      expect(p.asked).toEqual([]);
    }
    expect(composeVersionOk('v2.20.0')).toBe(true);
    expect(composeVersionOk('2.29.7-desktop.1')).toBe(true);
    expect(composeVersionOk('3.0.0')).toBe(true);
  });

  it('rechaza una URL que no es localhost, un nombre inválido y admins vacíos o mal escritos', async () => {
    expect(await runServerInit(deps({ flags: { ...deps().flags, publicUrl: 'http://sdlc.example.com' } }))).toBe(1);
    expect(await runServerInit(deps({ flags: { ...deps().flags, name: 'Nigav Prod' } }))).toBe(1);
    expect(await runServerInit(deps({ flags: { ...deps().flags, admins: [' '] } }))).toBe(1);
    expect(await runServerInit(deps({ flags: { ...deps().flags, admins: ['no-es-email'] } }))).toBe(1);
    expect(existsSync(join(home, '.sdlc'))).toBe(false);
    expect(localPort('http://127.0.0.1:8080')).toBe(8080);
    expect(localPort('http://localhost:3100/x')).toBeUndefined();
  });

  it('si la instancia no llega a healthy, falla y lo deja en el historial', async () => {
    const unhealthy = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch;
    let t = 0;
    const code = await runServerInit(deps({ fetch: unhealthy, now: () => new Date(1_000_000 + (t += 10_000)), healthTimeoutMs: 60_000 }));
    expect(code).toBe(1);
    const state = JSON.parse(readFileSync(join(home, '.sdlc', 'servers', 'nigav', 'state.json'), 'utf8'));
    expect(state.history).toEqual([expect.objectContaining({ op: 'init', ok: false })]);
  });

  it('si falla un paso de docker, corta ahí', async () => {
    const docker = new FakeDocker('2.29.1', 'migrate');
    expect(await runServerInit(deps({ docker }))).toBe(1);
    expect(docker.calls.map((c) => c[0])).toEqual(['pull', '--profile']);
  });

  it('sin Google client id no pregunta el secreto y avisa que falta el login', async () => {
    const p = prompter({});
    const code = await runServerInit(deps({ prompter: p, fetch: healthFetch({ ok: true, version: '0.0.1', setup: { oidc: false } }) }));
    expect(code).toBe(0);
    expect(p.asked).not.toContain('Google client secret');
    expect(lines.join('\n')).toMatch(/Falta el login con Google/);
  });
});

describe('archivos y versión', () => {
  it('el compose no publica Postgres y el server sólo escucha en loopback', () => {
    const c = renderCompose('nigav');
    expect(c).toContain('name: sdlc-nigav');
    expect(c).toContain('"${SDLC_BIND:-127.0.0.1}:${SDLC_PORT:-3100}:3000"');
    const postgres = c.slice(c.indexOf('  postgres:'), c.indexOf('  migrate:'));
    expect(postgres).not.toContain('ports');
    expect(c).toContain('read_only: true');
    expect(c).toContain('no-new-privileges:true');
  });

  it('maskEnv tapa sólo los secretos, también los que van entre comillas', () => {
    const out = maskEnv("PUBLIC_URL=http://localhost:1\nPOSTGRES_PASSWORD=abcdef123456\nSECRET_GDRIVE_USER='{\"a\":\"xyz9\"}'");
    expect(out).toBe('PUBLIC_URL=http://localhost:1\nPOSTGRES_PASSWORD=…3456\nSECRET_GDRIVE_USER=…z9"}');
  });

  it('resuelve la última semver de GHCR con el token anónimo e ignora los tags de sha', async () => {
    const calls: string[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      calls.push(String(url));
      if (String(url).includes('/token')) return new Response(JSON.stringify({ token: 't0k' }));
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer t0k');
      return new Response(JSON.stringify({ tags: ['0.0.9', 'a'.repeat(40), '0.0.10', '0.1.0-rc.1'] }));
    }) as typeof fetch;
    expect(await resolveLatestVersion(f)).toBe('0.0.10');
    expect(calls[0]).toBe('https://ghcr.io/token?scope=repository:nigavazquez/sdlc-mcp:pull');
    expect(latestSemver([])).toBeUndefined();
  });
});
