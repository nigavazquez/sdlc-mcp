import { mkdirSync, mkdtempSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveLatestVersion, runServerInit, type Docker, type ServerInitDeps, type ServerPrompter } from '../src/server/init.js';
import { composeVersionOk, inspectConfigYaml, latestSemver, localPort, maskEnv, renderCompose, renderEnv } from '../src/server/files.js';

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
  /** Lo que responde la consulta del volumen (undefined = no pudo consultar, 'throw' = rechaza). */
  volume?: boolean | undefined | 'throw';
  queried: string[] = [];
  async volumeExists(name: string) {
    this.queried.push(name);
    if (this.volume === 'throw') throw new Error('docker caído');
    return this.volume;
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
    flags: { name: 'nigav', publicUrl: 'http://localhost:3199', admins: ['Admin@Example.com'], version: '0.0.1', diagrams: false },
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

class PgAuthDocker extends FakeDocker {
  constructor(private readonly migrateOutput: string) {
    super();
    this.volume = false;
  }
  async compose(dir: string, args: string[]) {
    const r = await super.compose(dir, args);
    if (args.includes('migrate')) return { code: 1, output: this.migrateOutput };
    return r;
  }
}

const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

describe('sdlc server init: volumen de Postgres de una instancia anterior (#312)', () => {
  const dir = () => join(home, '.sdlc', 'servers', 'nigav');

  it('GIVEN el volumen sdlc-{nombre}_pg-data WHEN init THEN sale con error antes de escribir o correr compose y da los dos caminos', async () => {
    const docker = new FakeDocker();
    docker.volume = true;
    const code = await runServerInit(deps({ docker }));
    expect(code).toBe(1);
    expect(docker.queried).toEqual(['sdlc-nigav_pg-data']);
    expect(docker.calls).toEqual([]);
    expect(existsSync(dir())).toBe(false);
    const out = lines.join('\n');
    expect(out).toContain('sdlc-nigav_pg-data');
    expect(out).toContain('instancia anterior');
    expect(out).toContain('docker volume rm sdlc-nigav_pg-data');
    expect(out).toContain('BORRA');
    expect(out).toContain('--name');
  });

  it('GIVEN que el volumen no existe WHEN init THEN se comporta como siempre', async () => {
    const docker = new FakeDocker();
    docker.volume = false;
    expect(await runServerInit(deps({ docker })), lines.join('\n')).toBe(0);
    expect(docker.calls).toHaveLength(3);
    expect(existsSync(join(dir(), '.env'))).toBe(true);
  });

  it.each([undefined, 'throw' as const])('GIVEN que Docker no responde a la consulta (%s) WHEN init THEN sigue como hoy', async (v) => {
    const docker = new FakeDocker();
    docker.volume = v;
    expect(await runServerInit(deps({ docker })), lines.join('\n')).toBe(0);
    expect(docker.calls).toHaveLength(3);
  });

  it('GIVEN migraciones que fallan con 28P01 WHEN init THEN el error explica POSTGRES_PASSWORD y cómo resolverlo', async () => {
    const docker = new PgAuthDocker('error: password authentication failed for user "sdlc" (28P01)');
    expect(await runServerInit(deps({ docker }))).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('28P01');
    expect(out).toContain('POSTGRES_PASSWORD');
    expect(out).toContain('sdlc-nigav_pg-data');
    expect(out).toContain('down -v');
    expect(out).toContain(`rm -rf '${dir()}'`);
    expect(out).toContain('--profile migrate run --rm migrate');
    expect(out).toContain(`cd '${dir()}' && docker compose -p`);
    expect(out).toContain('Aplicando migraciones falló');
  });

  it('GIVEN un --root con espacios WHEN falla 28P01 THEN rm -rf y cd llevan la ruta entre comillas y el directorio se dice una vez', async () => {
    const docker = new PgAuthDocker('error: password authentication failed for user "sdlc" (28P01)');
    const root = join(home, 'mi carpeta');
    expect(await runServerInit(deps({ docker, flags: { ...deps().flags, root } }))).toBe(1);
    const out = lines.join('\n');
    const d = join(root, 'nigav');
    expect(out).toContain(`rm -rf '${d}'`);
    expect(out).toContain(`cd '${d}' && docker compose -p`);
    expect(out).not.toContain('desde ');
  });

  it('GIVEN migraciones que fallan por otra causa WHEN init THEN el mensaje no cambia', async () => {
    const docker = new PgAuthDocker('connection refused');
    expect(await runServerInit(deps({ docker }))).toBe(1);
    const out = lines.join('\n');
    expect(out).not.toContain('28P01');
    expect(out).not.toContain('no coincide con la del volumen');
    expect(out).toContain('Aplicando migraciones falló');
  });
});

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
    expect(env).not.toMatch(/^COMPOSE_PROFILES=/m);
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
  // #126: la imagen de diagramas (Chromium, ~600 MB) es la que más tarda en bajar en una
  // máquina chica; es opt-in y sin ella los documentos llevan el mermaid como código.
  it('sin --diagrams no levanta diagramas: sin profile ni DIAGRAMS_URL, y state lo guarda', async () => {
    for (const flags of [{ diagrams: false }, { yes: true }]) {
      home = mkdtempSync(join(tmpdir(), 'sdlc-server-init-'));
      const { diagrams: _d, ...base } = deps().flags;
      expect(await runServerInit(deps({ flags: { ...base, ...flags } }))).toBe(0);
      const dir = join(home, '.sdlc', 'servers', 'nigav');
      const env = readFileSync(join(dir, '.env'), 'utf8');
      expect(env).not.toMatch(/^COMPOSE_PROFILES=/m);
      expect(env).not.toMatch(/^DIAGRAMS_URL=/m);
      expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).diagrams).toBe(false);
      expect(lines.join('\n')).toContain('Los diagramas van como código');
    }
  });

  it('con --diagrams, o respondiendo que sí, suma el profile y DIAGRAMS_URL', async () => {
    expect(await runServerInit(deps({ flags: { ...deps().flags, diagrams: true } }))).toBe(0);
    let env = readFileSync(join(home, '.sdlc', 'servers', 'nigav', '.env'), 'utf8');
    expect(env).toMatch(/^COMPOSE_PROFILES=diagrams$/m);
    expect(env).toMatch(/^DIAGRAMS_URL=http:\/\/diagrams:3100$/m);

    home = mkdtempSync(join(tmpdir(), 'sdlc-server-init-'));
    const { diagrams: _d, ...base } = deps().flags;
    const p = prompter({ 'Google client id': '' });
    const asked: string[] = [];
    p.confirm = async (q) => (asked.push(q), true);
    expect(await runServerInit(deps({ flags: base, prompter: p }))).toBe(0);
    expect(asked.some((q) => q.includes('diagramas como imagen'))).toBe(true);
    env = readFileSync(join(home, '.sdlc', 'servers', 'nigav', '.env'), 'utf8');
    expect(env).toMatch(/^COMPOSE_PROFILES=diagrams$/m);
    expect(JSON.parse(readFileSync(join(home, '.sdlc', 'servers', 'nigav', 'state.json'), 'utf8')).diagrams).toBe(true);
  });

  it('con https y diagramas, COMPOSE_PROFILES lleva los dos', () => {
    const env = renderEnv({
      SDLC_IMAGE: 'i', SDLC_DIAGRAMS_IMAGE: 'd', SDLC_VERSION: '0.0.1', PUBLIC_URL: 'https://x.example.com', SDLC_PORT: '3100',
      SDLC_BIND: '127.0.0.1', SDLC_DOMAIN: 'x.example.com', SDLC_TLS_EMAIL: 'a@x.com', diagrams: true, ADMIN_EMAILS: 'a@x.com',
      POSTGRES_PASSWORD: 'p', OAUTH_SIGNING_SECRET: 'o', ADMIN_SESSION_SECRET: 's', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '',
    });
    expect(env).toMatch(/^COMPOSE_PROFILES=tls,diagrams$/m);
    const compose = renderCompose('nigav');
    expect(compose).toContain('profiles: ["diagrams"]');
    expect(compose).toContain('DIAGRAMS_URL: ${DIAGRAMS_URL:-}');
  });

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

const YAML_OK = `tenantId: acme
adminEmails: [admin@example.com]
auth:
  allowedEmailDomains:
    - example.com
workspaces:
  - id: web
    name: Web
  - id: api
    name: API
`;

describe('sdlc server init --config (H6, #138)', () => {
  const cfgPath = () => join(home, 'sdlc.config.yaml');
  const instDir = () => join(home, '.sdlc', 'servers', 'nigav');

  it('sin --config el compose es idéntico al de antes de H6 (regresión por texto)', () => {
    const before = readFileSync(join(import.meta.dirname, 'fixtures', 'compose-sin-config.yml'), 'utf8');
    expect(renderCompose('nigav')).toBe(before);
    expect(renderCompose('nigav', {})).toBe(before);
    expect(renderCompose('nigav', { config: false })).toBe(before);
  });

  it('con config el compose suma el volumen read-only y SDLC_CONFIG sólo al servicio server', () => {
    const c = renderCompose('nigav', { config: true });
    const server = c.slice(c.indexOf('  server:'), c.indexOf('  diagrams:'));
    expect(server).toContain('SDLC_CONFIG: /app/sdlc.config.yaml');
    expect(server).toContain('      - ./sdlc.config.yaml:/app/sdlc.config.yaml:ro');
    expect(c.match(/sdlc\.config\.yaml/g)).toHaveLength(3);
    // Fuera de esas líneas, es el mismo compose.
    const stripped = c
      .replace('      SDLC_CONFIG: /app/sdlc.config.yaml\n', '')
      .replace('    volumes:\n      - ./sdlc.config.yaml:/app/sdlc.config.yaml:ro\n', '');
    expect(stripped).toBe(renderCompose('nigav'));
  });

  it('el sdlc.config.yaml queda legible por el contenedor (uid 1000): 0644 en una carpeta 0700; monta el compose y lo muestra en el diff', async () => {
    writeFileSync(cfgPath(), YAML_OK);
    const code = await runServerInit(deps({ flags: { ...deps().flags, config: cfgPath() } }));
    expect(code, lines.join('\n')).toBe(0);
    expect(readFileSync(join(instDir(), 'sdlc.config.yaml'), 'utf8')).toBe(YAML_OK);
    expect(mode(join(instDir(), 'sdlc.config.yaml'))).toBe('644');
    for (const f of ['compose.yml', '.env', 'state.json']) expect(mode(join(instDir(), f))).toBe('600');
    expect(mode(instDir())).toBe('700');
    const compose = readFileSync(join(instDir(), 'compose.yml'), 'utf8');
    expect(compose).toBe(renderCompose('nigav', { config: true }));
    expect(lines.join('\n')).toContain('--- sdlc.config.yaml (nuevo, 0644)');
    expect(lines.join('\n')).toContain('2 workspaces');
  });

  it('en modo interactivo pregunta por el YAML; Enter lo saltea y una ruta lo usa', async () => {
    const p1 = prompter({ 'Google client id': 'cid', 'Google client secret': GOOGLE_SECRET });
    expect(await runServerInit(deps({ prompter: p1 }))).toBe(0);
    expect(p1.asked.some((q) => q.includes('sdlc.config.yaml'))).toBe(true);
    expect(existsSync(join(instDir(), 'sdlc.config.yaml'))).toBe(false);

    home = mkdtempSync(join(tmpdir(), 'sdlc-server-init-'));
    writeFileSync(cfgPath(), YAML_OK);
    const q = 'Ruta a un sdlc.config.yaml (Enter para no usar uno)';
    const p2 = prompter({ [q]: cfgPath(), 'Google client id': 'cid', 'Google client secret': GOOGLE_SECRET });
    expect(await runServerInit(deps({ prompter: p2 }))).toBe(0);
    expect(existsSync(join(instDir(), 'sdlc.config.yaml'))).toBe(true);
  });

  it('con --yes no pregunta por el YAML', async () => {
    const p = prompter({});
    expect(await runServerInit(deps({ prompter: p, flags: { ...deps().flags, yes: true } }))).toBe(0);
    expect(p.asked.some((q) => q.includes('sdlc.config.yaml'))).toBe(false);
  });

  it('se niega si el YAML no existe, es un directorio o es inválido, sin escribir nada ni tocar docker', async () => {
    const docker = new FakeDocker();
    const run = (path: string) => runServerInit(deps({ docker, flags: { ...deps().flags, config: path } }));
    expect(await run(join(home, 'no-existe.yaml'))).toBe(1);
    expect(lines.join('\n')).toContain('No encontré');
    expect(await run(home)).toBe(1);
    writeFileSync(cfgPath(), 'workspaces:\n  - id: web\n');
    expect(await run(cfgPath())).toBe(1);
    expect(lines.join('\n')).toContain('name');
    writeFileSync(cfgPath(), 'workspces:\n  - id: a\n    name: A\n');
    expect(await run(cfgPath())).toBe(1);
    expect(lines.join('\n')).toContain('workspces');
    expect(existsSync(instDir())).toBe(false);
    expect(docker.calls).toEqual([]);
  });

  it('el YAML de la instancia no se pisa: si la instancia ya existe, init no toca nada', async () => {
    mkdirSync(instDir(), { recursive: true });
    writeFileSync(join(instDir(), 'sdlc.config.yaml'), 'workspaces: []\n');
    writeFileSync(cfgPath(), YAML_OK);
    expect(await runServerInit(deps({ flags: { ...deps().flags, config: cfgPath() } }))).toBe(1);
    expect(readFileSync(join(instDir(), 'sdlc.config.yaml'), 'utf8')).toBe('workspaces: []\n');
  });
});

describe('inspectConfigYaml', () => {
  it('cuenta los workspaces en estilo bloque y en flow', () => {
    expect(inspectConfigYaml(YAML_OK)).toEqual({ ok: true, workspaces: 2 });
    expect(inspectConfigYaml('workspaces: []\ngroups: []\n')).toEqual({ ok: true, workspaces: 0 });
    expect(inspectConfigYaml('workspaces: [{id: a, name: A}, {id: b, name: B}]\n')).toEqual({ ok: true, workspaces: 2 });
    expect(inspectConfigYaml('# comentario\n---\ntenantId: acme\n')).toEqual({ ok: true, workspaces: 0 });
  });
  it('acepta ítems de workspaces como mapping flow en una línea', () => {
    const err = (t: string) => {
      const r = inspectConfigYaml(t);
      return r.ok ? '' : r.error;
    };
    expect(inspectConfigYaml('workspaces:\n  - { id: demo, name: Demo }\n')).toEqual({ ok: true, workspaces: 1 });
    expect(inspectConfigYaml('workspaces:\n  - {id: a, name: "A, B"}\n  - { id: b, name: \'}{\' }\n')).toEqual({ ok: true, workspaces: 2 });
    expect(err('workspaces:\n  - { id: demo }\n')).toContain('"name"');
    expect(err('workspaces:\n  - { name: "id: x, y" }\n')).toContain('"id"');
    expect(inspectConfigYaml('workspaces:\n  - id: a\n    name: A\n  - { id: b, name: B }\n  - id: c\n    name: C\n')).toEqual({ ok: true, workspaces: 3 });
    expect(err('workspaces:\n  - id: a\n    name: A\n  - { id: b }\n')).toContain('#2');
  });
  it('rechaza vacío, tabs, claves desconocidas o repetidas y workspaces sin id o name', () => {
    const err = (t: string) => {
      const r = inspectConfigYaml(t);
      return r.ok ? '' : r.error;
    };
    expect(err('')).toContain('vacío');
    expect(err('# nada\n')).toContain('vacío');
    expect(err('workspaces:\n\t- id: a\n')).toContain('tab');
    expect(err('hola\n')).toContain('línea 1');
    expect(err('foo: 1\n')).toContain('foo');
    expect(err('tenantId: a\ntenantId: b\n')).toContain('repetida');
    expect(err('workspaces: uno\n')).toContain('lista');
    expect(err('workspaces:\n  - id: a\n')).toContain('name');
    expect(err('workspaces:\n  - name: A\n')).toContain('id');
  });
});
