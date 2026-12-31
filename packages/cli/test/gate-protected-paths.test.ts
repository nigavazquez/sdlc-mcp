import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { resolveLease } from '../src/gate/lease.js';
import type { CheckResponse, GateEvent, GateServer } from '../src/gate/server.js';
import { cachePath, leasePath, writeLease } from '../src/gate/session-files.js';

// Historia #428 (épica playbook-métricas-evals-puertas). Seams: `decidePre` con
// `protected_paths`, `resolveLease` con bypass, el bundle de punta a punta y el benchmark.

let repo: string;
let wt: string;
const rules = [
  { path: 'migrations/**', reason: 'migraciones ya aplicadas', exception: 'abrí una migración nueva' },
  { path: 'src/locked.ts', reason: 'archivo congelado' },
];
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: ['notes/**'],
  protected_paths: rules,
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-protected-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  mkdirSync(join(repo, 'migrations'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'migrations', '0001.sql'), 'a');
  writeFileSync(join(repo, 'src', 'locked.ts'), 'a');
  writeFileSync(join(repo, 'src', 'free.ts'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  wt = join(repo, '.claude', 'worktrees', 'feat-a');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/a', wt);
});

const edit = (file: string, cfg = config): PreDecision =>
  decidePre({ tool_name: 'Edit', tool_input: { file_path: join(wt, file) }, cwd: wt }, repo, cfg);
const bash = (command: string, cfg = config): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wt }, repo, cfg);

function clearLease() {
  rmSync(leasePath(wt), { force: true });
  rmSync(cachePath(wt), { force: true });
}
function bypassLease() {
  writeLease(wt, {
    lease_id: 'gl_bypass',
    kind: 'bypass',
    expires_at: '2026-12-31T00:00:00Z',
  });
}

describe('decidePre con protected_paths: Edit', () => {
  it('deniega el archivo que coincide, con motivo, excepción y evento protected.blocked', () => {
    clearLease();
    const d = edit('migrations/0001.sql');
    expect(d).toMatchObject({
      decision: 'deny',
      next: 'abrí una migración nueva',
      event: {
        kind: 'protected.blocked',
        branch: 'feat/a',
        detail: { rule: 'path', path: 'migrations/0001.sql', glob: 'migrations/**' },
      },
    });
    expect((d as { reason: string }).reason).toContain('migraciones ya aplicadas');
  });

  it('sin excepción en la regla, el próximo paso dice cómo pedirla', () => {
    clearLease();
    const d = edit('src/locked.ts');
    expect(d).toMatchObject({ decision: 'deny' });
    expect((d as { next: string }).next).toMatch(/bypass/);
  });

  it('un archivo que no coincide sigue su camino normal', () => {
    expect(edit('src/free.ts')).toMatchObject({ decision: 'needs_lease', action: 'edit' });
  });

  it('aplica aunque la ruta esté excluida', () => {
    clearLease();
    const cfg = { ...config, exclude: ['migrations/**'] };
    expect(edit('migrations/0002.sql', cfg)).toMatchObject({ decision: 'deny' });
  });

  it('con lease de bypass sigue a la validación online marcando la ruta', () => {
    bypassLease();
    expect(edit('migrations/0001.sql')).toMatchObject({
      decision: 'needs_lease',
      protected: { path: 'migrations/0001.sql', glob: 'migrations/**' },
    });
    clearLease();
  });

  it('un lease de historia no levanta la protección', () => {
    writeLease(wt, { lease_id: 'gl_story', kind: 'story', expires_at: '2026-12-31T00:00:00Z' });
    expect(edit('src/locked.ts')).toMatchObject({ decision: 'deny' });
    clearLease();
  });
});

describe('decidePre con protected_paths: git commit', () => {
  function stage(file: string, content: string, add: boolean) {
    writeFileSync(join(wt, file), content);
    if (add) git(wt, 'add', file);
  }
  function reset() {
    git(wt, 'reset', '-q', '--hard');
    clearLease();
  }

  it('deniega nombrando el archivo protegido que está en el índice', () => {
    stage('migrations/0001.sql', 'b', true);
    const d = bash('git commit -m x');
    expect(d).toMatchObject({ decision: 'deny', event: { detail: { path: 'migrations/0001.sql' } } });
    expect((d as { reason: string }).reason).toContain('migrations/0001.sql');
    reset();
  });

  it('un cambio sin stage sólo cuenta con -a / --all / -am', () => {
    stage('src/locked.ts', 'b', false);
    expect(bash('git commit -m x')).toMatchObject({ decision: 'needs_lease', action: 'commit' });
    for (const cmd of ['git commit -a -m x', 'git commit --all -m x', 'git commit -am x']) {
      expect(bash(cmd), cmd).toMatchObject({ decision: 'deny' });
    }
    reset();
  });

  it('deniega add + commit en el mismo comando y los pathspec del commit', () => {
    stage('src/locked.ts', 'b', false);
    const cmds = [
      'git add src/locked.ts && git commit -m x',
      'git add -A && git commit -m x',
      'git add . && git commit -m "a && b"',
      'git add --all; git commit -m x',
      'git add src && git commit -m x',
      'git commit -m x src/locked.ts',
      'git commit -o src/locked.ts -m x',
      'git commit -i src/locked.ts -m x',
      'git commit -m x -- src/locked.ts',
      'git commit -m x src',
      'git add src/*.ts && git commit -m x',
    ];
    for (const cmd of cmds) {
      const d = bash(cmd);
      expect(d, cmd).toMatchObject({ decision: 'deny' });
      expect((d as { reason: string }).reason, cmd).toContain('src/locked.ts');
    }
    reset();
  });

  it('un add o pathspec de otros archivos no deniega', () => {
    stage('src/locked.ts', 'b', false);
    stage('src/free.ts', 'c', false);
    for (const cmd of [
      'git add src/free.ts && git commit -m x',
      'git commit -m x src/free.ts',
      'git commit -m "toca src/locked.ts" src/free.ts',
    ]) {
      expect(bash(cmd), cmd).toMatchObject({ decision: 'needs_lease', action: 'commit' });
    }
    reset();
  });

  it('un archivo nuevo sin trackear protegido cuenta con git add -A', () => {
    stage('migrations/0009.sql', 'n', false);
    expect(bash('git add -A && git commit -m x')).toMatchObject({ decision: 'deny' });
    expect(bash('git commit -m x')).toMatchObject({ decision: 'needs_lease' });
    rmSync(join(wt, 'migrations/0009.sql'));
    reset();
  });

  it('--amend no se confunde con -a', () => {
    stage('src/locked.ts', 'b', false);
    expect(bash('git commit --amend -m x')).toMatchObject({ decision: 'needs_lease' });
    reset();
  });

  it('un commit sin archivos protegidos pasa al lease', () => {
    stage('src/free.ts', 'b', true);
    expect(bash('git commit -m x')).toMatchObject({ decision: 'needs_lease', action: 'commit' });
    reset();
  });

  it('con lease de bypass el commit sigue a la validación online', () => {
    stage('migrations/0001.sql', 'b', true);
    bypassLease();
    expect(bash('git commit -m x')).toMatchObject({
      decision: 'needs_lease',
      action: 'commit',
      protected: { path: 'migrations/0001.sql' },
    });
    reset();
  });
});

describe('resolveLease con una ruta protegida', () => {
  function server(kind: 'story' | 'bypass') {
    const events: GateEvent[] = [];
    const s: GateServer = {
      async check() {
        return { valid: true, kind, valid_until: '2026-12-31T00:00:00Z' } as CheckResponse;
      },
      async events(req) {
        events.push(...req.events);
      },
    };
    return { s, events };
  }
  const needs = () => ({
    decision: 'needs_lease' as const,
    action: 'edit' as const,
    root: wt,
    branch: 'feat/a',
    path: 'migrations/0001.sql',
    protected: {
      path: 'migrations/0001.sql',
      glob: 'migrations/**',
      reason: 'migraciones',
      branch: 'feat/a',
    },
  });
  const deps = (s: GateServer) => ({ server: s, config, repo: 'github.com/a/b' });

  it('con un bypass vigente permite', async () => {
    bypassLease();
    const { s } = server('bypass');
    expect(await resolveLease(needs(), deps(s))).toEqual({ allow: true });
    clearLease();
  });

  it('si el server dice que no es un bypass, deniega y registra protected.blocked', async () => {
    bypassLease();
    const { s, events } = server('story');
    const out = await resolveLease(needs(), deps(s));
    expect(out).toMatchObject({ allow: false });
    expect(events[0]).toMatchObject({
      kind: 'protected.blocked',
      detail: { rule: 'path', path: 'migrations/0001.sql', glob: 'migrations/**' },
    });
    clearLease();
  });
});

describe('gate de punta a punta con protected_paths', () => {
  let gate: string;
  let srv: Server;
  let proj: string;
  let xdg: string;
  const received: Array<{ path: string; body: any }> = [];

  beforeAll(async () => {
    gate = join(mkdtempSync(join(tmpdir(), 'sdlc-protected-e2e-')), 'gate.mjs');
    await buildGate(gate);
    srv = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        const body = JSON.parse(data || '{}');
        received.push({ path: req.url ?? '', body });
        const ok = (d: unknown) => res.end(JSON.stringify({ ok: true, data: d }));
        if (req.url === '/gate/v1/check') {
          return ok({ valid: true, kind: 'bypass', valid_until: '2026-12-31T00:00:00Z' });
        }
        return ok({ stored: body.events?.length ?? 0 });
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    proj = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-protected-proj-'))), 'repo');
    mkdirSync(proj);
    git(proj, 'init', '-q', '-b', 'main');
    git(proj, 'config', 'user.email', 't@example.org');
    git(proj, 'config', 'user.name', 'T');
    writeFileSync(join(proj, 'a.txt'), 'x');
    git(proj, 'add', '.');
    git(proj, 'commit', '-q', '-m', 'init');
    git(proj, 'switch', '-q', '-c', 'feat/z');
    mkdirSync(join(proj, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(proj, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({ ...config, server_url: serverUrl }),
    );
    xdg = mkdtempSync(join(tmpdir(), 'sdlc-protected-xdg-'));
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
  });
  afterAll(() => srv.close());

  function run(event: unknown): Promise<string> {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [gate, 'pre'], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, XDG_CONFIG_HOME: xdg },
      });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.on('close', () => resolve(out));
      p.stdin.end(JSON.stringify(event));
    });
  }
  const ev = () => ({
    tool_name: 'Edit',
    tool_input: { file_path: join(proj, 'migrations', '0001.sql') },
    cwd: proj,
  });

  it('un Edit en una ruta protegida se deniega y el server recibe protected.blocked', async () => {
    received.length = 0;
    const out = JSON.parse(await run(ev()));
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('ruta protegida');
    const events = received.filter((r) => r.path === '/gate/v1/events').flatMap((r) => r.body.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'protected.blocked',
      detail: { rule: 'path', path: 'migrations/0001.sql', glob: 'migrations/**' },
    });
  });

  it('con un bypass vigente (confirmado por el server) permite', async () => {
    writeLease(proj, {
      lease_id: 'gl_bypass',
      kind: 'bypass',
      expires_at: '2026-12-31T00:00:00Z',
    });
    expect(await run(ev())).toBe('');
  });
});

describe('benchmark del hook con 100 reglas', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({
    path: `zona${i}/**/*.sql`,
    reason: `regla ${i}`,
  }));

  const sorted = (t: number[]) => [...t].sort((a, b) => a - b);
  const p95 = (t: number[]) => sorted(t)[Math.floor(t.length * 0.95)]!;
  const median = (t: number[]) => sorted(t)[Math.floor(t.length / 2)]!;

  // Con al menos una regla el commit corre un `git status` que sin reglas no existe. Comparar
  // tiempos contra un repo sin reglas mide además el arranque de ese proceso (≈15 ms en reposo,
  // >50 ms con la máquina cargada). Por eso se cronometra ese mismo `git status` suelto en la
  // serie intercalada y se lo resta: lo que queda es lo que suman las reglas (< 50 ms, #428).
  // Contra 1 regla se compara el costo que crece con la cantidad, y que el proceso de más sea
  // uno solo se verifica contándolo. Siempre por mediana de las diferencias de a pares. El p95
  // sin restar nada respecto de un repo sin reglas corre con SDLC_BENCH=1, en máquina quieta.
  it('suma poco por llamada (Edit + commit con -a) con 100 reglas', () => {
    clearLease();
    const none = { ...config, protected_paths: undefined };
    const one = { ...config, protected_paths: many.slice(0, 1) };
    const on = { ...config, protected_paths: many };
    const call = (cfg: GateConfig) => {
      edit('src/free.ts', cfg);
      bash('git commit -a -m x', cfg);
    };
    const time = (cfg: GateConfig) => {
      const s = performance.now();
      call(cfg);
      return performance.now() - s;
    };
    // El proceso que agregan las reglas: el mismo `git status` que corre commitFiles.
    const timeGitExtra = () => {
      const s = performance.now();
      git(wt, 'status', '--porcelain', '-z', '--untracked-files=all');
      return performance.now() - s;
    };
    const traceDir = mkdtempSync(join(tmpdir(), 'sdlc-protected-trace-'));
    const trace = join(traceDir, 'git.jsonl');
    const gitProcesses = (cfg: GateConfig) => {
      rmSync(trace, { force: true });
      vi.stubEnv('GIT_TRACE2_EVENT', trace);
      try {
        call(cfg);
      } finally {
        vi.unstubAllEnvs();
      }
      return readFileSync(trace, 'utf8')
        .split('\n')
        .filter((l) => l.includes('"event":"start"')).length;
    };
    // Con un archivo modificado el commit lleva algo contra lo cual evaluar las reglas.
    writeFileSync(join(wt, 'src', 'free.ts'), 'b');
    try {
      const base = gitProcesses(none);
      expect([gitProcesses(one), gitProcesses(on)]).toEqual([base + 1, base + 1]);

      const bench = process.env.SDLC_BENCH === '1';
      const t = {
        none: [] as number[],
        gitExtra: [] as number[],
        one: [] as number[],
        on: [] as number[],
      };
      // Intercaladas: el ruido de la máquina pega por igual a todas.
      for (let i = 0; i < 40; i++) {
        t.none.push(time(none));
        t.gitExtra.push(timeGitExtra());
        t.one.push(time(one));
        t.on.push(time(on));
      }
      const overNone = t.one.map((v, i) => v - t.none[i]! - t.gitExtra[i]!);
      expect(median(overNone)).toBeLessThan(50);
      const overOne = t.on.map((v, i) => v - t.one[i]!);
      expect(median(overOne)).toBeLessThan(50);
      // El total: dos tramos de 45 ms pasan por separado y suman 90.
      const total = t.on.map((v, i) => v - t.none[i]! - t.gitExtra[i]!);
      expect(median(total)).toBeLessThan(50);
      if (bench) expect(p95(t.on) - p95(t.none)).toBeLessThan(50);
    } finally {
      writeFileSync(join(wt, 'src', 'free.ts'), 'a');
      rmSync(traceDir, { recursive: true, force: true });
    }
  }, 120_000);
});
