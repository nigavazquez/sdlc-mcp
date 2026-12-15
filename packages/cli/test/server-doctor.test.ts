import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { EXIT_DOCTOR_FAILED, runServerDoctor, type DoctorDeps } from '../src/server/doctor.js';
import type { DockerOps } from '../src/server/types.js';
import { renderCompose, type ServerState } from '../src/server/files.js';

/**
 * Historia C6 (#81): `sdlc server doctor`. Seam: `runServerDoctor` sobre una instancia
 * en un directorio temporal, con docker y /health falsos.
 */

interface World {
  health: { ok: boolean; version: string; setup: Record<string, boolean> } | 'down' | 'hang';
  ps: Array<{ Service: string; State: string; Health?: string }>;
  migrateCode: number;
  migrateOut: string;
  psArray?: boolean;
  /** Cuánto tarda docker en responder, como en una máquina chica. */
  delayMs?: number;
}

class FakeDocker implements DockerOps {
  constructor(private readonly w: World) {}
  async composeVersion() {
    return '2.29.1';
  }
  async composeAuth() {
    return { code: 1, stdout: '' };
  }
  async pull() {
    return { code: 0, output: '' };
  }
  async composeCapture() {
    return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
  }
  async composeInput() {
    return { code: 0, output: '' };
  }
  async compose(_d: string, args: string[]) {
    if (this.w.delayMs) await new Promise((r) => setTimeout(r, this.w.delayMs));
    if (args[0] === 'ps') {
      return { code: 0, output: this.w.psArray ? JSON.stringify(this.w.ps) : this.w.ps.map((r) => JSON.stringify(r)).join('\n') };
    }
    if (args.includes('--check')) return { code: this.w.migrateCode, output: this.w.migrateOut };
    return { code: 0, output: '' };
  }
}

const healthy = (): World => ({
  health: { ok: true, version: '0.0.2', setup: { oidc: true, docstore: true, pr_provider: true, https: false } },
  ps: [
    { Service: 'postgres', State: 'running', Health: 'healthy' },
    { Service: 'server', State: 'running', Health: 'healthy' },
    { Service: 'diagrams', State: 'running', Health: 'healthy' },
  ],
  migrateCode: 0,
  migrateOut: 'migraciones al día',
});

let home: string;
let lines: string[];
const dir = () => join(home, '.sdlc', 'servers', 'nigav');
const out = () => lines.join('\n');

function instance(opts: { publicUrl?: string; state?: Partial<ServerState>; extraEnv?: string } = {}) {
  mkdirSync(dir(), { recursive: true });
  chmodSync(dir(), 0o700);
  const st: ServerState = {
    version: 1, name: 'nigav', image: 'ghcr.io/nigavazquez/sdlc-mcp', current: '0.0.2', previous: '0.0.1',
    public_url: opts.publicUrl ?? 'http://localhost:3199', created_at: '2026-11-01T00:00:00.000Z',
    backups: [{ file: 'b.sql.gz', version: '0.0.1', at: '2026-11-28T00:00:00.000Z' }], history: [], ...opts.state,
  };
  writeFileSync(join(dir(), 'state.json'), JSON.stringify(st), { mode: 0o600 });
  writeFileSync(join(dir(), '.env'), `PUBLIC_URL=${opts.publicUrl ?? 'http://localhost:3199'}\nSDLC_PORT=3199\n${opts.extraEnv ?? ''}`, { mode: 0o600 });
  writeFileSync(join(dir(), 'compose.yml'), 'name: sdlc-nigav\n', { mode: 0o600 });
}

const YAML = 'workspaces:\n  - id: a\n    name: A\n  - id: b\n    name: B\n  - id: c\n    name: C\n';

function deps(w: World, over: Partial<DoctorDeps> = {}): DoctorDeps {
  const f = (async () => {
    if (w.health === 'down') throw new Error('ECONNREFUSED');
    if (w.health === 'hang') return new Promise<Response>(() => {});
    return new Response(JSON.stringify(w.health));
  }) as unknown as typeof fetch;
  return {
    home, name: 'nigav', docker: new FakeDocker(w), fetch: f, log: (l) => lines.push(l),
    now: () => new Date('2026-11-29T12:00:00.000Z'), ...over,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-server-doctor-'));
  lines = [];
});

describe('sdlc server doctor', () => {
  it('sobre una instancia sana sale con 0 en menos de 10 s', async () => {
    instance();
    const t0 = Date.now();
    const r = await runServerDoctor(deps(healthy()));
    expect(r.exitCode, out()).toBe(0);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.results.map((x) => [x.name, x.status])).toEqual([
      ['docker', 'ok'], ['contenedores', 'ok'], ['health', 'ok'], ['versión', 'ok'], ['configuración', 'ok'],
      ['migraciones', 'ok'], ['https', 'ok'], ['permisos', 'ok'], ['backups', 'ok'], ['sdlc.config.yaml', 'ok'],
    ]);
    expect(out()).toContain('gh attestation verify oci://ghcr.io/nigavazquez/sdlc-mcp:0.0.2 --owner nigavazquez');
  });

  it('con una falla sale con 2 y nombra el chequeo', async () => {
    instance();
    const w = healthy();
    w.ps[1] = { Service: 'server', State: 'running', Health: 'unhealthy' };
    const r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(out()).toMatch(/✗ contenedores: sin correr o no healthy: server/);
    expect(out()).toMatch(/1 chequeo\(s\) con falla: contenedores/);
  });

  it('un contenedor arrancando (healthcheck en starting) es advertencia, no falla', async () => {
    instance();
    const w = healthy();
    w.ps[2] = { Service: 'diagrams', State: 'running', Health: 'starting' };
    const r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(0);
    expect(r.results.find((x) => x.name === 'contenedores')).toMatchObject({ status: 'warn' });
    w.ps[2] = { Service: 'diagrams', State: 'exited' };
    expect((await runServerDoctor(deps(w))).exitCode).toBe(EXIT_DOCTOR_FAILED);
  });

  it('detecta permisos incorrectos', async () => {
    instance();
    chmodSync(join(dir(), '.env'), 0o644);
    chmodSync(dir(), 0o755);
    const r = await runServerDoctor(deps(healthy()));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    const p = r.results.find((x) => x.name === 'permisos')!;
    expect(p.status).toBe('fail');
    expect(p.detail).toContain('.env 0644 (esperado 0600)');
    expect(p.detail).toContain('0755 (esperado 0700)');
  });

  it('detecta una versión distinta a la de state.json', async () => {
    instance();
    const w = healthy();
    (w.health as { version: string }).version = '0.0.1';
    const r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(r.results.find((x) => x.name === 'versión')).toMatchObject({ status: 'fail' });
    expect(out()).toContain('/health dice 0.0.1 y state.json 0.0.2');
  });

  it('detecta migraciones pendientes y las lista', async () => {
    instance();
    const w = healthy();
    w.migrateCode = 3;
    w.migrateOut = '2 migración(es) pendiente(s):\n- 0017_backlog_draft\n- 0018_x\n';
    const r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(r.results.find((x) => x.name === 'migraciones')!.detail).toContain('pendientes: 0017_backlog_draft, 0018_x');
  });

  it('detecta la falta de https en una URL pública, y acepta https y localhost', async () => {
    instance({ publicUrl: 'http://10.0.0.5:8080' });
    let r = await runServerDoctor(deps(healthy()));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(r.results.find((x) => x.name === 'https')).toMatchObject({ status: 'fail' });

    lines = [];
    instance({ publicUrl: 'https://sdlc.example.com', extraEnv: 'COMPOSE_PROFILES=tls\n' });
    const w = healthy();
    w.ps.push({ Service: 'caddy', State: 'running' });
    r = await runServerDoctor(deps(w));
    expect(r.exitCode, out()).toBe(0);
    expect(r.results.find((x) => x.name === 'https')).toMatchObject({ status: 'ok' });
  });

  it('sin diagramas (#126) no espera el contenedor diagrams', async () => {
    instance({ state: { diagrams: false } });
    const w = healthy();
    w.ps = w.ps.filter((r) => r.Service !== 'diagrams');
    const r = await runServerDoctor(deps(w));
    expect(r.results.find((x) => x.name === 'contenedores'), out()).toMatchObject({ status: 'ok', detail: 'postgres, server corriendo' });
    // Una instancia sin el campo (anterior a #126) sí lo espera.
    instance();
    expect((await runServerDoctor(deps(w))).results.find((x) => x.name === 'contenedores')!.detail).toContain('diagrams');
  });

  it('con https exige que caddy esté corriendo', async () => {
    instance({ publicUrl: 'https://sdlc.example.com', extraEnv: 'COMPOSE_PROFILES=tls\n' });
    const r = await runServerDoctor(deps(healthy()));
    expect(r.results.find((x) => x.name === 'contenedores')!.detail).toContain('caddy');
  });

  it('server caído o colgado: falla el health con timeout, sin pasarse de 10 s', async () => {
    instance();
    const w = healthy();
    w.health = 'down';
    const down = await runServerDoctor(deps(w));
    expect(down.results.find((x) => x.name === 'health')).toMatchObject({ status: 'fail' });
    expect(down.exitCode).toBe(EXIT_DOCTOR_FAILED);

    w.health = 'hang';
    const t0 = Date.now();
    const r = await runServerDoctor(deps(w, { timeoutMs: 1_000 }));
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.results.find((x) => x.name === 'health')!.detail).toContain('no respondió en 1 s');
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
  }, 15_000);

  // #125: en una e2-micro `compose ps` tardó más de 3 s y `migrate --check` más de 8 s
  // con la instancia sana; doctor los marcaba como fallas.
  it('una máquina lenta (docker responde en 5 s) no da falsas fallas', async () => {
    instance();
    const w = healthy();
    w.delayMs = 5_000;
    const r = await runServerDoctor(deps(w));
    expect(r.exitCode, out()).toBe(0);
    expect(r.results.find((x) => x.name === 'contenedores')).toMatchObject({ status: 'ok' });
    expect(r.results.find((x) => x.name === 'migraciones')).toMatchObject({ status: 'ok' });
  }, 20_000);

  it('--timeout cambia la espera de cada chequeo; migrate nunca baja de su default', async () => {
    instance();
    const w = healthy();
    w.delayMs = 1_500;
    const r = await runServerDoctor(deps(w, { timeoutMs: 1_000 }));
    expect(r.results.find((x) => x.name === 'contenedores')).toMatchObject({ status: 'fail' });
    expect(r.results.find((x) => x.name === 'contenedores')!.detail).toContain('no respondió en 1 s');
    // migrate usa el mayor entre --timeout y 30 s: con 1 s de --timeout igual espera.
    expect(r.results.find((x) => x.name === 'migraciones')).toMatchObject({ status: 'ok' });
  }, 15_000);

  it('un timeout real sigue siendo falla y sugiere --timeout', async () => {
    instance();
    const w = healthy();
    w.delayMs = 1_500;
    const r = await runServerDoctor(deps(w, { timeoutMs: 1_000 }));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(r.results.find((x) => x.name === 'contenedores')!.detail).toContain('--timeout 60');
    expect(out()).toContain('contenedores');
  }, 15_000);

  it('sin login es falla; sin doc store o PRs, advertencia; backups viejos o ausentes, advertencia', async () => {
    instance({ state: { backups: [] } });
    const w = healthy();
    (w.health as { setup: Record<string, boolean> }).setup = { oidc: true, docstore: false, pr_provider: false, https: false };
    let r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(0);
    expect(r.results.find((x) => x.name === 'configuración')).toMatchObject({ status: 'warn' });
    expect(r.results.find((x) => x.name === 'backups')).toMatchObject({ status: 'warn' });

    (w.health as { setup: Record<string, boolean> }).setup.oidc = false;
    instance({ state: { backups: [{ file: 'viejo.sql.gz', version: '0.0.1', at: '2026-09-01T00:00:00.000Z' }] } });
    r = await runServerDoctor(deps(w));
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);
    expect(r.results.find((x) => x.name === 'configuración')!.detail).toContain('sdlc server credentials google');
    expect(r.results.find((x) => x.name === 'backups')!.detail).toMatch(/tiene \d+ días/);
  });

  it('acepta la salida de compose ps como array (versiones viejas) y falla sin instancia', async () => {
    instance();
    expect((await runServerDoctor(deps({ ...healthy(), psArray: true }))).exitCode).toBe(0);
    expect((await runServerDoctor(deps(healthy(), { name: 'otra' }))).exitCode).toBe(1);
  });
});

describe('sdlc server doctor: sdlc.config.yaml (H6, #138)', () => {
  const find = (r: { results: Array<{ name: string; status: string; detail: string }> }) => r.results.find((x) => x.name === 'sdlc.config.yaml')!;

  it('sin YAML informa que la estructura se arma en el panel', async () => {
    instance();
    const c = find(await runServerDoctor(deps(healthy())));
    expect(c.status).toBe('ok');
    expect(c.detail).toContain('sin sdlc.config.yaml');
  });

  it('con YAML informa cuántos workspaces declara', async () => {
    instance();
    writeFileSync(join(dir(), 'sdlc.config.yaml'), YAML, { mode: 0o644 });
    writeFileSync(join(dir(), 'compose.yml'), renderCompose('nigav', { config: true }), { mode: 0o600 });
    const r = await runServerDoctor(deps(healthy()));
    expect(r.exitCode, out()).toBe(0);
    expect(find(r)).toMatchObject({ status: 'ok' });
    expect(find(r).detail).toContain('3 workspaces');
    expect(out()).toContain('3 workspaces');
  });

  it('con un workspace dice "1 workspace"', async () => {
    instance();
    writeFileSync(join(dir(), 'sdlc.config.yaml'), 'workspaces:\n  - id: a\n    name: A\n', { mode: 0o644 });
    writeFileSync(join(dir(), 'compose.yml'), renderCompose('nigav', { config: true }), { mode: 0o600 });
    expect(find(await runServerDoctor(deps(healthy()))).detail).toMatch(/declara 1 workspace$/);
  });

  it('YAML inválido es falla; YAML sin montar en el compose es advertencia; permisos de más, falla', async () => {
    instance();
    writeFileSync(join(dir(), 'sdlc.config.yaml'), 'foo: 1\n', { mode: 0o644 });
    writeFileSync(join(dir(), 'compose.yml'), renderCompose('nigav', { config: true }), { mode: 0o600 });
    let r = await runServerDoctor(deps(healthy()));
    expect(find(r).status).toBe('fail');
    expect(r.exitCode).toBe(EXIT_DOCTOR_FAILED);

    writeFileSync(join(dir(), 'sdlc.config.yaml'), YAML, { mode: 0o644 });
    writeFileSync(join(dir(), 'compose.yml'), 'name: sdlc-nigav\n', { mode: 0o600 });
    r = await runServerDoctor(deps(healthy()));
    expect(find(r).status).toBe('warn');
    expect(find(r).detail).toContain('no está montado');
    expect(r.exitCode).toBe(0);

    // 0644 es el modo correcto: el contenedor (uid 1000) tiene que poder leerlo.
    chmodSync(join(dir(), 'sdlc.config.yaml'), 0o644);
    r = await runServerDoctor(deps(healthy()));
    expect(r.results.find((x) => x.name === 'permisos')!.status).toBe('ok');

    // 0600 (instancias de antes del arreglo) falla y dice cómo arreglarlo.
    chmodSync(join(dir(), 'sdlc.config.yaml'), 0o600);
    r = await runServerDoctor(deps(healthy()));
    const p = r.results.find((x) => x.name === 'permisos')!;
    expect(p.status).toBe('fail');
    expect(p.detail).toContain('sdlc.config.yaml 0600 (esperado 0644');
    expect(p.detail).toContain('chmod 644');
  });
});
