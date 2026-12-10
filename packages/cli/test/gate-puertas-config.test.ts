import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_PATH, readConfig, type GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { fetchRepoConfig } from '../src/gate/repo-config-client.js';

// Historia #427 (RFC playbook-metricas-evals-puertas): sólo config y transporte; el gate no
// aplica ninguna puerta nueva todavía.

const BASE = { version: 1, server_url: 'http://127.0.0.1:9', workspace: 'demo', default_branch: 'main', exclude: [] };

function project(extra: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-puertas-'));
  mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
  writeFileSync(join(dir, CONFIG_PATH), JSON.stringify({ ...BASE, ...extra }));
  return dir;
}

describe('readConfig: campos de puertas', () => {
  it('criterio 5: un config con puertas valida y conserva los campos', () => {
    const gate = {
      protected_paths: [{ path: 'migrations/**', reason: 'x', exception: 'y' }],
      lock_repro_tests: true,
      release: { tag_patterns: ['cli-v*'] },
    };
    expect(readConfig(project(gate))).toMatchObject(gate);
  });

  it('criterio 5: un config sin puertas sigue válido (nada cambia)', () => {
    const cfg = readConfig(project({}));
    expect(cfg).not.toHaveProperty('protected_paths');
    expect(cfg).not.toHaveProperty('lock_repro_tests');
  });

  it('criterio 5: claves desconocidas no rompen (un CLI viejo las ignora)', () => {
    expect(() => readConfig(project({ futuro: { algo: 1 }, otra_puerta: true }))).not.toThrow();
  });

  it.each([
    ['protected_paths no es lista', { protected_paths: 'x' }],
    ['una ruta sin reason', { protected_paths: [{ path: 'a' }] }],
    ['lock_repro_tests no booleano', { lock_repro_tests: 'si' }],
    ['release sin tag_patterns', { release: {} }],
    ['release con lista vacía', { release: { tag_patterns: [] } }],
  ])('config inválido falla cerrado: %s', (_n, extra) => {
    expect(() => readConfig(project(extra))).toThrow();
  });

  it('las claves de puertas no cambian la decisión del gate (todavía no se aplican)', () => {
    const plain = BASE as unknown as GateConfig;
    const withGate = {
      ...BASE,
      protected_paths: [{ path: 'src/**', reason: 'x' }],
      lock_repro_tests: true,
      release: { tag_patterns: ['v*'] },
    } as unknown as GateConfig;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-puertas-dec-')));
    execFileSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: root });
    const input = { tool_name: 'Edit', tool_input: { file_path: join(root, 'src', 'x.ts') }, cwd: root };
    expect(decidePre(input, root, withGate)).toEqual(decidePre(input, root, plain));
  });
});

describe('fetchRepoConfig: puertas', () => {
  const q = { workspace: 'demo', repo: 'github.com/acme/app', defaultBranch: 'main' };
  const reply =
    (data: Record<string, unknown>): typeof fetch =>
    async () =>
      Response.json({ ok: true, data: { protected_branches: ['main'], ...data } });

  it('un server viejo (sin campos) se lee como puertas apagadas', async () => {
    const r = await fetchRepoConfig('http://s', 't', q, reply({}));
    expect(r).toMatchObject({ kind: 'ok', data: { protected_paths: [], lock_repro_tests: false } });
    expect((r as { data: { release?: unknown } }).data.release).toBeUndefined();
  });

  it('lee las puertas y descarta entradas mal formadas', async () => {
    const r = await fetchRepoConfig(
      'http://s',
      't',
      q,
      reply({
        protected_paths: [{ path: 'a/**', reason: 'x', exception: 'y' }, { path: '', reason: 'x' }, 7],
        lock_repro_tests: true,
        release: { tag_patterns: ['v*'] },
      }),
    );
    expect(r).toMatchObject({
      kind: 'ok',
      data: {
        protected_paths: [{ path: 'a/**', reason: 'x', exception: 'y' }],
        lock_repro_tests: true,
        release: { tag_patterns: ['v*'] },
      },
    });
  });

  it('un release sin tag_patterns válidos se ignora', async () => {
    const r = await fetchRepoConfig('http://s', 't', q, reply({ release: { tag_patterns: [] } }));
    expect((r as { data: { release?: unknown } }).data.release).toBeUndefined();
  });
});
