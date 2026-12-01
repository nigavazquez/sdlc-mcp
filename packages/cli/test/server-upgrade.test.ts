import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { EXIT_UPGRADE_UNHEALTHY, runServerRollback, runServerUpgrade, type OpsDeps } from '../src/server/upgrade.js';
import type { DockerOps, ServerPrompter } from '../src/server/types.js';
import { renderCompose, type ServerState } from '../src/server/files.js';

/**
 * Historia C5 (#80): `sdlc server upgrade` y `rollback`. Seam: las funciones con un
 * DockerOps falso, una instancia en un directorio temporal y un /health falso que
 * responde la versión que "corre".
 */

const DUMP = Buffer.from('-- PostgreSQL dump\nDROP TABLE IF EXISTS flows;\nCREATE TABLE flows ();\n');

class FakeDocker implements DockerOps {
  calls: string[] = [];
  restored: Buffer[] = [];
  /** La versión que reporta /health: la del SDLC_IMAGE del .env al último `up`. */
  running: string;
  constructor(
    private readonly dir: () => string,
    running: string,
    private readonly fail: { pull?: boolean; dump?: boolean; migrate?: boolean; unhealthyVersion?: string } = {},
  ) {
    this.running = running;
  }
  async composeVersion() {
    return '2.29.1';
  }
  async composeAuth() {
    return { code: 1, stdout: '' };
  }
  async pull(image: string) {
    this.calls.push(`pull ${image}`);
    return this.fail.pull ? { code: 1, output: 'manifest unknown' } : { code: 0, output: '' };
  }
  async composeCapture(_d: string, args: string[]) {
    this.calls.push(args.slice(0, 4).join(' '));
    return this.fail.dump ? { code: 1, stdout: Buffer.alloc(0), stderr: 'no postgres' } : { code: 0, stdout: DUMP, stderr: '' };
  }
  async composeInput(_d: string, args: string[], input: Buffer) {
    this.calls.push(args.slice(0, 4).join(' '));
    this.restored.push(input);
    return { code: 0, output: '' };
  }
  async compose(_d: string, args: string[]) {
    this.calls.push(args.join(' '));
    if (args.includes('migrate') && this.fail.migrate) return { code: 1, output: 'migration 0017 failed' };
    if (args[0] === 'up') {
      const env = readFileSync(join(this.dir(), '.env'), 'utf8');
      this.running = /^SDLC_IMAGE=.*:(\S+)$/m.exec(env)![1]!;
    }
    return { code: 0, output: '' };
  }
  get healthFetch(): typeof fetch {
    return (async () => {
      if (this.fail.unhealthyVersion === this.running) return new Response('down', { status: 503 });
      return new Response(JSON.stringify({ ok: true, version: this.running }));
    }) as unknown as typeof fetch;
  }
}

let home: string;
let lines: string[];
const dir = () => join(home, '.sdlc', 'servers', 'nigav');
const out = () => lines.join('\n');
const state = (): ServerState => JSON.parse(readFileSync(join(dir(), 'state.json'), 'utf8'));
const env = () => readFileSync(join(dir(), '.env'), 'utf8');

function instance(st: Partial<ServerState> = {}) {
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const s: ServerState = {
    version: 1, name: 'nigav', image: 'ghcr.io/nigavazquez/sdlc-mcp', current: '0.0.1',
    public_url: 'http://localhost:3199', created_at: '2026-11-29T00:00:00.000Z', backups: [], history: [], ...st,
  };
  writeFileSync(join(dir(), 'state.json'), JSON.stringify(s), { mode: 0o600 });
  writeFileSync(
    join(dir(), '.env'),
    `SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:${s.current}\nSDLC_DIAGRAMS_IMAGE=ghcr.io/nigavazquez/sdlc-diagrams:${s.current}\nSDLC_PORT=3199\nPOSTGRES_PASSWORD=x\n`,
    { mode: 0o600 },
  );
}

function prompter(confirm: boolean, typed = ''): ServerPrompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q) => (asked.push(q), typed),
    secret: async () => '',
    confirm: async (q) => (asked.push(q), confirm),
  };
}

function deps(docker: FakeDocker, over: Partial<OpsDeps> = {}): OpsDeps {
  return {
    home, name: 'nigav', prompter: prompter(false), docker, fetch: docker.healthFetch,
    log: (l) => lines.push(l), sleep: async () => {}, healthTimeoutMs: 1, ...over,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-server-upgrade-'));
  lines = [];
});

describe('sdlc server upgrade', () => {
  it('hace backup, pull, migra, recrea el server y espera healthy con la versión nueva', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1');
    const code = await runServerUpgrade({ ...deps(docker, { healthTimeoutMs: 1_000 }), version: '0.0.2' });
    expect(code, out()).toBe(0);
    expect(docker.calls).toEqual([
      'pull ghcr.io/nigavazquez/sdlc-mcp:0.0.2',
      'pull ghcr.io/nigavazquez/sdlc-diagrams:0.0.2',
      'exec -T postgres pg_dump',
      '--profile migrate run --rm migrate',
      'up -d server diagrams',
    ]);
    expect(env()).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.2');
    expect(env()).toContain('SDLC_DIAGRAMS_IMAGE=ghcr.io/nigavazquez/sdlc-diagrams:0.0.2');
    expect(env()).toContain('POSTGRES_PASSWORD=x');
    const st = state();
    expect(st).toMatchObject({ current: '0.0.2', previous: '0.0.1' });
    expect(st.history.at(-1)).toMatchObject({ op: 'upgrade', from: '0.0.1', to: '0.0.2', ok: true });
    const b = st.backups[0]!;
    expect(b.version).toBe('0.0.1');
    const file = join(dir(), 'backups', b.file);
    expect((statSync(file).mode & 0o777).toString(8)).toBe('600');
    expect((statSync(join(dir(), 'backups')).mode & 0o777).toString(8)).toBe('700');
    expect(gunzipSync(readFileSync(file)).equals(DUMP)).toBe(true);
  });

  it('si no llega a healthy ofrece rollback y sale con 3; aceptando vuelve a la versión anterior', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1', { unhealthyVersion: '0.0.2' });
    const p = prompter(true);
    const code = await runServerUpgrade({ ...deps(docker, { prompter: p }), version: '0.0.2' });
    expect(code).toBe(EXIT_UPGRADE_UNHEALTHY);
    expect(p.asked).toContain('¿Volver a 0.0.1 ahora (rollback)?');
    expect(docker.running).toBe('0.0.1');
    expect(env()).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.1');
    const st = state();
    expect(st.current).toBe('0.0.1');
    expect(st.history.map((h) => [h.op, h.ok])).toEqual([['upgrade', false], ['rollback', true]]);
  });

  it('sin aceptar el rollback, sale con 3, deja previous apuntando a la que andaba y dice cómo volver', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1', { unhealthyVersion: '0.0.2' });
    expect(await runServerUpgrade({ ...deps(docker), version: '0.0.2' })).toBe(EXIT_UPGRADE_UNHEALTHY);
    expect(state()).toMatchObject({ current: '0.0.2', previous: '0.0.1' });
    expect(out()).toContain('sdlc server rollback --name nigav');
  });

  it('si el pull falla, la instancia queda sin cambios', async () => {
    instance();
    const antesEnv = env();
    const antesState = readFileSync(join(dir(), 'state.json'), 'utf8');
    const docker = new FakeDocker(dir, '0.0.1', { pull: true });
    expect(await runServerUpgrade({ ...deps(docker), version: '0.0.2' })).toBe(1);
    expect(env()).toBe(antesEnv);
    expect(readFileSync(join(dir(), 'state.json'), 'utf8')).toBe(antesState);
    expect(existsSync(join(dir(), 'backups'))).toBe(false);
    expect(docker.calls).toEqual(['pull ghcr.io/nigavazquez/sdlc-mcp:0.0.2']);
    expect(out()).toContain('sin cambios');
  });

  it('si el backup falla no sigue; si las migraciones fallan vuelve el .env y no recrea el server', async () => {
    instance();
    const antes = env();
    let docker = new FakeDocker(dir, '0.0.1', { dump: true });
    expect(await runServerUpgrade({ ...deps(docker), version: '0.0.2' })).toBe(1);
    expect(env()).toBe(antes);
    expect(docker.calls.some((c) => c.includes('migrate'))).toBe(false);

    docker = new FakeDocker(dir, '0.0.1', { migrate: true });
    expect(await runServerUpgrade({ ...deps(docker), version: '0.0.2' })).toBe(1);
    expect(env()).toBe(antes);
    expect(docker.calls.some((c) => c.startsWith('up'))).toBe(false);
    expect(state().current).toBe('0.0.1');
    expect(state().backups).toHaveLength(1);
  });

  it('a la misma versión no hace nada; sin instancia o con versión inválida falla', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1');
    expect(await runServerUpgrade({ ...deps(docker), version: '0.0.1' })).toBe(0);
    expect(docker.calls).toEqual([]);
    expect(await runServerUpgrade({ ...deps(docker), version: 'latest' })).toBe(1);
    expect(await runServerUpgrade({ ...deps(docker), name: 'otra', version: '0.0.2' })).toBe(1);
  });

  it('guarda sólo los últimos 5 backups y borra los viejos del disco', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1');
    let t = Date.parse('2026-11-29T10:00:00Z');
    for (let i = 2; i <= 8; i++) {
      expect(await runServerUpgrade({ ...deps(docker, { healthTimeoutMs: 1_000, now: () => new Date((t += 1)) }), version: `0.0.${i}` })).toBe(0);
    }
    expect(state().backups.map((b) => b.version)).toEqual(['0.0.3', '0.0.4', '0.0.5', '0.0.6', '0.0.7']);
    expect(readdirSync(join(dir(), 'backups'))).toHaveLength(5);
  });
});

describe('instancias sin diagramas (#126)', () => {
  it('upgrade no baja ni levanta diagrams si la instancia no lo usa', async () => {
    instance({ diagrams: false });
    const docker = new FakeDocker(dir, '0.0.1');
    expect(await runServerUpgrade({ ...deps(docker, { healthTimeoutMs: 1_000 }), version: '0.0.2' }), out()).toBe(0);
    expect(docker.calls).toEqual([
      'pull ghcr.io/nigavazquez/sdlc-mcp:0.0.2',
      'exec -T postgres pg_dump',
      '--profile migrate run --rm migrate',
      'up -d server',
    ]);
  });

  it('rollback tampoco', async () => {
    instance({ current: '0.0.2', previous: '0.0.1', diagrams: false });
    const docker = new FakeDocker(dir, '0.0.2');
    expect(await runServerRollback({ ...deps(docker, { healthTimeoutMs: 1_000 }), restoreDb: undefined })).toBe(0);
    expect(docker.calls).toEqual(['up -d server']);
  });
});

describe('sdlc server rollback', () => {
  it('vuelve a previous cambiando sólo el tag de la imagen (sin build) y espera healthy', async () => {
    instance({ current: '0.0.2', previous: '0.0.1' });
    const docker = new FakeDocker(dir, '0.0.2');
    expect(await runServerRollback({ ...deps(docker, { healthTimeoutMs: 1_000 }), restoreDb: undefined })).toBe(0);
    expect(docker.calls).toEqual(['up -d server diagrams']);
    expect(docker.calls.join(' ')).not.toContain('build');
    expect(env()).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.1');
    expect(state()).toMatchObject({ current: '0.0.1', previous: '0.0.2' });
    expect(docker.restored).toEqual([]);
  });

  it('sin previous no hace nada', async () => {
    instance();
    const docker = new FakeDocker(dir, '0.0.1');
    expect(await runServerRollback({ ...deps(docker), restoreDb: undefined })).toBe(1);
    expect(docker.calls).toEqual([]);
  });

  it('--restore-db pide confirmación tipeada antes de restaurar; sin ella no toca nada', async () => {
    instance({ current: '0.0.2', previous: '0.0.1' });
    mkdirSync(join(dir(), 'backups'));
    const { gzipSync } = await import('node:zlib');
    writeFileSync(join(dir(), 'backups', 'b1.sql.gz'), gzipSync(DUMP));
    const st = state();
    st.backups = [{ file: 'b1.sql.gz', version: '0.0.1', at: '2026-11-29T10:00:00.000Z' }];
    writeFileSync(join(dir(), 'state.json'), JSON.stringify(st));
    const antes = env();

    let docker = new FakeDocker(dir, '0.0.2');
    const no = prompter(true, 'otra-cosa');
    expect(await runServerRollback({ ...deps(docker, { prompter: no, yes: true }), restoreDb: 'latest' })).toBe(1);
    expect(no.asked[0]).toContain('escribí el nombre de la instancia');
    expect(docker.calls).toEqual([]);
    expect(env()).toBe(antes);
    expect(out()).toContain('borra todo lo que pasó en la base después');

    docker = new FakeDocker(dir, '0.0.2');
    const si = prompter(true, 'nigav');
    expect(await runServerRollback({ ...deps(docker, { prompter: si, healthTimeoutMs: 1_000 }), restoreDb: 'b1.sql.gz' })).toBe(0);
    expect(docker.calls).toEqual(['stop server', 'exec -T postgres psql', 'up -d server diagrams']);
    // Primero vacía el schema (lo que creó la versión nueva no queda) y después el dump.
    expect(docker.restored[0]!.toString()).toBe(`DROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n${DUMP.toString()}`);
    expect(state().current).toBe('0.0.1');
  });

  it('--restore-db con un backup que no existe falla y lista los disponibles', async () => {
    instance({ current: '0.0.2', previous: '0.0.1' });
    const docker = new FakeDocker(dir, '0.0.2');
    expect(await runServerRollback({ ...deps(docker), restoreDb: 'nada.sql.gz' })).toBe(1);
    expect(out()).toContain('Disponibles: ninguno');
    expect(docker.calls).toEqual([]);
  });
});

describe('el YAML de la instancia sobrevive a upgrade y rollback (H6, #138)', () => {
  const compose = renderCompose('nigav', { config: true });
  const seed = () => {
    instance({ current: '0.0.1' });
    writeFileSync(join(dir(), 'compose.yml'), compose, { mode: 0o600 });
    writeFileSync(join(dir(), 'sdlc.config.yaml'), 'workspaces: []\n', { mode: 0o644 });
  };
  const same = () => {
    expect(readFileSync(join(dir(), 'compose.yml'), 'utf8')).toBe(compose);
    expect(readFileSync(join(dir(), 'sdlc.config.yaml'), 'utf8')).toBe('workspaces: []\n');
    expect((statSync(join(dir(), 'sdlc.config.yaml')).mode & 0o777).toString(8)).toBe('644');
  };

  it('upgrade sólo cambia las imágenes del .env: compose.yml y el YAML quedan como estaban', async () => {
    seed();
    const docker = new FakeDocker(dir, '0.0.1');
    expect(await runServerUpgrade(deps(docker, { version: '0.0.2' }))).toBe(0);
    expect(env()).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.2');
    same();
  });

  it('rollback sólo cambia las imágenes del .env: compose.yml y el YAML quedan como estaban', async () => {
    seed();
    const docker = new FakeDocker(dir, '0.0.1');
    expect(await runServerUpgrade(deps(docker, { version: '0.0.2' }))).toBe(0);
    expect(await runServerRollback({ ...deps(docker), restoreDb: undefined })).toBe(0);
    expect(env()).toContain('SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.0.1');
    same();
  });
});
