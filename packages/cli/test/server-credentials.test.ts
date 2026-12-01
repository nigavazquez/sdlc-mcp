import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { runServerInit, type Docker, type ServerInitDeps, type ServerPrompter } from '../src/server/init.js';
import {
  DRIVE_AUTH_PORT,
  driveStep,
  githubStep,
  googleStep,
  runServerCredentials,
  setEnvKeys,
  type StepContext,
} from '../src/server/credentials.js';
import { renderCompose, urlPlan } from '../src/server/files.js';

/**
 * Historia C4 (#79): credenciales guiadas (Google, Drive, GitHub) y https con Caddy.
 * Seams: los pasos (`googleStep`, `driveStep`, `githubStep`), `runServerInit` y
 * `runServerCredentials` con Docker, fetch y prompter falsos.
 */

const DRIVE_CRED = { type: 'authorized_user', client_id: 'dcid', client_secret: 'dsec', refresh_token: '1//refresh-token-muy-secreto-9z9z' };
const GH_TOKEN = 'github_pat_11ABCDEFG_tokenmuysecreto0000xyzw';

class FakeDocker implements Docker {
  calls: string[][] = [];
  auth: { args: string[]; env: Record<string, string> }[] = [];
  constructor(private readonly authOut: { code: number; stdout: string } = { code: 0, stdout: JSON.stringify(DRIVE_CRED) }) {}
  async composeVersion() {
    return '2.29.1';
  }
  async compose(_dir: string, args: string[]) {
    this.calls.push(args);
    return { code: 0, output: '' };
  }
  async composeAuth(_dir: string, args: string[], env: Record<string, string>) {
    this.auth.push({ args, env });
    return this.authOut;
  }
}

function prompter(answers: Record<string, string>, confirm = true): ServerPrompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q, d) => (asked.push(q), answers[q] ?? d ?? ''),
    secret: async (q) => (asked.push(q), answers[q] ?? ''),
    confirm: async () => confirm,
  };
}

function ghFetch(status = 200): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true, version: '0.0.1', setup: { oidc: true } }));
    if (u === 'https://api.github.com/user') {
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${GH_TOKEN}`);
      return new Response(JSON.stringify({ login: 'nigav-bot' }), { status });
    }
    throw new Error(`fetch inesperado ${u}`);
  }) as typeof fetch;
}

let home: string;
let lines: string[];
const out = () => lines.join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-server-cred-'));
  lines = [];
});

function initDeps(over: Partial<ServerInitDeps> = {}): ServerInitDeps {
  return {
    home,
    flags: { name: 'nigav', publicUrl: 'http://localhost:3199', admins: ['admin@example.com'], version: '0.0.1' },
    prompter: prompter({}),
    docker: new FakeDocker(),
    fetch: ghFetch(),
    log: (l) => lines.push(l),
    sleep: async () => {},
    ...over,
  };
}

const ctx = (over: Partial<StepContext> = {}): StepContext => ({
  dir: '/tmp/x',
  publicUrl: 'https://sdlc.example.com',
  prompter: prompter({}),
  docker: new FakeDocker(),
  fetch: ghFetch(),
  log: (l) => lines.push(l),
  ...over,
});

describe('pasos guiados', () => {
  it('Google: imprime el redirect URI exacto y se puede saltear', async () => {
    expect(await googleStep(ctx())).toBeNull();
    expect(out()).toContain('       https://sdlc.example.com/oauth/callback');
    expect(out()).toContain('sdlc server credentials google');

    lines = [];
    const r = await googleStep(ctx({ prompter: prompter({ 'Google client id': 'cid', 'Google client secret': 'GOCSPX-abcdef1234' }) }));
    expect(r).toEqual({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'GOCSPX-abcdef1234' });
    expect(out()).not.toContain('GOCSPX-abcdef1234');
    expect(out()).toContain('…1234');
  });

  it('Drive: scope drive.file, corre el script de la imagen con los secretos por entorno y guarda la credencial', async () => {
    const docker = new FakeDocker();
    const r = await driveStep(ctx({ docker, prompter: prompter({ 'Client id de escritorio para Drive': 'dcid', 'Client secret de Drive': 'dsec-super' }) }));
    expect(r).toEqual({ SECRET_GDRIVE_USER: JSON.stringify(DRIVE_CRED) });
    expect(out()).toContain('drive.file');
    expect(out()).toContain('aws-sm://gdrive-user');
    const { args, env } = docker.auth[0]!;
    expect(args).toEqual(expect.arrayContaining(['run', '--rm', `127.0.0.1:${DRIVE_AUTH_PORT}:${DRIVE_AUTH_PORT}`, 'GOOGLE_DRIVE_CLIENT_SECRET', 'dist/scripts/google-drive-auth.js', '-']));
    // El secreto viaja por el entorno del proceso, nunca en la línea de comandos.
    expect(args.join(' ')).not.toContain('dsec-super');
    expect(env).toEqual({ GOOGLE_DRIVE_CLIENT_ID: 'dcid', GOOGLE_DRIVE_CLIENT_SECRET: 'dsec-super' });
    expect(out()).not.toContain(DRIVE_CRED.refresh_token);
  });

  it('Drive: si el script falla o no devuelve un authorized_user, no guarda nada', async () => {
    const answers = { 'Client id de escritorio para Drive': 'dcid', 'Client secret de Drive': 'dsec' };
    for (const res of [{ code: 1, stdout: '' }, { code: 0, stdout: 'no json' }, { code: 0, stdout: '{"type":"service_account"}' }]) {
      expect(await driveStep(ctx({ docker: new FakeDocker(res), prompter: prompter(answers) }))).toBeNull();
    }
    expect(await driveStep(ctx())).toBeNull();
  });

  it('GitHub: pide un PAT fine-grained con Issues y Pull requests de lectura y escritura, y lo valida', async () => {
    const r = await githubStep(ctx({ prompter: prompter({ 'Token de GitHub': GH_TOKEN }) }));
    expect(r).toEqual({ SECRET_GITHUB_TOKEN: GH_TOKEN });
    expect(out()).toContain('fine-grained');
    expect(out()).toContain('Issues → Read and write; Pull requests → Read and write');
    expect(out()).toContain('nigav-bot');
    expect(out()).not.toContain(GH_TOKEN);

    expect(await githubStep(ctx({ prompter: prompter({ 'Token de GitHub': GH_TOKEN }), fetch: ghFetch(401) }))).toBeNull();
    expect(await githubStep(ctx())).toBeNull();
  });

  it('setEnvKeys reemplaza la clave y agrega las nuevas sin tocar el resto', () => {
    const env = '# c\nA=1\nB=2\n';
    expect(setEnvKeys(env, { B: 'x y', C: '3' })).toBe("# c\nA=1\nB='x y'\nC=3\n");
  });
});

describe('init con credenciales', () => {
  it('con las tres credenciales: quedan en el .env (0600), el server se recrea y nada secreto se imprime', async () => {
    const docker = new FakeDocker();
    const p = prompter({
      'Google client id': 'cid',
      'Google client secret': 'GOCSPX-zzzz9999',
      'Client id de escritorio para Drive': 'dcid',
      'Client secret de Drive': 'dsec',
      'Token de GitHub': GH_TOKEN,
    });
    expect(await runServerInit(initDeps({ docker, prompter: p }))).toBe(0);
    const envPath = join(home, '.sdlc', 'servers', 'nigav', '.env');
    const env = readFileSync(envPath, 'utf8');
    expect((statSync(envPath).mode & 0o777).toString(8)).toBe('600');
    expect(env).toContain('GOOGLE_CLIENT_SECRET=GOCSPX-zzzz9999');
    expect(env).toContain(`SECRET_GITHUB_TOKEN=${GH_TOKEN}`);
    expect(env).toContain(`SECRET_GDRIVE_USER='${JSON.stringify(DRIVE_CRED)}'`);
    expect(docker.calls.at(-1)).toEqual(['up', '-d', '--force-recreate', '--no-deps', 'server']);
    for (const s of ['GOCSPX-zzzz9999', GH_TOKEN, DRIVE_CRED.refresh_token, 'dsec']) expect(out()).not.toContain(s);
  });

  it('salteando todo, no recrea el server', async () => {
    const docker = new FakeDocker();
    expect(await runServerInit(initDeps({ docker }))).toBe(0);
    expect(docker.calls.map((c) => c.join(' '))).not.toContain('up -d --force-recreate --no-deps server');
  });
});

describe('https y --insecure', () => {
  it('con https: Caddyfile 0600, profile tls y el dominio y el email de ACME en el .env', async () => {
    const code = await runServerInit(initDeps({ flags: { ...initDeps().flags, publicUrl: 'https://sdlc.example.com', yes: true } }));
    expect(code, out()).toBe(0);
    const dir = join(home, '.sdlc', 'servers', 'nigav');
    expect((statSync(join(dir, 'Caddyfile')).mode & 0o777).toString(8)).toBe('600');
    expect(readFileSync(join(dir, 'Caddyfile'), 'utf8')).toContain('reverse_proxy server:3000');
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain('COMPOSE_PROFILES=tls');
    expect(env).toContain('SDLC_DOMAIN=sdlc.example.com');
    expect(env).toContain('SDLC_TLS_EMAIL=admin@example.com');
    expect(env).toContain('SDLC_BIND=127.0.0.1');
    expect(env).toContain('PUBLIC_URL=https://sdlc.example.com');
    expect(out()).toContain('DNS de sdlc.example.com');

    const compose = renderCompose('nigav');
    const caddy = compose.slice(compose.indexOf('  caddy:'));
    expect(caddy).toContain('profiles: ["tls"]');
    expect(caddy).toContain('"443:443"');
    expect(caddy).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro');
  });

  it('con una URL pública sin https no sigue sin --insecure, y con --insecure publica en 0.0.0.0', async () => {
    const docker = new FakeDocker();
    expect(await runServerInit(initDeps({ docker, flags: { ...initDeps().flags, publicUrl: 'http://10.0.0.5:8080' } }))).toBe(1);
    expect(out()).toContain('--insecure');
    expect(existsSync(join(home, '.sdlc'))).toBe(false);
    expect(docker.calls).toEqual([]);

    lines = [];
    expect(await runServerInit(initDeps({ flags: { ...initDeps().flags, publicUrl: 'http://10.0.0.5:8080', insecure: true, yes: true } }))).toBe(0);
    const env = readFileSync(join(home, '.sdlc', 'servers', 'nigav', '.env'), 'utf8');
    expect(env).toContain('SDLC_BIND=0.0.0.0');
    expect(env).toContain('SDLC_PORT=8080');
    expect(env).not.toMatch(/^COMPOSE_PROFILES=/m);
    expect(out()).toContain('! --insecure');
  });

  it('urlPlan rechaza https con otro puerto, paths y protocolos raros', () => {
    expect(urlPlan('https://sdlc.example.com:8443')).toHaveProperty('error');
    expect(urlPlan('https://sdlc.example.com/sdlc')).toHaveProperty('error');
    expect(urlPlan('ftp://x.com')).toHaveProperty('error');
    expect(urlPlan('https://sdlc.example.com:443')).toEqual({ mode: 'tls', port: 3100, bind: '127.0.0.1', domain: 'sdlc.example.com' });
    expect(urlPlan('http://localhost:3100')).toEqual({ mode: 'local', port: 3100, bind: '127.0.0.1' });
  });
});

describe('sdlc server credentials', () => {
  function instance() {
    const dir = join(home, '.sdlc', 'servers', 'nigav');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.env'), 'PUBLIC_URL=http://localhost:3199\nSDLC_PORT=3199\nPOSTGRES_PASSWORD=secretopg1234\n', { mode: 0o600 });
    return dir;
  }
  const base = (over: Record<string, unknown> = {}) => ({
    home,
    name: 'nigav',
    kind: 'github',
    prompter: prompter({ 'Token de GitHub': GH_TOKEN }),
    docker: new FakeDocker(),
    fetch: ghFetch(),
    log: (l: string) => lines.push(l),
    waitHealthy: async () => true,
    ...over,
  });

  it('github: actualiza el .env (0600) sin tocar el resto y recrea el server', async () => {
    const dir = instance();
    const docker = new FakeDocker();
    expect(await runServerCredentials(base({ docker }))).toBe(0);
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toBe(`PUBLIC_URL=http://localhost:3199\nSDLC_PORT=3199\nPOSTGRES_PASSWORD=secretopg1234\nSECRET_GITHUB_TOKEN=${GH_TOKEN}\n`);
    expect((statSync(join(dir, '.env')).mode & 0o777).toString(8)).toBe('600');
    expect(docker.calls).toEqual([['up', '-d', '--force-recreate', '--no-deps', 'server']]);
    expect(out()).toContain(`+ SECRET_GITHUB_TOKEN=…${GH_TOKEN.slice(-4)}`);
    expect(out()).not.toContain(GH_TOKEN);
    expect(out()).not.toContain('secretopg1234');
  });

  it('google usa la PUBLIC_URL de la instancia para el redirect', async () => {
    instance();
    expect(await runServerCredentials(base({ kind: 'google', prompter: prompter({}) }))).toBe(0);
    expect(out()).toContain('http://localhost:3199/oauth/callback');
    expect(out()).toContain('Sin cambios.');
  });

  it('si no confirma, el .env no cambia; sin instancia o con otro tipo, falla', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    const docker = new FakeDocker();
    expect(await runServerCredentials(base({ docker, prompter: prompter({ 'Token de GitHub': GH_TOKEN }, false) }))).toBe(1);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
    expect(docker.calls).toEqual([]);
    expect(await runServerCredentials(base({ name: 'otra' }))).toBe(1);
    expect(await runServerCredentials(base({ kind: 'aws' }))).toBe(1);
  });
});
